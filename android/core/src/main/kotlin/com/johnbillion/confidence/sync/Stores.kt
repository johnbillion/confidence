package com.johnbillion.confidence.sync

import com.johnbillion.confidence.protocol.ErrorInfo
import com.johnbillion.confidence.protocol.Project
import com.johnbillion.confidence.protocol.Session
import com.johnbillion.confidence.protocol.StoredEvent
import com.johnbillion.confidence.protocol.UndoEntry
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

@Serializable
enum class OutboxStatus { Queued, Sending, Sent, Failed }

/** One action the user took, written locally before it is sent. Keyed by server. */
@Serializable
data class OutboxItem(
    val commandId: String,
    val serverKey: String,
    /** Commands in the same lane are sent one at a time, in order. The lane is the session id, or "global". */
    val lane: String,
    val op: String,
    val input: JsonElement,
    val status: OutboxStatus,
    val createdAt: Long,
    val order: Long,
    val error: ErrorInfo? = null,
    val output: JsonElement? = null,
    val undo: UndoEntry? = null,
    /** Undo was tapped while the command was in flight; undo it as soon as its result arrives. */
    val undoRequested: Boolean = false,
)

/**
 * Files attached to messages, kept on the device until they are sent. Outbox items hold only each
 * file's id, name and type; the bytes are read and added when the command goes out, so large
 * files never sit in the outbox database.
 */
fun interface AttachmentSource {
    fun read(id: String): ByteArray?
}

class InMemoryAttachments : AttachmentSource {
    val files = mutableMapOf<String, ByteArray>()
    override fun read(id: String) = files[id]
}

interface OutboxStore {
    fun all(serverKey: String): List<OutboxItem>
    fun get(commandId: String): OutboxItem?
    fun put(item: OutboxItem)
    fun remove(commandId: String)
    fun nextOrder(): Long
}

/** Local copy of server state so the app reads offline. Everything is keyed by server. */
interface CacheStore {
    fun projects(serverKey: String): List<Project>
    fun putProjects(serverKey: String, projects: List<Project>)
    fun sessions(serverKey: String): List<Session>
    /** Replaces the whole list, so sessions gone from the server (purged) are dropped. */
    fun putSessions(serverKey: String, sessions: List<Session>)
    fun putSession(serverKey: String, session: Session)
    fun events(serverKey: String, sessionId: String): List<StoredEvent>
    fun appendEvent(serverKey: String, event: StoredEvent)
    fun replaceEvents(serverKey: String, sessionId: String, events: List<StoredEvent>, upToSequence: Long)
    /** The last sequence number this device has for the session. */
    fun cursor(serverKey: String, sessionId: String): Long
}

class InMemoryOutbox : OutboxStore {
    private val items = linkedMapOf<String, OutboxItem>()
    private var order = 0L

    override fun all(serverKey: String) = items.values.filter { it.serverKey == serverKey }.sortedBy { it.order }
    override fun get(commandId: String) = items[commandId]
    override fun put(item: OutboxItem) {
        items[item.commandId] = item
    }
    override fun remove(commandId: String) {
        items.remove(commandId)
    }
    override fun nextOrder(): Long = ++order
}

class InMemoryCache : CacheStore {
    private val projects = mutableMapOf<String, List<Project>>()
    private val sessions = mutableMapOf<String, MutableMap<String, Session>>()
    private val events = mutableMapOf<Pair<String, String>, MutableList<StoredEvent>>()
    private val cursors = mutableMapOf<Pair<String, String>, Long>()

    override fun projects(serverKey: String) = projects[serverKey].orEmpty()
    override fun putProjects(serverKey: String, projects: List<Project>) {
        this.projects[serverKey] = projects
    }
    override fun sessions(serverKey: String) = sessions[serverKey]?.values?.sortedByDescending { it.lastActivityAt }.orEmpty()
    override fun putSessions(serverKey: String, sessions: List<Session>) {
        this.sessions[serverKey] = sessions.associateBy { it.id }.toMutableMap()
    }
    override fun putSession(serverKey: String, session: Session) {
        sessions.getOrPut(serverKey) { mutableMapOf() }[session.id] = session
    }
    override fun events(serverKey: String, sessionId: String) = events[serverKey to sessionId].orEmpty()
    override fun appendEvent(serverKey: String, event: StoredEvent) {
        events.getOrPut(serverKey to event.sessionId) { mutableListOf() }.add(event)
        cursors[serverKey to event.sessionId] = event.sequence
    }
    override fun replaceEvents(serverKey: String, sessionId: String, events: List<StoredEvent>, upToSequence: Long) {
        this.events[serverKey to sessionId] = events.toMutableList()
        cursors[serverKey to sessionId] = upToSequence
    }
    override fun cursor(serverKey: String, sessionId: String) = cursors[serverKey to sessionId] ?: 0L
}
