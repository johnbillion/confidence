package com.johnbillion.confidence.testing

import com.johnbillion.confidence.protocol.AgentConfig
import com.johnbillion.confidence.protocol.AgentConfigPatch
import com.johnbillion.confidence.protocol.ApprovalKind
import com.johnbillion.confidence.protocol.ApprovalOption
import com.johnbillion.confidence.protocol.ApprovalOptionKind
import com.johnbillion.confidence.protocol.ApprovalRequestedEvent
import com.johnbillion.confidence.protocol.ApprovalResolvedEvent
import com.johnbillion.confidence.protocol.Actor
import com.johnbillion.confidence.protocol.Attachment
import com.johnbillion.confidence.protocol.AttachmentInput
import com.johnbillion.confidence.protocol.ChangedMessage
import com.johnbillion.confidence.protocol.ClientMessage
import com.johnbillion.confidence.protocol.CommandMessage
import com.johnbillion.confidence.protocol.ErrorInfo
import com.johnbillion.confidence.protocol.EventBody
import com.johnbillion.confidence.protocol.ForkInfo
import com.johnbillion.confidence.protocol.ForkMethod
import com.johnbillion.confidence.protocol.HelloMessage
import com.johnbillion.confidence.protocol.MessageEvent
import com.johnbillion.confidence.protocol.Operations
import com.johnbillion.confidence.protocol.PROTOCOL_VERSION
import com.johnbillion.confidence.protocol.PingMessage
import com.johnbillion.confidence.protocol.PongMessage
import com.johnbillion.confidence.protocol.Project
import com.johnbillion.confidence.protocol.ProjectKind
import com.johnbillion.confidence.protocol.ProtocolJson
import com.johnbillion.confidence.protocol.Receipt
import com.johnbillion.confidence.protocol.ResultMessage
import com.johnbillion.confidence.protocol.Schedule
import com.johnbillion.confidence.protocol.ScheduleInput
import com.johnbillion.confidence.protocol.ScheduleRepeat
import com.johnbillion.confidence.protocol.ServerMessage
import com.johnbillion.confidence.protocol.Session
import com.johnbillion.confidence.protocol.SessionLink
import com.johnbillion.confidence.protocol.SessionEventMessage
import com.johnbillion.confidence.protocol.SessionStatus
import com.johnbillion.confidence.protocol.ReopenedEvent
import com.johnbillion.confidence.protocol.SettledEvent
import com.johnbillion.confidence.protocol.StoredEvent
import com.johnbillion.confidence.protocol.SubscribeMessage
import com.johnbillion.confidence.protocol.TurnEndedEvent
import com.johnbillion.confidence.protocol.TurnOutcome
import com.johnbillion.confidence.protocol.TurnStartedEvent
import com.johnbillion.confidence.protocol.UndoEntry
import com.johnbillion.confidence.protocol.UserMessageEvent
import com.johnbillion.confidence.protocol.WelcomeMessage
import com.johnbillion.confidence.sync.Clock
import com.johnbillion.confidence.sync.Socket
import com.johnbillion.confidence.sync.Transport
import com.johnbillion.confidence.sync.TransportListener
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import java.util.Base64

/**
 * An in-memory server for client tests. It speaks the real protocol, keeps receipts so a
 * command id runs once, keeps undo entries, and models projects, sessions and settings.
 * Scenario files and Compose tests drive it; scenarios/README.md describes its behaviour so other
 * clients' test runners can match it.
 */
class FakeServer(private val clock: Clock, private val latencyMs: Long = 0) : Transport {
    /** The API version sent in `welcome`. */
    var protocol: Long = PROTOCOL_VERSION.toLong()
    /** When false, connections fail as if the server were down. */
    var reachable = true
    /** When false, results are held back until set to true again. */
    var respond = true
        set(value) {
            field = value
            if (value) heldResults.toList().also { heldResults.clear() }.forEach { (c, m) -> deliver(c, m) }
        }
    /** Drop this many results (the command still runs). */
    var dropResults = 0
    /** Drop this many incoming commands before they reach the server. */
    var dropIncoming = 0

    /** Existing connections stop answering anything (a half-open socket after sleep); new ones work. */
    fun silenceExisting() = connections.forEach { it.silent = true }

