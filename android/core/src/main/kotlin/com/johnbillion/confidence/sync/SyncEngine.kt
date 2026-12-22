package com.johnbillion.confidence.sync

import com.johnbillion.confidence.protocol.ChangedMessage
import com.johnbillion.confidence.protocol.ClientMessage
import com.johnbillion.confidence.protocol.CommandMessage
import com.johnbillion.confidence.protocol.CommandsReceiptsOutput
import com.johnbillion.confidence.protocol.ErrorInfo
import com.johnbillion.confidence.protocol.ErrorMessage
import com.johnbillion.confidence.protocol.HelloMessage
import com.johnbillion.confidence.protocol.NotifyMessage
import com.johnbillion.confidence.protocol.OperationKind
import com.johnbillion.confidence.protocol.Operations
import com.johnbillion.confidence.protocol.PROTOCOL_VERSION
import com.johnbillion.confidence.protocol.PingMessage
import com.johnbillion.confidence.protocol.PongMessage
import com.johnbillion.confidence.protocol.ProjectsListOutput
import com.johnbillion.confidence.protocol.ProtocolJson
import com.johnbillion.confidence.protocol.ResultMessage
import com.johnbillion.confidence.protocol.ServerMessage
import com.johnbillion.confidence.protocol.Session
import com.johnbillion.confidence.protocol.SessionEventMessage
import com.johnbillion.confidence.protocol.SessionsListOutput
import com.johnbillion.confidence.protocol.SnapshotMessage
import com.johnbillion.confidence.protocol.SubscribeMessage
import com.johnbillion.confidence.protocol.TerminalExitMessage
import com.johnbillion.confidence.protocol.TerminalOutputMessage
import com.johnbillion.confidence.protocol.UndoEntry
import com.johnbillion.confidence.protocol.WelcomeMessage
import com.johnbillion.confidence.protocol.decodeServerMessage
import com.johnbillion.confidence.protocol.encodeClientMessage
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import java.util.Base64
import java.util.UUID
import kotlin.math.min
import kotlin.random.Random

enum class ConnectionStatus { NoNetwork, TailscaleDown, Connecting, Connected, ServerUnreachable }

data class ConnectionState(
    val status: ConnectionStatus,
    val nextRetryAt: Long? = null,
    val lastError: String? = null,
)

data class SyncConfig(
    val backoffBaseMs: Long = 1_000,
    val backoffMaxForegroundMs: Long = 30_000,
    val backoffMaxBackgroundMs: Long = 300_000,
    /** While Tailscale is down, only this slow probe runs (plus network and VPN changes). */
    val tailscaleProbeMs: Long = 60_000,
    val heartbeatMs: Long = 20_000,
    val heartbeatTimeoutMs: Long = 10_000,
    /** On foreground, how long the old socket gets to answer before the new one wins. */
    val foregroundProbeMs: Long = 1_500,
)

/** A command that waits for the user to confirm (permanent operations). */
data class PendingConfirmation(val op: String, val input: JsonElement, val text: String)

data class UndoOffer(val commandId: String, val entry: UndoEntry)

enum class UndoResult { Cancelled, Requested, Sent, NotUndoable }

interface SyncListener {
    fun onChanged() {}
    fun onUndoOffer(offer: UndoOffer) {}
    fun onTerminal(message: ServerMessage) {}
    /** The server chose this client to show a notification. */
    fun onNotify(message: NotifyMessage) {}
    fun onWelcome(welcome: WelcomeMessage) {}
    /** The server said a list changed (`settings`, `undo`, `terminals`, ...). */
    fun onTopicChanged(topic: String) {}
}

/**
 * The client's sync core for one server: the outbox, the connection state machine and catch-up.
 * Not thread-safe: call it, and deliver transport callbacks, on one thread.
 */
