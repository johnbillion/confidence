package com.johnbillion.confidence

import com.johnbillion.confidence.data.AppDatabase
import com.johnbillion.confidence.data.PrefRow
import com.johnbillion.confidence.data.RoomCache
import com.johnbillion.confidence.data.RoomOutbox
import com.johnbillion.confidence.data.ServerRow
import com.johnbillion.confidence.net.NetworkSource
import com.johnbillion.confidence.net.SyncThread
import com.johnbillion.confidence.protocol.AgentConfig
import com.johnbillion.confidence.protocol.AgentConfigPatch
import com.johnbillion.confidence.protocol.ClientMessage
import com.johnbillion.confidence.protocol.NotifyMessage
import com.johnbillion.confidence.protocol.PresenceMessage
import com.johnbillion.confidence.protocol.PairingLink
import com.johnbillion.confidence.protocol.Project
import com.johnbillion.confidence.protocol.ProjectKind
import com.johnbillion.confidence.protocol.ProtocolJson
import com.johnbillion.confidence.protocol.ErrorInfo
import com.johnbillion.confidence.protocol.ResultMessage
import com.johnbillion.confidence.protocol.Schedule
import com.johnbillion.confidence.protocol.ScheduleInput
import com.johnbillion.confidence.protocol.ScheduleRepeat
import com.johnbillion.confidence.protocol.ServerMessage
import com.johnbillion.confidence.protocol.Session
import com.johnbillion.confidence.protocol.SessionStatus
import com.johnbillion.confidence.protocol.StoredEvent
import com.johnbillion.confidence.protocol.WelcomeMessage
import com.johnbillion.confidence.protocol.HelloMessage
import com.johnbillion.confidence.protocol.PROTOCOL_VERSION
import com.johnbillion.confidence.protocol.decodeServerMessage
import com.johnbillion.confidence.protocol.encodeClientMessage
import com.johnbillion.confidence.sync.Socket
import com.johnbillion.confidence.sync.TransportListener
import com.johnbillion.confidence.sync.Cancellable
import com.johnbillion.confidence.sync.ConnectionState
import com.johnbillion.confidence.sync.ConnectionStatus
import com.johnbillion.confidence.sync.NetworkState
import com.johnbillion.confidence.sync.OutboxItem
import com.johnbillion.confidence.sync.OutboxStatus
import com.johnbillion.confidence.sync.PendingConfirmation
import com.johnbillion.confidence.sync.SyncEngine
import com.johnbillion.confidence.sync.SyncListener
import com.johnbillion.confidence.sync.Transport
import com.johnbillion.confidence.sync.UndoOffer
import com.johnbillion.confidence.sync.UndoResult
import com.johnbillion.confidence.sync.stringField
import com.johnbillion.confidence.ui.ScheduleChoice
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import com.johnbillion.confidence.data.AttachmentFiles
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.net.InetAddress
import java.net.URI
import java.util.UUID

data class ServerState(
    val key: String,
    val name: String,
    val url: String,
    val connection: ConnectionState,
    val connected: Boolean,
    /** This device's id on the server, known after the first connection. */
    val deviceId: String?,
    val projects: List<Project>,
    /** Sessions from the server, sessions started offline and not sent yet, and unsent [sessionDrafts]. */
    val sessions: List<Session>,
    /** Sessions started offline and waiting in the outbox. */
    val draftIds: Set<String>,
    /** New sessions typed on this device and never sent, by session id. */
    val sessionDrafts: Map<String, SessionDraft>,
    val outbox: List<OutboxItem>,
    val confirmation: PendingConfirmation?,
    /** Events of the sessions that are open on screen. */
    val events: Map<String, List<StoredEvent>>,
    /** The server speaks a newer major API version than this app. */
    val serverNewer: Boolean = false,
)

data class AppState(
    val loaded: Boolean = false,
    val servers: List<ServerState> = emptyList(),
    val currentKey: String? = null,
    val prefs: Map<String, String> = emptyMap(),
) {
    val current: ServerState? get() = servers.firstOrNull { it.key == currentKey } ?: servers.firstOrNull()
}

/**
 * A new session typed and not sent. It lives only on this device, in prefs. [id] becomes the
 * session id when it is sent. [projectId] is the picked project, including the Home one.
 */