    /** Tells every connection a topic changed, as the real server does after a change the result doesn't carry (such as an undo). */
    fun announceChanged(topic: String) = connections.forEach { send(it, ChangedMessage(topic = topic)) }

    val received = mutableListOf<CommandMessage>()
    /** Operations that actually ran (after de-duplicating by command id). */
    val ran = mutableListOf<CommandMessage>()
    val connections = mutableListOf<Conn>()
    val projects = linkedMapOf<String, Project>()

    /** Icon bytes, base64 encoded, by project id. A project's `icon` field says it has one. */
    val iconData = mutableMapOf<String, String>()
    val sessions = linkedMapOf<String, Session>()
    val settings = mutableMapOf<String, JsonElement>("server:server.name" to JsonPrimitive("fake"))
    val events = mutableMapOf<String, MutableList<StoredEvent>>()
    private val receipts = mutableMapOf<String, ResultMessage>()
    private val undo = mutableMapOf<String, Triple<UndoEntry, String, JsonElement>>()
    private val heldResults = mutableListOf<Pair<Conn, ServerMessage>>()
    private var counter = 0

    init {
        projects["home"] = Project(id = "home", name = "No project", path = "/home/me/.confidence/home", kind = ProjectKind.Home, createdAt = 0)
    }

    inner class Conn(val listener: TransportListener) : Socket {
        var open = true
        var silent = false
        val subscriptions = mutableSetOf<String>()

        override fun send(text: String): Boolean {
            if (!open) return false
            if (silent) return true
            val msg = ProtocolJson.decodeFromString(ClientMessage.serializer(), text)
            if (msg is CommandMessage && dropIncoming > 0) {
                dropIncoming--
                return true
            }
            clock.schedule(latencyMs) { if (open) handle(this, msg) }
            return true
        }

        override fun close() {
            if (!open) return
            open = false
            connections.remove(this)
            clock.schedule(0) { listener.onClosed(this, "closed by client") }
        }

        /** The network drops this connection. */
        fun cut() {
            if (!open) return
            open = false
            connections.remove(this)
            clock.schedule(0) { listener.onClosed(this, "connection lost") }
        }
    }

    override fun connect(url: String, listener: TransportListener): Socket {
        val c = Conn(listener)
        if (!reachable) {
            c.open = false
            clock.schedule(latencyMs) { listener.onClosed(c, "unreachable") }
            return c
        }
        connections += c
        clock.schedule(latencyMs) {
            if (!c.open) return@schedule
            listener.onOpen(c)
            send(c, WelcomeMessage(protocol = protocol,serverId = "fake", serverName = "fake", deviceId = "device-1", user = "me@example.com"))
        }
        return c
    }

    fun cutAll() = connections.toList().forEach { it.cut() }

    private fun send(c: Conn, m: ServerMessage) {
        if (!c.open || c.silent) return
        c.listener.onMessage(c, ProtocolJson.encodeToString(ServerMessage.serializer(), m))
    }

    private fun deliver(c: Conn, m: ServerMessage) = clock.schedule(latencyMs) { send(c, m) }

    private fun handle(c: Conn, m: ClientMessage) {
        when (m) {
            is HelloMessage -> Unit
            is PingMessage -> send(c, PongMessage(nonce = m.nonce))
            is SubscribeMessage -> {
                c.subscriptions += m.sessionId
                events[m.sessionId].orEmpty().filter { it.sequence > m.afterSequence }.forEach { send(c, SessionEventMessage(event = it)) }
            }
            is CommandMessage -> command(c, m)
            else -> Unit
        }
    }

    private fun command(c: Conn, m: CommandMessage) {
        received += m
        val stored = receipts[m.commandId]
        val result = if (stored != null) stored.copy(duplicate = true) else execute(m).also { if (Operations.all[m.op]?.kind?.name != "Read") receipts[m.commandId] = it }
        if (dropResults > 0) {
            dropResults--
            return
        }
        if (!respond) heldResults += c to result else send(c, result)
    }

    private class OpFail(val code: String, message: String) : Exception(message)