class SyncEngine(
    val serverKey: String,
    val url: String,
    private val transport: Transport,
    private val clock: Clock,
    val outbox: OutboxStore,
    val cache: CacheStore,
    private val random: Random = Random.Default,
    private val config: SyncConfig = SyncConfig(),
    private val idFactory: () -> String = { UUID.randomUUID().toString() },
    private val attachments: AttachmentSource = AttachmentSource { null },
) {
    var connection = ConnectionState(ConnectionStatus.NoNetwork)
        private set
    var network = NetworkState.Offline
        private set
    var foreground = true
        private set
    var welcome: WelcomeMessage? = null
        private set
    /** The server's major API version is newer than this client's, so some things may not work. */
    val serverNewer: Boolean get() = (welcome?.protocol ?: 0) > PROTOCOL_VERSION
    var pendingConfirmation: PendingConfirmation? = null
        private set
    /** Number of connection attempts, for tests and diagnostics. */
    var connectAttempts = 0
        private set
    /** The backoff delay chosen after the last failed attempt. */
    var lastRetryDelay: Long? = null
        private set

    private var socket: Socket? = null
    private var welcomed = false
    private var racing: Socket? = null
    private var probeNonce: String? = null
    private var probeTimer: Cancellable? = null
    private var attempt = 0
    private var retryTimer: Cancellable? = null
    private var heartbeatTimer: Cancellable? = null
    private var heartbeatDeadline: Cancellable? = null
    private var ready = false
    private var started = false
    private val inFlight = mutableMapOf<String, String>()
    private val requests = mutableMapOf<String, (ResultMessage) -> Unit>()
    private val subscriptions = linkedSetOf<String>()
    private val listeners = mutableListOf<SyncListener>()

    fun addListener(l: SyncListener) {
        listeners += l
    }

    fun removeListener(l: SyncListener) {
        listeners -= l
    }

    private fun changed() = listeners.toList().forEach { it.onChanged() }

    private fun setStatus(status: ConnectionStatus, nextRetryAt: Long? = null, error: String? = connection.lastError) {
        val next = ConnectionState(status, nextRetryAt, error)
        if (next != connection) {
            connection = next
            changed()
        }
    }

    // ------------------------------------------------------------------ lifecycle

    fun start(initialNetwork: NetworkState) {
        started = true
        network = initialNetwork
        evaluate()
    }

    fun stop() {
        started = false
        retryTimer?.cancel()
        closeSocket()
        racing?.close()
        racing = null
    }

    fun onNetworkChanged(state: NetworkState) {
        if (state == network) return
        network = state
        resetBackoff()
        if (!state.hasNetwork || state.tailscaleDown) closeSocket()
        evaluate()
    }

    fun onForeground(isForeground: Boolean) {
        if (isForeground == foreground) return
        foreground = isForeground
        if (!isForeground) return
        resetBackoff()
        val s = socket
        if (s != null && welcomed) {
            // A probe from a quick background and foreground is still running.
            if (racing != null) return
            // The old socket may be dead after a sleep: ping it, and race a fresh connection.
            val nonce = "probe-${idFactory()}"
            probeNonce = nonce
            s.send(encodeClientMessage(PingMessage(nonce = nonce)))
            racing = openSocket()
            probeTimer = clock.schedule(config.foregroundProbeMs) { probeTimedOut() }
        } else {
            evaluate()
        }
    }

    private fun resetBackoff() {
        attempt = 0
        retryTimer?.cancel()
        retryTimer = null
    }

    private fun evaluate() {
        if (!started) return
        when {
            !network.hasNetwork -> {
                retryTimer?.cancel()
                setStatus(ConnectionStatus.NoNetwork, error = null)
            }
            socket != null -> Unit
            network.tailscaleDown -> {
                setStatus(ConnectionStatus.TailscaleDown, clock.now() + config.tailscaleProbeMs)
                retryTimer?.cancel()
                retryTimer = clock.schedule(config.tailscaleProbeMs) { connectNow() }
            }
            else -> connectNow()
        }
    }

    private fun openSocket(): Socket {
        connectAttempts++
        return transport.connect(url, listener)
    }

    private fun connectNow() {
        retryTimer?.cancel()
        retryTimer = null
        if (!started || !network.hasNetwork || socket != null) return
        if (!network.tailscaleDown) setStatus(ConnectionStatus.Connecting)
        socket = openSocket()
    }

    private fun closeSocket() {
        val s = socket ?: return
        socket = null
        onDisconnected()
        s.close()
    }

    private fun onDisconnected() {
        welcomed = false
        ready = false
        heartbeatTimer?.cancel()
        heartbeatDeadline?.cancel()
        probeTimer?.cancel()
        inFlight.clear()
        val failed = requests.toMap()
        requests.clear()
        failed.forEach { (id, cb) -> cb(offlineResult(id)) }
    }

    private fun scheduleRetry(reason: String?) {
        if (!started) return
        when {
            !network.hasNetwork -> setStatus(ConnectionStatus.NoNetwork, error = null)
            network.tailscaleDown -> {
                setStatus(ConnectionStatus.TailscaleDown, clock.now() + config.tailscaleProbeMs, reason)
                retryTimer = clock.schedule(config.tailscaleProbeMs) { connectNow() }
            }
            else -> {
                attempt++
                val delay = backoffDelay(attempt)
                lastRetryDelay = delay
                setStatus(ConnectionStatus.ServerUnreachable, clock.now() + delay, reason)
                retryTimer = clock.schedule(delay) { connectNow() }
            }
        }
    }

    /** Exponential backoff with jitter: half to all of min(base * 2^(n-1), cap). */
    fun backoffDelay(n: Int): Long {
        val cap = if (foreground) config.backoffMaxForegroundMs else config.backoffMaxBackgroundMs
        val exp = min(cap, config.backoffBaseMs shl min(n - 1, 20))
        return (exp / 2) + (random.nextDouble() * (exp / 2)).toLong()
    }

    private fun probeTimedOut() {
        probeTimer = null
        probeNonce = null
        val old = socket
        // The old socket did not answer: let the racing one take over.
        if (old != null && racing != null) {
            socket = null
            onDisconnected()
            old.close()
            socket = racing
            racing = null
            setStatus(ConnectionStatus.Connecting)
        }
    }

    // ------------------------------------------------------------------ transport callbacks

    private val listener = object : TransportListener {
        override fun onOpen(socket: Socket) {
            if (socket === this@SyncEngine.socket || socket === racing) {
                socket.send(encodeClientMessage(HelloMessage(protocol = PROTOCOL_VERSION.toLong())))
            }
        }

        override fun onMessage(socket: Socket, text: String) {
            if (socket === racing) {
                handleRacing(socket, text)
                return
            }
            if (socket !== this@SyncEngine.socket) return
            heartbeatDeadline?.cancel()
            heartbeatDeadline = null
            val message = runCatching { decodeServerMessage(text) }.getOrNull() ?: return
            handle(message)
        }

        override fun onClosed(socket: Socket, reason: String?) {
            if (socket === racing) {
                racing = null
                return
            }
            if (socket !== this@SyncEngine.socket) return
            this@SyncEngine.socket = null
            onDisconnected()
            if (racing != null) {
                this@SyncEngine.socket = racing
                racing = null
                setStatus(ConnectionStatus.Connecting)
            } else {
                scheduleRetry(reason)
            }
        }
    }

    private fun handleRacing(s: Socket, text: String) {
        val message = runCatching { decodeServerMessage(text) }.getOrNull() ?: return
        if (message !is WelcomeMessage) return
        // The new socket answered first: switch to it.
        val old = socket
        socket = s
        racing = null
        probeTimer?.cancel()
        probeNonce = null
        if (old != null) {
            onDisconnected()
            old.close()
        }
        handle(message)
    }

    private fun handle(m: ServerMessage) {
        when (m) {
            is WelcomeMessage -> onWelcome(m)
            is PongMessage -> if (m.nonce == probeNonce) {
                // The old socket is alive: drop the racing one.
                probeNonce = null
                probeTimer?.cancel()
                racing?.close()
                racing = null
            }
            is ResultMessage -> onResult(m)
            is SessionEventMessage -> onEvent(m)
            is SnapshotMessage -> {
                cache.putSession(serverKey, m.session)
                cache.replaceEvents(serverKey, m.session.id, m.events, m.upToSequence)
                changed()
            }
            is ChangedMessage -> {
                refresh()
                listeners.toList().forEach { it.onTopicChanged(m.topic) }
            }
            is TerminalOutputMessage, is TerminalExitMessage -> listeners.toList().forEach { it.onTerminal(m) }
            is NotifyMessage -> listeners.toList().forEach { it.onNotify(m) }
            is ErrorMessage -> Unit
        }
    }

    private fun onWelcome(m: WelcomeMessage) {
        welcomed = true
        welcome = m
        attempt = 0
        setStatus(ConnectionStatus.Connected, error = null)
        listeners.toList().forEach { it.onWelcome(m) }
        startHeartbeat()
        for (id in subscriptions) sendSubscribe(id)
        checkReceipts()
        refresh()
    }

    private fun startHeartbeat() {
        heartbeatTimer?.cancel()
        heartbeatTimer = clock.schedule(config.heartbeatMs) {
            val s = socket ?: return@schedule
            s.send(encodeClientMessage(PingMessage(nonce = "hb-${clock.now()}")))
            heartbeatDeadline = clock.schedule(config.heartbeatTimeoutMs) {
                // No answer: the connection is dead even if the socket has not noticed.
                val dead = socket ?: return@schedule
                socket = null
                onDisconnected()
                dead.close()
                scheduleRetry("No heartbeat")
            }
            startHeartbeat()
        }
    }

    // ------------------------------------------------------------------ outbox

    private fun laneFor(input: JsonElement): String =
        ((input as? JsonObject)?.get("sessionId") as? JsonPrimitive)?.contentOrNull ?: GLOBAL_LANE

    /** Runs an operation, asking first for permanent ones. Returns the command id, or null if it waits for confirmation. */
    fun perform(op: String, input: JsonElement, commandId: String = idFactory()): String? {
        val spec = Operations.all[op] ?: error("Unknown operation $op")
        if (spec.kind == OperationKind.Permanent) {
            pendingConfirmation = PendingConfirmation(op, input, spec.confirm ?: "Are you sure?")
            changed()
            return null
        }
        return submit(op, input, commandId)
    }

    /** The answer to a permanent operation's prompt. Cancelling changes nothing. */
    fun confirm(yes: Boolean): String? {
        val p = pendingConfirmation ?: return null
        pendingConfirmation = null
        changed()
        return if (yes) submit(p.op, p.input) else null
    }

    /** Writes the command to the outbox, then sends it when it can. */
    fun submit(op: String, input: JsonElement, commandId: String = idFactory()): String {
        outbox.put(
            OutboxItem(
                commandId = commandId,
                serverKey = serverKey,
                lane = laneFor(input),
                op = op,
                input = input,
                status = OutboxStatus.Queued,
                createdAt = clock.now(),
                order = outbox.nextOrder(),
            ),
        )
        changed()
        pump()
        return commandId
    }

    /**
     * Undo: cancels a command still in the outbox, or runs its undo operation once it has run.
     * Only reversible operations can be undone. What a create operation makes is removed with its
     * own delete or archive operation instead.
     */
    fun undo(commandId: String): UndoResult {
        val item = outbox.get(commandId) ?: return UndoResult.NotUndoable
        if (Operations.all[item.op]?.kind != OperationKind.Reversible) return UndoResult.NotUndoable
        return when (item.status) {
            OutboxStatus.Queued -> {
                outbox.remove(commandId)
                changed()
                UndoResult.Cancelled
            }
            OutboxStatus.Sending -> {
                outbox.put(item.copy(undoRequested = true))
                UndoResult.Requested
            }
            OutboxStatus.Sent -> {
                val u = item.undo ?: return UndoResult.NotUndoable
                submit("undo.run", buildJsonObject { put("undoId", u.undoId) })
                UndoResult.Sent
            }
            OutboxStatus.Failed -> UndoResult.NotUndoable
        }
    }

    /** Retries a failed command under a new command id (the old id's failure is kept by the server). Returns the new id. */
    fun retry(commandId: String): String? {
        val item = outbox.get(commandId) ?: return null
        if (item.status != OutboxStatus.Failed) return null
        outbox.remove(commandId)
        val id = idFactory()
        outbox.put(item.copy(commandId = id, status = OutboxStatus.Queued, error = null, order = outbox.nextOrder()))
        changed()
        pump()
        return id
    }

    fun dismiss(commandId: String) {
        outbox.remove(commandId)
        changed()
    }

    /**
     * After reconnecting, ask which in-flight commands arrived. Those that did are done; the
     * rest go back in the queue and are resent in order.
     */
    private fun checkReceipts() {
        val unsure = outbox.all(serverKey).filter { it.status == OutboxStatus.Sending }
        if (unsure.isEmpty()) {
            ready = true
            pump()
            return
        }
        val input = buildJsonObject { putJsonArray("commandIds") { unsure.forEach { add(JsonPrimitive(it.commandId)) } } }
        sendRequest("commands.receipts", input) { r ->
            if (!r.ok || r.output == null) return@sendRequest
            val out = ProtocolJson.decodeFromJsonElement(CommandsReceiptsOutput.serializer(), r.output)
            for (rec in out.received) {
                val item = outbox.get(rec.commandId) ?: continue
                outbox.put(item.copy(status = if (rec.ok) OutboxStatus.Sent else OutboxStatus.Failed, error = if (rec.ok) null else rec.error ?: ErrorInfo("failed", "The server could not run this")))
            }
            for (id in out.missing) {
                val item = outbox.get(id) ?: continue
                outbox.put(item.copy(status = OutboxStatus.Queued))
            }
            ready = true
            changed()
            pump()
        }
    }

    private fun pump() {
        val s = socket ?: return
        if (!ready) return
        val items = outbox.all(serverKey)
        for (lane in items.map { it.lane }.distinct()) {
            if (inFlight.containsKey(lane)) continue
            val next = items.firstOrNull { it.lane == lane && (it.status == OutboxStatus.Queued || it.status == OutboxStatus.Sending) } ?: continue
            if (next.status != OutboxStatus.Queued) continue
            val input = withAttachmentData(next.input)
            if (input == null) {
                outbox.put(next.copy(status = OutboxStatus.Failed, error = ErrorInfo("attachment_missing", "An attached file is no longer on this device")))
                continue
            }
            inFlight[lane] = next.commandId
            outbox.put(next.copy(status = OutboxStatus.Sending))
            s.send(encodeClientMessage(CommandMessage(commandId = next.commandId, op = next.op, input = input)))
        }
        changed()
    }

    /** Adds each attachment's bytes to the input. Null when a file can't be read. */
    private fun withAttachmentData(input: JsonElement): JsonElement? {
        val obj = input as? JsonObject ?: return input
        val list = obj["attachments"] as? JsonArray ?: return input
        val filled = list.map { a ->
            val o = a as? JsonObject ?: return null
            if (o.containsKey("data")) return@map o
            val bytes = o.stringField("id")?.let { attachments.read(it) } ?: return null
            JsonObject(o + ("data" to JsonPrimitive(Base64.getEncoder().encodeToString(bytes))))
        }
        return JsonObject(obj + ("attachments" to JsonArray(filled)))
    }

    private fun onResult(r: ResultMessage) {
        requests.remove(r.commandId)?.let {
            it(r)
            return
        }
        val item = outbox.get(r.commandId) ?: return
        inFlight.remove(item.lane)
        val done = item.copy(
            status = if (r.ok) OutboxStatus.Sent else OutboxStatus.Failed,
            output = r.output,
            error = r.error,
            undo = r.undo,
        )
        outbox.put(done)
        // Show the new state at once instead of waiting for the next list refresh.
        (r.output as? JsonObject)?.get("session")?.let { s ->
            runCatching { ProtocolJson.decodeFromJsonElement(Session.serializer(), s) }.getOrNull()?.let { cache.putSession(serverKey, it) }
        }
        if (r.ok && r.undo != null) {
            if (item.undoRequested) submit("undo.run", buildJsonObject { put("undoId", r.undo.undoId) })
            else listeners.toList().forEach { it.onUndoOffer(UndoOffer(item.commandId, r.undo)) }
        }
        changed()
        pump()
    }

    // ------------------------------------------------------------------ reads and subscriptions

    /** A read that is not kept in the outbox. Fails at once when offline. */
    fun request(op: String, input: JsonElement, callback: (ResultMessage) -> Unit) {
        if (socket == null || !welcomed) {
            callback(offlineResult(""))
            return
        }
        sendRequest(op, input, callback)
    }

    private fun sendRequest(op: String, input: JsonElement, callback: (ResultMessage) -> Unit) {
        val id = "r-${idFactory()}"
        requests[id] = callback
        socket?.send(encodeClientMessage(CommandMessage(commandId = id, op = op, input = input)))
    }

    private fun offlineResult(id: String) = ResultMessage(commandId = id, op = "", ok = false, error = ErrorInfo("offline", "Not connected"))

    /** Refreshes the cached project and session lists. */
    fun refresh() {
        if (!welcomed) return
        sendRequest("projects.list", buildJsonObject { put("includeTrashed", true) }) { r ->
            if (r.ok) {
                cache.putProjects(serverKey, ProtocolJson.decodeFromJsonElement(ProjectsListOutput.serializer(), r.output!!).projects)
                changed()
            }
        }
        val lists = mutableMapOf<String, List<Session>>()
        for (view in listOf("all", "trash")) {
            sendRequest("sessions.list", buildJsonObject { put("view", view) }) { r ->
                if (!r.ok) return@sendRequest
                lists[view] = ProtocolJson.decodeFromJsonElement(SessionsListOutput.serializer(), r.output!!).sessions
                if (lists.size == 2) {
                    cache.putSessions(serverKey, lists.values.flatten())
                    changed()
                }
            }
        }
    }

    /** Follow a session's events from this device's cursor. */
    fun subscribe(sessionId: String) {
        if (subscriptions.add(sessionId) && welcomed) sendSubscribe(sessionId)
    }

    fun unsubscribe(sessionId: String) {
        subscriptions.remove(sessionId)
    }

    private fun sendSubscribe(sessionId: String) {
        socket?.send(encodeClientMessage(SubscribeMessage(sessionId = sessionId, afterSequence = cache.cursor(serverKey, sessionId))))
    }

    private fun onEvent(m: SessionEventMessage) {
        val e = m.event
        val cursor = cache.cursor(serverKey, e.sessionId)
        when {
            e.sequence <= cursor -> return
            e.sequence == cursor + 1 -> {
                cache.appendEvent(serverKey, e)
                changed()
            }
            // A gap: ask again from the cursor.
            else -> sendSubscribe(e.sessionId)
        }
    }

    /** Sends a raw message (terminal input). */
    fun sendRaw(message: ClientMessage): Boolean = socket?.takeIf { welcomed }?.send(encodeClientMessage(message)) ?: false

    val isConnected: Boolean get() = welcomed && socket != null

    companion object {
        const val GLOBAL_LANE = "global"
    }
}

fun JsonElement.stringField(name: String): String? = ((this as? JsonObject)?.get(name) as? JsonPrimitive)?.contentOrNull