@Serializable
data class SessionDraft(
    val id: String,
    val projectId: String? = null,
    val text: String = "",
    val config: AgentConfigPatch = AgentConfigPatch(),
    val updatedAt: Long = 0,
    val attachments: List<DraftAttachment> = emptyList(),
    val schedule: ScheduleChoice? = null,
) {
    val isEmpty: Boolean get() = text.isBlank() && attachments.isEmpty()
}

/** A file attached on this device and not sent yet. [id] names its copy in [AttachmentFiles]. */
@Serializable
data class DraftAttachment(val id: String, val name: String, val mimeType: String, val size: Long)

/** How an attachment goes in a queued command: no bytes, which the sync engine adds when it sends. */
fun DraftAttachment.toInput(): JsonObject = buildJsonObject {
    put("id", id)
    put("name", name)
    put("mimeType", mimeType)
}

data class UndoOfferUi(val serverKey: String, val offer: UndoOffer)

data class TerminalEvent(val serverKey: String, val message: ServerMessage)

/** Hooks the hub calls on the platform: device state reports and push registration. */
interface HubCallbacks {
    fun onWelcome(serverKey: String, welcome: WelcomeMessage) {}
    fun onOutboxPending(pending: Boolean) {}
    /** The server sent a notification over the socket, which it does for a device with no push token. */
    fun onNotify(serverKey: String, message: NotifyMessage) {}
}

/**
 * Owns one sync engine per server and publishes an immutable [AppState] for the UI. Everything
 * that touches an engine or the stores runs on [sync].
 */