    private fun execute(m: CommandMessage): ResultMessage {
        ran += m
        return try {
            val (output, undoInfo) = apply(m.op, m.input.jsonObject)
            val spec = Operations.all[m.op]
            val entry = if (spec?.undo != null && undoInfo != null) {
                val e = UndoEntry(undoId = "u-${++counter}", op = m.op, description = undoInfo.second, createdAt = clock.now(), undone = false, actor = Actor.User)
                undo[e.undoId] = Triple(e, spec.undo, undoInfo.first)
                e
            } else null
            ResultMessage(commandId = m.commandId, op = m.op, ok = true, output = output, undo = entry)
        } catch (e: OpFail) {
            ResultMessage(commandId = m.commandId, op = m.op, ok = false, error = ErrorInfo(e.code, e.message ?: ""))
        }
    }

    private fun JsonObject.str(k: String) = (this[k] as? JsonPrimitive)?.contentOrNull
    private fun project(id: String) = projects[id] ?: throw OpFail("not_found", "No project $id")
    private fun session(id: String) = sessions[id] ?: throw OpFail("not_found", "No session $id")
    private fun projectOut(p: Project) = buildJsonObject { put("project", ProtocolJson.encodeToJsonElement(Project.serializer(), p)) }
    private fun sessionOut(s: Session) = buildJsonObject { put("session", ProtocolJson.encodeToJsonElement(Session.serializer(), s)) }
    private fun obj(vararg pairs: Pair<String, String>) = buildJsonObject { pairs.forEach { (k, v) -> put(k, v) } }
    private fun toSchedule(i: ScheduleInput, prompt: String, repeat: ScheduleRepeat) =
        Schedule(runAt = i.runAt ?: clock.now(), afterSettled = i.afterSettled, prompt = prompt, recurrence = i.recurrence, repeat = i.repeat ?: repeat)

    /** As on the server: another session in the same project, outside the trash, once only. */
    private fun checkAfterSettled(i: ScheduleInput?, sessionId: String, projectId: String?) {
        val id = i?.afterSettled ?: return
        val target = sessions[id]
        if (i.runAt != null || i.recurrence != null) throw OpFail("invalid_input", "A schedule that waits for a session to be settled runs once")
        if (id == sessionId || target == null || target.projectId != projectId || target.trashedAt != null) throw OpFail("invalid_input", "Pick another session in the same project")
    }

    /** Sends a waiting schedule's prompt now, as the server does when the session it waits for is settled. */
    private fun runWaiting(id: String) {
        val s = sessions[id] ?: return
        val schedule = s.schedule ?: return
        if (s.trashedAt != null) return
        sessions[id] = s.copy(schedule = null, status = SessionStatus.Running)
        turn(id, "$id-scheduled", schedule.prompt, JsonObject(emptyMap()))
    }

    private fun targetSettled(i: ScheduleInput?): Boolean {
        val target = i?.afterSettled?.let { sessions[it] } ?: return false
        return target.status == SessionStatus.Settled && target.trashedAt == null
    }

    fun emit(sessionId: String, body: EventBody) {
        val list = events.getOrPut(sessionId) { mutableListOf() }
        val e = StoredEvent(sessionId = sessionId, sequence = list.size + 1L, at = clock.now(), body = body)
        list += e
        sessions[sessionId]?.let { sessions[sessionId] = it.copy(lastSequence = e.sequence, lastActivityAt = clock.now()) }
        connections.filter { sessionId in it.subscriptions }.forEach { send(it, SessionEventMessage(event = e)) }
    }

    /** A turn: echo the text, or ask for approval when the text starts with "approve:". */
    private fun turn(sessionId: String, messageId: String, text: String, input: JsonObject) {
        val files = (input["attachments"] as? JsonArray)?.map {
            val a = ProtocolJson.decodeFromJsonElement(AttachmentInput.serializer(), it)
            val size = Base64.getDecoder().decode(a.data).size.toLong()
            Attachment(id = a.id, name = a.name, mimeType = a.mimeType, size = size, path = "/attachments/$sessionId/${a.id}/${a.name}")
        }
        emit(sessionId, UserMessageEvent(messageId = messageId, text = text, delivery = "started", attachments = files))
        emit(sessionId, TurnStartedEvent(turnId = "turn-$messageId"))
        if (text.startsWith("approve:")) {
            sessions[sessionId] = session(sessionId).copy(status = SessionStatus.Waiting)
            emit(
                sessionId,
                ApprovalRequestedEvent(
                    requestId = "a-$messageId",
                    kind = ApprovalKind.Command,
                    title = text.removePrefix("approve:").trim(),
                    options = listOf(ApprovalOption("allow", "Allow", ApprovalOptionKind.Allow), ApprovalOption("deny", "Deny", ApprovalOptionKind.Deny)),
                ),
            )
            return
        }
        emit(sessionId, MessageEvent(itemId = "m-$messageId", text = "You said: $text"))
        emit(sessionId, TurnEndedEvent(turnId = "turn-$messageId", outcome = TurnOutcome.Completed))
        sessions[sessionId] = session(sessionId).copy(status = SessionStatus.Idle)
    }

