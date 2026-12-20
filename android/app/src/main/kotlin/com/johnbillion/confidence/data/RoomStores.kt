package com.johnbillion.confidence.data

import com.johnbillion.confidence.protocol.ErrorInfo
import com.johnbillion.confidence.protocol.Project
import com.johnbillion.confidence.protocol.ProtocolJson
import com.johnbillion.confidence.protocol.Session
import com.johnbillion.confidence.protocol.StoredEvent
import com.johnbillion.confidence.protocol.UndoEntry
import com.johnbillion.confidence.sync.CacheStore
import com.johnbillion.confidence.sync.OutboxItem
import com.johnbillion.confidence.sync.OutboxStatus
import com.johnbillion.confidence.sync.OutboxStore

/*
 * Write-through stores: reads come from memory, every write also goes to Room. Use them only on
 * the sync thread. Events are loaded from Room per session the first time they are read.
 */

class RoomOutbox(private val dao: ConfidenceDao) : OutboxStore {
    private val items = linkedMapOf<String, OutboxItem>()
    private var order = 0L

    init {
        for (r in dao.outbox()) {
            val item = OutboxItem(
                commandId = r.commandId,
                serverKey = r.serverKey,
                lane = r.lane,
                op = r.op,
                input = ProtocolJson.parseToJsonElement(r.input),
                // A command that was being sent when the app died is checked against receipts after reconnecting.
                status = OutboxStatus.valueOf(r.status),
                createdAt = r.createdAt,
                order = r.ord,
                error = r.error?.let { ProtocolJson.decodeFromString(ErrorInfo.serializer(), it) },
                output = r.output?.let { ProtocolJson.parseToJsonElement(it) },
                undo = r.undo?.let { ProtocolJson.decodeFromString(UndoEntry.serializer(), it) },
                undoRequested = r.undoRequested,
            )
            items[item.commandId] = item
            order = maxOf(order, r.ord)
        }
    }

    override fun all(serverKey: String) = items.values.filter { it.serverKey == serverKey }.sortedBy { it.order }
    override fun get(commandId: String) = items[commandId]
    override fun put(item: OutboxItem) {
        items[item.commandId] = item
        dao.putOutbox(
            OutboxRow(
                commandId = item.commandId,
                serverKey = item.serverKey,
                lane = item.lane,
                op = item.op,
                input = item.input.toString(),
                status = item.status.name,
                createdAt = item.createdAt,
                ord = item.order,
                error = item.error?.let { ProtocolJson.encodeToString(ErrorInfo.serializer(), it) },
                output = item.output?.toString(),
                undo = item.undo?.let { ProtocolJson.encodeToString(UndoEntry.serializer(), it) },
                undoRequested = item.undoRequested,
            ),
        )
    }
    override fun remove(commandId: String) {
        items.remove(commandId)
        dao.removeOutbox(commandId)
    }
    override fun nextOrder(): Long = ++order
}

class RoomCache(private val dao: ConfidenceDao) : CacheStore {
    private val projects = mutableMapOf<String, List<Project>>()
    private val sessions = mutableMapOf<String, MutableMap<String, Session>>()
    private val events = mutableMapOf<Pair<String, String>, MutableList<StoredEvent>>()
    private val cursors = mutableMapOf<Pair<String, String>, Long>()

    init {
        dao.projects().groupBy { it.serverKey }.forEach { (k, rows) ->
            projects[k] = rows.map { ProtocolJson.decodeFromString(Project.serializer(), it.json) }
        }
        for (r in dao.sessions()) sessions.getOrPut(r.serverKey) { linkedMapOf() }[r.id] = ProtocolJson.decodeFromString(Session.serializer(), r.json)
        for (r in dao.cursors()) cursors[r.serverKey to r.sessionId] = r.cursor
    }

    override fun projects(serverKey: String) = projects[serverKey].orEmpty()
    override fun putProjects(serverKey: String, projects: List<Project>) {
        this.projects[serverKey] = projects
        dao.clearProjects(serverKey)
        dao.putProjects(projects.map { ProjectRow(serverKey, it.id, ProtocolJson.encodeToString(Project.serializer(), it)) })
    }

    override fun sessions(serverKey: String) = sessions[serverKey]?.values?.sortedByDescending { it.lastActivityAt }.orEmpty()
    override fun putSessions(serverKey: String, sessions: List<Session>) {
        val keep = sessions.map { it.id }.toSet()
        this.sessions[serverKey]?.keys?.filter { it !in keep }?.forEach { removeSession(serverKey, it) }
        sessions.forEach { putSession(serverKey, it) }
    }
    override fun putSession(serverKey: String, session: Session) {
        sessions.getOrPut(serverKey) { linkedMapOf() }[session.id] = session
        dao.putSession(SessionRow(serverKey, session.id, ProtocolJson.encodeToString(Session.serializer(), session)))
    }

    /** Drops a session that no longer exists on the server (purged). */
    fun removeSession(serverKey: String, sessionId: String) {
        sessions[serverKey]?.remove(sessionId)
        dao.removeSession(serverKey, sessionId)
        dao.clearEvents(serverKey, sessionId)
        events.remove(serverKey to sessionId)
    }

    private fun loaded(serverKey: String, sessionId: String) = events.getOrPut(serverKey to sessionId) {
        dao.events(serverKey, sessionId).mapTo(mutableListOf()) { ProtocolJson.decodeFromString(StoredEvent.serializer(), it.json) }
    }

    override fun events(serverKey: String, sessionId: String): List<StoredEvent> = loaded(serverKey, sessionId).toList()

    override fun appendEvent(serverKey: String, event: StoredEvent) {
        loaded(serverKey, event.sessionId) += event
        dao.putEvents(listOf(row(serverKey, event)))
        setCursor(serverKey, event.sessionId, event.sequence)
    }

    override fun replaceEvents(serverKey: String, sessionId: String, events: List<StoredEvent>, upToSequence: Long) {
        this.events[serverKey to sessionId] = events.toMutableList()
        dao.clearEvents(serverKey, sessionId)
        dao.putEvents(events.map { row(serverKey, it) })
        setCursor(serverKey, sessionId, upToSequence)
    }

    override fun cursor(serverKey: String, sessionId: String) = cursors[serverKey to sessionId] ?: 0L

    private fun setCursor(serverKey: String, sessionId: String, cursor: Long) {
        cursors[serverKey to sessionId] = cursor
        dao.putCursor(CursorRow(serverKey, sessionId, cursor))
    }

    private fun row(serverKey: String, e: StoredEvent) =
        EventRow(serverKey, e.sessionId, e.sequence, ProtocolJson.encodeToString(StoredEvent.serializer(), e))
}