class Hub(
    val sync: SyncThread,
    private val db: AppDatabase,
    private val transport: (ServerRow) -> Transport,
    private val network: NetworkSource,
    val attachments: AttachmentFiles,
    private val resolveHosts: Boolean = true,
) {
    private val dao = db.dao()
    private lateinit var outbox: RoomOutbox
    private lateinit var cache: RoomCache
    private val engines = linkedMapOf<String, SyncEngine>()
    private val rows = linkedMapOf<String, ServerRow>()
    private val prefs = mutableMapOf<String, String>()
    private val open = mutableMapOf<String, MutableMap<String, Int>>()
    private var publishScheduled = false
    private var referencedFiles: Set<String>? = null
    private var foreground = true
    /** Whether you are using the app. Unlike [foreground] it starts false, so a push waking the app doesn't count. */
    private var inUse = false
    /** The last presence each server was told, so only changes are sent. */
    private val presenceSent = mutableMapOf<String, PresenceMessage>()
    private var presenceHeartbeat: Cancellable? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    var callbacks: HubCallbacks = object : HubCallbacks {}

    private val _state = MutableStateFlow(AppState())
    val state: StateFlow<AppState> = _state
    private val _undoOffers = MutableSharedFlow<UndoOfferUi>(extraBufferCapacity = 16)
    val undoOffers: SharedFlow<UndoOfferUi> = _undoOffers
    private val _terminal = MutableSharedFlow<TerminalEvent>(extraBufferCapacity = 256)
    val terminal: SharedFlow<TerminalEvent> = _terminal
    private val _topics = MutableSharedFlow<String>(extraBufferCapacity = 16)
    /** Topics of `changed` messages, so open screens (undo history) can refetch. */
    val topics: SharedFlow<String> = _topics

    fun start() {
        sync.post {
            outbox = RoomOutbox(dao)
            cache = RoomCache(dao)
            dao.prefs().forEach { prefs[it.key] = it.value }
            dao.servers().forEach { addEngine(it) }
            publishNow()
        }
        scope.launch { network.state.collect { s -> sync.post { engines.keys.forEach { networkChanged(it, s) } } } }
    }

    private fun addEngine(row: ServerRow) {
        rows[row.key] = row
        val engine = SyncEngine(row.key, row.url, transport(row), sync.clock, outbox, cache, attachments = attachments)
        engine.addListener(object : SyncListener {
            override fun onChanged() = schedulePublish()
            override fun onUndoOffer(offer: UndoOffer) {
                _undoOffers.tryEmit(UndoOfferUi(row.key, offer))
            }
            override fun onTopicChanged(topic: String) {
                if (topic == "settings") refreshSettingsNow(row.key)
                _topics.tryEmit(topic)
            }
            override fun onTerminal(message: ServerMessage) {
                _terminal.tryEmit(TerminalEvent(row.key, message))
            }
            override fun onNotify(message: NotifyMessage) {
                if (!onScreenNow(row.key, message.sessionId)) callbacks.onNotify(row.key, message)
            }
            override fun onWelcome(welcome: WelcomeMessage) {
                if (welcome.serverName != row.name) {
                    val renamed = row.copy(name = welcome.serverName)
                    rows[row.key] = renamed
                    dao.putServer(renamed)
                }
                setPrefNow("deviceId:${row.key}", welcome.deviceId)
                // Agents are cached so a session can be configured while offline.
                engine(row.key)?.request("agents.list", JsonObject(emptyMap())) { r ->
                    if (r.ok && r.output != null) setPref("agents:${row.key}", r.output.toString())
                }
                refreshSettingsNow(row.key)
                // A new connection starts with no presence on the server.
                presenceSent.remove(row.key)
                reportPresenceNow()
                callbacks.onWelcome(row.key, welcome)
            }
        })
        engines[row.key] = engine
        if (!foreground) engine.onForeground(false)
        engine.start(NetworkState.Offline)
        networkChanged(row.key, network.state.value)
    }

    /** Applies a network change, checking off the sync thread whether the server's name resolves. */
    private fun networkChanged(key: String, s: NetworkState) {
        val engine = engines[key] ?: return
        if (!resolveHosts || !s.hasNetwork || !s.hasVpn) {
            engine.onNetworkChanged(s)
            return
        }
        val host = runCatching { URI(engine.url).host }.getOrNull()
        scope.launch(Dispatchers.IO) {
            val resolves = host == null || runCatching { InetAddress.getAllByName(host).isNotEmpty() }.getOrDefault(false)
            sync.post { engine.onNetworkChanged(s.copy(serverResolves = resolves)) }
        }
    }

    private fun schedulePublish() {
        if (publishScheduled) return
        publishScheduled = true
        sync.post {
            publishScheduled = false
            publishNow()
        }
    }

    private fun publishNow() {
        val servers = engines.values.map { e ->
            val items = outbox.all(e.serverKey)
            val sessions = cache.sessions(e.serverKey)
            val known = sessions.map { it.id }.toSet()
            val drafts = items.filter { it.op == "sessions.create" && it.status != OutboxStatus.Sent }
                .mapNotNull { draftSession(it) }
                .filter { it.id !in known }
            val projects = cache.projects(e.serverKey)
            // Sending removes the draft just after queueing the create, so the two can briefly overlap.
            val queued = known + drafts.map { it.id }
            val unsent = sessionDrafts(e.serverKey).filter { it.id !in queued }
            val unsentSessions = unsent.map { d ->
                Session(
                    id = d.id,
                    projectId = projects.firstOrNull { it.id == d.projectId && it.kind == ProjectKind.Project }?.id,
                    title = sessionTitle(d.text, d.attachments.map { it.name }),
                    status = SessionStatus.Idle,
                    config = AgentConfig(agent = ""),
                    createdAt = d.updatedAt,
                    lastActivityAt = d.updatedAt,
                    lastSequence = 0,
                )
            }
            val row = rows.getValue(e.serverKey)
            ServerState(
                key = e.serverKey,
                name = row.name,
                url = row.url,
                connection = e.connection,
                connected = e.isConnected,
                deviceId = e.welcome?.deviceId ?: prefs["deviceId:${e.serverKey}"],
                projects = projects,
                sessions = unsentSessions + drafts + sessions,
                draftIds = drafts.map { it.id }.toSet(),
                sessionDrafts = unsent.associateBy { it.id },
                outbox = items,
                confirmation = e.pendingConfirmation,
                events = open[e.serverKey].orEmpty().keys.associateWith { cache.events(e.serverKey, it) },
                serverNewer = e.serverNewer,
            )
        }
        val pending = servers.any { s -> s.outbox.any { it.status == OutboxStatus.Queued || it.status == OutboxStatus.Sending } }
        callbacks.onOutboxPending(pending)
        collectFiles(servers.flatMap { it.outbox })
        _state.value = AppState(loaded = true, servers = servers, currentKey = prefs["currentServer"], prefs = prefs.toMap())
    }

    /** Deletes attachment copies once no draft or unsent message refers to them. */
    private fun collectFiles(items: List<OutboxItem>) {
        val referenced = buildSet {
            items.filter { it.status != OutboxStatus.Sent }.forEach { o -> attachmentInputs(o.input).mapNotNullTo(this) { it.stringField("id") } }
            prefs.forEach { (k, v) ->
                when {
                    k.startsWith(SESSION_DRAFT) -> decodeDraft(v)?.attachments?.mapTo(this) { it.id }
                    k.startsWith(MESSAGE_DRAFT_FILES) -> decodeFiles(v).mapTo(this) { it.id }
                }
            }
        }
        if (referenced == referencedFiles) return
        referencedFiles = referenced
        scope.launch(Dispatchers.IO) { attachments.collect(referenced) }
    }

    private fun draftSession(item: OutboxItem): Session? {
        val id = item.input.stringField("sessionId") ?: return null
        val prompt = item.input.stringField("prompt") ?: ""
        val scheduled = (item.input as? JsonObject)?.get("schedule")?.let { runCatching { ProtocolJson.decodeFromJsonElement(ScheduleInput.serializer(), it) }.getOrNull() }
        return Session(
            id = id,
            projectId = item.input.stringField("projectId"),
            title = sessionTitle(prompt, attachmentInputs(item.input).mapNotNull { it.stringField("name") }),
            status = if (scheduled != null) SessionStatus.Scheduled else SessionStatus.Idle,
            schedule = scheduled?.let { Schedule(runAt = it.runAt ?: item.createdAt, afterSettled = it.afterSettled, prompt = prompt, recurrence = it.recurrence, repeat = it.repeat ?: ScheduleRepeat.NewSession) },
            config = AgentConfig(agent = ""),
            createdAt = item.createdAt,
            lastActivityAt = item.createdAt,
            lastSequence = 0,
        )
    }

    /** As the server makes it: the first line of the prompt, or the file names when there is no text. */
    private fun sessionTitle(prompt: String, files: List<String> = emptyList()) =
        prompt.trim().lineSequence().firstOrNull()?.take(60).orEmpty()
            .ifBlank { files.joinToString(", ").take(60) }
            .ifBlank { "New session" }

    private fun sessionDrafts(serverKey: String): List<SessionDraft> {
        val prefix = sessionDraftPrefix(serverKey)
        return prefs.filterKeys { it.startsWith(prefix) }.values.mapNotNull { decodeDraft(it) }
    }

    private fun engine(key: String?): SyncEngine? = engines[key ?: _state.value.current?.key] ?: engines.values.firstOrNull()

    // ------------------------------------------------------------------ actions for the UI

    fun addServer(address: String, token: String?) {
        sync.post {
            val row = ServerRow(UUID.randomUUID().toString(), serverUrl(address), address.substringBefore('.').ifBlank { address }, token?.ifBlank { null }, rows.size)
            dao.putServer(row)
            addEngine(row)
            if (rows.size == 1) setPrefNow("currentServer", row.key)
            publishNow()
        }
    }

    /**
     * Adds the server from a pairing link, keyed by its server id. Pairing again with the same
     * server updates its address and name instead of adding it twice. The paired server becomes
     * the current one.
     */
    fun pair(link: PairingLink) {
        sync.post {
            val url = serverUrl(link.url)
            val existing = rows[link.serverId]
            val row = ServerRow(link.serverId, url, link.name, existing?.token, existing?.position ?: rows.size)
            if (existing == null || existing.url != url) {
                engines.remove(row.key)?.stop()
                dao.putServer(row)
                addEngine(row)
            } else if (existing.name != row.name) {
                rows[row.key] = row
                dao.putServer(row)
            }
            setPrefNow("currentServer", row.key)
            publishNow()
        }
    }

    /**
     * Pairs with a server's web app URL (`https://host[:port]`). The URL has no server id, so this
     * connects once to take the id and name from the server's welcome. [onDone] gets the link, or
     * null and the reason it couldn't connect. It runs on [sync].
     */
    fun pairWithUrl(url: String, onDone: (PairingLink?, String?) -> Unit) = sync.post {
        var done = false
        transport(ServerRow("probe", serverUrl(url), "", null, 0)).connect(serverUrl(url), object : TransportListener {
            override fun onOpen(socket: Socket) {
                socket.send(encodeClientMessage(HelloMessage(protocol = PROTOCOL_VERSION.toLong())))
            }

            override fun onMessage(socket: Socket, text: String) {
                val welcome = runCatching { decodeServerMessage(text) }.getOrNull() as? WelcomeMessage ?: return
                if (done) return
                done = true
                socket.close()
                val link = PairingLink(url, welcome.serverName, welcome.serverId)
                pair(link)
                onDone(link, null)
            }

            override fun onClosed(socket: Socket, reason: String?) {
                if (done) return
                done = true
                onDone(null, reason ?: "Can't reach the server")
            }
        })
    }

    fun setCurrentServer(key: String) = setPref("currentServer", key)

    fun setPref(key: String, value: String) = sync.post {
        setPrefNow(key, value)
        publishNow()
    }

    private fun setPrefNow(key: String, value: String) {
        prefs[key] = value
        dao.putPref(PrefRow(key, value))
    }

    /** Returns false when there was nothing to remove. */
    private fun removePrefNow(key: String): Boolean {
        if (prefs.remove(key) == null) return false
        dao.deletePref(key)
        return true
    }

    /** Saves a new session that hasn't been sent. Blank text with no files removes it. */
    fun saveSessionDraft(serverKey: String, draft: SessionDraft) = sync.post {
        val key = sessionDraftPrefix(serverKey) + draft.id
        if (draft.isEmpty) {
            if (removePrefNow(key)) publishNow()
            return@post
        }
        val old = prefs[key]?.let { decodeDraft(it) }
        // Opening a draft without changing it keeps its place in the list.
        if (old != null && old == draft.copy(updatedAt = old.updatedAt)) return@post
        setPrefNow(key, ProtocolJson.encodeToString(SessionDraft.serializer(), draft))
        publishNow()
    }

    fun discardSessionDraft(serverKey: String, id: String) = sync.post {
        if (removePrefNow(sessionDraftPrefix(serverKey) + id)) publishNow()
    }

    /** Saves the unsent text and files of an existing session's message box. Blank text with no files removes it. */
    fun saveMessageDraft(serverKey: String, sessionId: String, text: String, files: List<DraftAttachment> = emptyList()) = sync.post {
        val key = messageDraftKey(serverKey, sessionId)
        val textChanged = if (text.isBlank()) removePrefNow(key) else (prefs[key] != text).also { if (it) setPrefNow(key, text) }
        val filesKey = messageDraftFilesKey(serverKey, sessionId)
        val encoded = ProtocolJson.encodeToString(FILES, files)
        val filesChanged = if (files.isEmpty()) removePrefNow(filesKey) else (prefs[filesKey] != encoded).also { if (it) setPrefNow(filesKey, encoded) }
        if (textChanged || filesChanged) publishNow()
    }

    /** Returns the command id at once, so the UI can offer Undo before the command is even sent. */
    fun perform(op: String, input: JsonElement, server: String? = null): String {
        val id = UUID.randomUUID().toString()
        sync.post { engine(server)?.perform(op, input, id) }
        return id
    }
    fun confirm(yes: Boolean, server: String? = null) = sync.post { engine(server)?.confirm(yes) }
    fun retry(commandId: String, server: String? = null) = sync.post { engine(server)?.retry(commandId) }
    fun dismiss(commandId: String, server: String? = null) = sync.post { engine(server)?.dismiss(commandId) }
    fun undo(commandId: String, server: String? = null, done: (UndoResult) -> Unit = {}) = sync.post {
        val r = engine(server)?.undo(commandId) ?: UndoResult.NotUndoable
        scope.launch(Dispatchers.Main) { done(r) }
    }

    /** A read. The callback runs on the main thread. */
    fun request(op: String, input: JsonElement, server: String? = null, callback: (ResultMessage) -> Unit) = sync.post {
        val e = engine(server)
        // Before the server's engine exists, answer as the engine does when offline, so callers can retry.
        if (e == null) scope.launch(Dispatchers.Main) { callback(ResultMessage(commandId = "", op = op, ok = false, error = ErrorInfo("offline", "Not connected"))) }
        else e.request(op, input) { r -> scope.launch(Dispatchers.Main) { callback(r) } }
    }

    /** Fetches settings into prefs (`settings:<serverKey>`), so they read offline too. */
    fun refreshSettings(server: String? = null) = sync.post { engine(server)?.let { refreshSettingsNow(it.serverKey) } }

    private fun refreshSettingsNow(key: String) {
        engines[key]?.request("settings.list", JsonObject(emptyMap())) { r ->
            if (r.ok && r.output != null) setPref("settings:$key", r.output.toString())
        }
    }

    fun sendRaw(message: ClientMessage, server: String? = null) = sync.post { engine(server)?.sendRaw(message) }

    /** The session is on screen: follow its events. Counted, so two screens can hold it. */
    fun openSession(sessionId: String, server: String? = null) = sync.post {
        val e = engine(server) ?: return@post
        val counts = open.getOrPut(e.serverKey) { mutableMapOf() }
        counts[sessionId] = (counts[sessionId] ?: 0) + 1
        e.subscribe(sessionId)
        publishNow()
        reportPresenceNow()
    }

    fun closeSession(sessionId: String, server: String? = null) = sync.post {
        val e = engine(server) ?: return@post
        val counts = open[e.serverKey] ?: return@post
        val n = (counts[sessionId] ?: 1) - 1
        if (n <= 0) {
            counts.remove(sessionId)
            e.unsubscribe(sessionId)
            reportPresenceNow()
        } else {
            counts[sessionId] = n
        }
    }

    fun setForeground(isForeground: Boolean) = sync.post {
        foreground = isForeground
        inUse = isForeground
        engines.values.forEach { it.onForeground(isForeground) }
        reportPresenceNow()
    }

    /** Whether the session is on screen in front of you. Safe from any thread. */
    fun isOnScreen(serverKey: String, sessionId: String): Boolean = sync.call { onScreenNow(serverKey, sessionId) }

    private fun onScreenNow(serverKey: String, sessionId: String) = inUse && open[serverKey]?.containsKey(sessionId) == true

    /**
     * Tells each server whether you are using the app and which session is on screen, so it sends
     * notifications only to the device you are using. Repeated every minute while in use.
     */
    private fun reportPresenceNow(again: Boolean = false) {
        for (e in engines.values) {
            val message = PresenceMessage(inUse, if (inUse) open[e.serverKey]?.keys?.lastOrNull() else null)
            if (!again && presenceSent[e.serverKey] == message) continue
            if (e.sendRaw(message)) presenceSent[e.serverKey] = message
        }
        if (!inUse) {
            presenceHeartbeat?.cancel()
            presenceHeartbeat = null
        } else if (presenceHeartbeat == null) {
            presenceHeartbeat = sync.clock.schedule(PRESENCE_EVERY_MS) {
                presenceHeartbeat = null
                reportPresenceNow(again = true)
            }
        }
    }

    /** True when no server has commands waiting to be sent. Safe from any thread. */
    fun outboxEmpty(): Boolean = sync.call {
        engines.values.none { e -> outbox.all(e.serverKey).any { it.status == OutboxStatus.Queued || it.status == OutboxStatus.Sending } }
    }

    fun isConnected(serverKey: String?): Boolean = _state.value.servers.firstOrNull { it.key == serverKey }?.connected == true

    companion object {
        private const val PRESENCE_EVERY_MS = 60_000L
        private const val SESSION_DRAFT = "sessionDraft:"
        private const val MESSAGE_DRAFT_FILES = "messageDraftFiles:"
        private val FILES = ListSerializer(DraftAttachment.serializer())

        fun sessionDraftPrefix(serverKey: String) = "$SESSION_DRAFT$serverKey:"

        fun messageDraftKey(serverKey: String, sessionId: String) = "messageDraft:$serverKey:$sessionId"

        fun messageDraftFilesKey(serverKey: String, sessionId: String) = "$MESSAGE_DRAFT_FILES$serverKey:$sessionId"

        fun decodeFiles(raw: String?): List<DraftAttachment> =
            raw?.let { runCatching { ProtocolJson.decodeFromString(FILES, it) }.getOrNull() }.orEmpty()

        private fun decodeDraft(raw: String) = runCatching { ProtocolJson.decodeFromString(SessionDraft.serializer(), raw) }.getOrNull()

        private fun attachmentInputs(input: JsonElement): List<JsonElement> = ((input as? JsonObject)?.get("attachments") as? JsonArray).orEmpty()

        /** `box.tail1234.ts.net` → `wss://box.tail1234.ts.net/ws`. Full URLs are kept. */
        fun serverUrl(address: String): String {
            val a = address.trim().trimEnd('/')
            return when {
                a.startsWith("ws://") || a.startsWith("wss://") -> if (a.substringAfter("//").contains('/')) a else "$a/ws"
                a.startsWith("http://") -> "ws://" + a.removePrefix("http://") + "/ws"
                a.startsWith("https://") -> "wss://" + a.removePrefix("https://") + "/ws"
                else -> "wss://$a/ws"
            }
        }

        fun status(c: ConnectionState) = when (c.status) {
            ConnectionStatus.NoNetwork -> "No network"
            ConnectionStatus.TailscaleDown -> "Tailscale is off"
            ConnectionStatus.Connecting -> "Connecting"
            ConnectionStatus.Connected -> "Connected"
            ConnectionStatus.ServerUnreachable -> "Can't reach the server"
        }
    }
}