    private fun mergeConfig(base: AgentConfig, patch: AgentConfigPatch) = base.copy(
        agent = patch.agent ?: base.agent,
        model = patch.model?.ifEmpty { null } ?: if (patch.model == "") null else base.model,
        effort = patch.effort?.ifEmpty { null } ?: if (patch.effort == "") null else base.effort,
    )

    private fun configPatch(c: AgentConfig) = AgentConfigPatch(agent = c.agent, model = c.model ?: "", effort = c.effort ?: "")

    /** Runs an operation on the model. Returns the output and, for reversible ones, (undo input, description). */
    private fun apply(op: String, i: JsonObject): Pair<JsonElement, Pair<JsonElement, String>?> {
        val now = clock.now()
        return when (op) {
            "server.info" -> buildJsonObject { put("serverId", "fake"); put("serverName", "fake"); put("version", "0"); put("user", "me@example.com"); put("home", "/home/me") } to null
            "projects.list" -> buildJsonObject { put("projects", JsonArray(projects.values.map { ProtocolJson.encodeToJsonElement(Project.serializer(), it) })) } to null
            "projects.create", "projects.clone", "projects.add" -> {
                val path = i.str("path") ?: "${i.str("parentPath")}/${i.str("name") ?: i.str("url")!!.substringAfterLast('/').removeSuffix(".git")}"
                if (projects.values.any { it.path == path }) throw OpFail("duplicate", "$path is already a project")
                val p = Project(id = "p-${++counter}", name = i.str("name") ?: path.substringAfterLast('/'), path = path, kind = ProjectKind.Project, createdAt = now, lastUsedAt = now)
                projects[p.id] = p
                projectOut(p) to null
            }
            "projects.rename" -> {
                val p = project(i.str("projectId")!!)
                if (p.kind == ProjectKind.Home) throw OpFail("invalid_input", "No project cannot be renamed")
                projects[p.id] = p.copy(name = i.str("name")!!)
                projectOut(projects[p.id]!!) to (obj("projectId" to p.id, "name" to p.name) to "Renamed ${p.name}")
            }
            "projects.remove" -> {
                val p = project(i.str("projectId")!!)
                if (p.kind == ProjectKind.Home) throw OpFail("invalid_input", "No project cannot be removed")
                projects[p.id] = p.copy(trashedAt = now, purgeAt = now + 30 * DAY)
                projectOut(projects[p.id]!!) to (obj("projectId" to p.id) to "Removed ${p.name}")
            }
            "projects.restore" -> {
                val p = project(i.str("projectId")!!)
                projects[p.id] = p.copy(trashedAt = null, purgeAt = null)
                projectOut(projects[p.id]!!) to (obj("projectId" to p.id) to "Restored ${p.name}")
            }
            "sessions.list" -> {
                val view = i.str("view")
                val list = sessions.values.filter { if (view == "trash") it.trashedAt != null else it.trashedAt == null && (view != "active" || it.status != SessionStatus.Settled) }
                buildJsonObject { put("sessions", JsonArray(list.map { ProtocolJson.encodeToJsonElement(Session.serializer(), it) })) } to null
            }
            "projects.icon" -> {
                val p = project(i.str("projectId")!!)
                val icon = p.icon ?: throw OpFail("not_found", "${p.name} has no icon")
                buildJsonObject {
                    put("hash", icon.hash)
                    put("mimeType", icon.mimeType)
                    put("data", iconData[p.id] ?: "")
                } to null
            }
            "sessions.get" -> buildJsonObject {
                val s = session(i.str("sessionId")!!)
                put("session", ProtocolJson.encodeToJsonElement(Session.serializer(), s))
                put("link", SessionLink(serverId = "fake", sessionId = s.id).toString())
            } to null
            "sessions.create" -> {
                val id = i.str("sessionId")!!
                if (id in sessions) throw OpFail("duplicate", "Session $id exists")
                val patch = i["config"]?.let { ProtocolJson.decodeFromJsonElement(AgentConfigPatch.serializer(), it) } ?: AgentConfigPatch()
                val prompt = i.str("prompt")!!
                val scheduled = i["schedule"]?.let { ProtocolJson.decodeFromJsonElement(ScheduleInput.serializer(), it) }
                checkAfterSettled(scheduled, id, i.str("projectId"))
                val s = Session(
                    id = id, projectId = i.str("projectId"), title = prompt.lineSequence().first().take(60),
                    status = if (scheduled != null) SessionStatus.Scheduled else SessionStatus.Running,
                    config = mergeConfig(AgentConfig(agent = "claude"), patch), createdAt = now, lastActivityAt = now, lastSequence = 0,
                    schedule = scheduled?.let { toSchedule(it, prompt, ScheduleRepeat.NewSession) },
                )
                sessions[id] = s
                if (scheduled == null) turn(id, i.str("messageId") ?: id, prompt, i)
                else if (targetSettled(scheduled)) runWaiting(id)
                sessionOut(sessions[id]!!) to null
            }
            "sessions.schedule" -> {
                val s = session(i.str("sessionId")!!)
                val before = s.schedule
                val input = i["schedule"]?.let { ProtocolJson.decodeFromJsonElement(ScheduleInput.serializer(), it) }
                val pending = s.status == SessionStatus.Scheduled
                if (input == null && pending) throw OpFail("invalid_input", "This session hasn't started yet")
                val prompt = i.str("prompt") ?: before?.prompt
                if (input != null && prompt == null) throw OpFail("invalid_input", "Type a message to schedule")
                val repeat = input?.repeat ?: before?.repeat ?: if (pending) ScheduleRepeat.NewSession else ScheduleRepeat.SameSession
                checkAfterSettled(input, s.id, s.projectId)
                sessions[s.id] = s.copy(schedule = input?.let { toSchedule(it, prompt!!, repeat) })
                if (targetSettled(input)) runWaiting(s.id)
                val undo = buildJsonObject {
                    put("sessionId", s.id)
                    if (before != null) {
                        val was = if (before.afterSettled != null) ScheduleInput(afterSettled = before.afterSettled, recurrence = before.recurrence, repeat = before.repeat)
                        else ScheduleInput(runAt = before.runAt, recurrence = before.recurrence, repeat = before.repeat)
                        put("schedule", ProtocolJson.encodeToJsonElement(ScheduleInput.serializer(), was))
                        put("prompt", before.prompt)
                    }
                }
                sessionOut(sessions[s.id]!!) to (undo to "Changed the schedule of ${s.title}")
            }
            "sessions.send" -> {
                val s = session(i.str("sessionId")!!)
                sessions[s.id] = s.copy(status = SessionStatus.Running)
                turn(s.id, i.str("messageId")!!, i.str("text")!!, i)
                buildJsonObject { put("delivery", "started") } to null
            }
            "sessions.stop" -> buildJsonObject { put("forced", false) } to null
            "sessions.configure" -> {
                val s = session(i.str("sessionId")!!)
                val before = s.nextConfig ?: s.config
                val next = mergeConfig(before, ProtocolJson.decodeFromJsonElement(AgentConfigPatch.serializer(), i["config"]!!))
                sessions[s.id] = s.copy(nextConfig = if (next == s.config) null else next)
                sessionOut(sessions[s.id]!!) to (buildJsonObject { put("sessionId", s.id); put("config", ProtocolJson.encodeToJsonElement(AgentConfigPatch.serializer(), configPatch(before))) } to "Changed settings")
            }
            "sessions.rename" -> {
                val s = session(i.str("sessionId")!!)
                sessions[s.id] = s.copy(title = i.str("title")!!)
                sessionOut(sessions[s.id]!!) to (obj("sessionId" to s.id, "title" to s.title) to "Renamed ${s.title}")
            }
            "sessions.settle" -> {
                val s = session(i.str("sessionId")!!)
                if (s.status == SessionStatus.Scheduled) throw OpFail("invalid_input", "This session hasn't started yet")
                if (s.status == SessionStatus.Settled) return sessionOut(s) to null
                sessions[s.id] = s.copy(status = SessionStatus.Settled)
                emit(s.id, SettledEvent())
                sessions.values.filter { it.schedule?.afterSettled == s.id }.map { it.id }.forEach(::runWaiting)
                sessionOut(sessions[s.id]!!) to (obj("sessionId" to s.id) to "Settled ${s.title}")
            }
            "sessions.reopen" -> {
                val s = session(i.str("sessionId")!!)
                if (s.status != SessionStatus.Settled) return sessionOut(s) to null
                sessions[s.id] = s.copy(status = SessionStatus.Idle)
                emit(s.id, ReopenedEvent())
                sessionOut(sessions[s.id]!!) to (obj("sessionId" to s.id) to "Reopened ${s.title}")
            }
            "sessions.delete" -> {
                val s = session(i.str("sessionId")!!)
                // As on the server, a session that hasn't started stays scheduled, so a restore brings its schedule back.
                val status = if (s.status == SessionStatus.Scheduled) SessionStatus.Scheduled else SessionStatus.Settled
                sessions[s.id] = s.copy(trashedAt = now, purgeAt = now + 30 * DAY, status = status)
                sessionOut(sessions[s.id]!!) to (obj("sessionId" to s.id) to "Moved ${s.title} to the trash")
            }
            "sessions.restore" -> {
                val s = session(i.str("sessionId")!!)
                sessions[s.id] = s.copy(trashedAt = null, purgeAt = null)
                sessionOut(sessions[s.id]!!) to (obj("sessionId" to s.id) to "Restored ${s.title}")
            }
            "sessions.purge" -> {
                val s = session(i.str("sessionId")!!)
                if (s.trashedAt == null) throw OpFail("invalid_input", "Not in the trash")
                sessions.remove(s.id)
                events.remove(s.id)
                obj("sessionId" to s.id) to null
            }
            "sessions.fork" -> {
                val s = session(i.str("sessionId")!!)
                val id = i.str("newSessionId")!!
                val f = s.copy(id = id, title = "${s.title} (fork)", status = SessionStatus.Idle, createdAt = now, lastActivityAt = now, lastSequence = 0, forkedFrom = ForkInfo(s.id, i["atSequence"]!!.jsonPrimitive.content.toLong(), ForkMethod.Native))
                sessions[id] = f
                val text = i.str("text")
                if (!text.isNullOrBlank()) {
                    sessions[id] = f.copy(status = SessionStatus.Running)
                    turn(id, i.str("messageId") ?: id, text, i)
                }
                sessionOut(sessions[id]!!) to null
            }
            "approvals.answer" -> {
                val sid = i.str("sessionId")!!
                val requestId = i.str("requestId")!!
                val option = i.str("optionId")!!
                emit(sid, ApprovalResolvedEvent(requestId = requestId, optionId = option, by = Actor.User))
                emit(sid, MessageEvent(itemId = "m-$requestId", text = if (option == "deny") "Denied" else "Approved"))
                emit(sid, TurnEndedEvent(turnId = "turn-$requestId", outcome = TurnOutcome.Completed))
                sessions[sid] = session(sid).copy(status = SessionStatus.Idle)
                buildJsonObject { put("resolved", true) } to null
            }
            "settings.set" -> {
                val key = "${i.str("scope")}:${i.str("key")}"
                val before = settings[key] ?: JsonPrimitive("")
                settings[key] = i["value"]!!
                buildJsonObject {
                    put("setting", buildJsonObject {
                        put("key", i.str("key")); put("scope", i.str("scope")); put("type", "string"); put("description", ""); put("changeableBy", "userOrAgent"); put("value", i["value"]!!)
                    })
                } to (buildJsonObject { put("key", i.str("key")); put("scope", i.str("scope")); put("value", before) } to "Changed ${i.str("key")}")
            }
            "undo.run" -> {
                val id = i.str("undoId")!!
                val (entry, undoOp, undoInput) = undo[id] ?: throw OpFail("not_found", "No undo entry $id")
                if (entry.undone) throw OpFail("already_undone", "Already undone")
                apply(undoOp, undoInput.jsonObject)
                undo[id] = Triple(entry.copy(undone = true), undoOp, undoInput)
                buildJsonObject { put("entry", ProtocolJson.encodeToJsonElement(UndoEntry.serializer(), entry.copy(undone = true))) } to null
            }
            "undo.list" -> buildJsonObject { put("entries", JsonArray(undo.values.map { ProtocolJson.encodeToJsonElement(UndoEntry.serializer(), it.first) }.reversed())) } to null
            "commands.receipts" -> {
                val ids = i["commandIds"]!!.jsonArray.map { it.jsonPrimitive.content }
                buildJsonObject {
                    put("received", JsonArray(ids.mapNotNull { receipts[it] }.map { ProtocolJson.encodeToJsonElement(Receipt.serializer(), Receipt(it.commandId, it.op, it.ok, it.error)) }))
                    putJsonArray("missing") { ids.filter { it !in receipts }.forEach { add(JsonPrimitive(it)) } }
                } to null
            }
            "agents.list" -> ProtocolJson.parseToJsonElement(
                """{"agents":[
                  {"id":"claude","name":"Claude","available":true,"models":[{"id":"fable","name":"Fable 5.2","tier":"mostCapable"},{"id":"opus","name":"Opus 5.6","tier":"mostCapable","tags":["Security"]},{"id":"opus-5-5","name":"Opus 5.5","tier":"mostCapable"},{"id":"sonnet","name":"Sonnet 5.6","tier":"balanced"},{"id":"haiku","name":"Haiku 5.5","tier":"fast"}],"efforts":["low","medium","high"],"canSteer":true,"canFork":true},
                  {"id":"codex","name":"Codex","available":true,"models":[{"id":"gpt-5","name":"GPT-5"}],"efforts":["low","medium","high"],"canSteer":true,"canFork":true}
                ]}""",
            ) to null
            "settings.list" -> buildJsonObject {
                put("settings", JsonArray(listOf(
                    buildJsonObject { put("key", "defaults.agent"); put("scope", "server"); put("type", "enum"); putJsonArray("allowed") { add(JsonPrimitive("claude")); add(JsonPrimitive("codex")) }; put("description", "Agent used for new sessions."); put("changeableBy", "userOrAgent"); put("value", settings["server:defaults.agent"] ?: JsonPrimitive("claude")) },
                    buildJsonObject { put("key", "push.enabled"); put("scope", "server"); put("type", "boolean"); put("description", "Notify you when a session needs you, finishes or fails."); put("changeableBy", "userOrAgent"); put("value", settings["server:push.enabled"] ?: JsonPrimitive(true)) },
                    buildJsonObject { put("key", "push.onlyNeedsYou"); put("scope", "server"); put("type", "boolean"); put("description", "Only notify when a session needs you: an approval, a question or a failed turn."); put("changeableBy", "userOrAgent"); put("value", settings["server:push.onlyNeedsYou"] ?: JsonPrimitive(false)) },
                    buildJsonObject { put("key", "notifications.enabled"); put("scope", "device:device-1"); put("type", "boolean"); put("description", "Notifications are allowed on this device."); put("changeableBy", "user"); put("value", true); put("actual", false); put("systemScreen", "appNotificationSettings") },
                )))
            } to null
            "fs.list" -> {
                val path = i.str("path") ?: "/home/me"
                buildJsonObject {
                    put("path", path); put("home", "/home/me")
                    if (path != "/") put("parent", path.substringBeforeLast('/').ifEmpty { "/" })
                    putJsonArray("entries") { listOf("code", "notes").forEach { n -> add(buildJsonObject { put("name", n); put("path", "$path/$n"); put("isDir", true) }) } }
                } to null
            }
            "devices.report", "push.register" -> buildJsonObject { if (op == "push.register") put("registered", true) else put("settings", JsonArray(emptyList())) } to null
            else -> throw OpFail("unknown_operation", "The fake server does not implement $op")
        }
    }

    /** True if the setting has this value (JSON null or missing compare as absent). */
    fun setting(scope: String, key: String): JsonElement = settings["$scope:$key"] ?: JsonNull

    companion object {
        const val DAY = 24L * 60 * 60 * 1000
    }
}
