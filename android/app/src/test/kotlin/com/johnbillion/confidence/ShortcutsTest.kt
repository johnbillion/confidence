package com.johnbillion.confidence

import com.johnbillion.confidence.protocol.AgentConfig
import com.johnbillion.confidence.protocol.PermissionMode
import com.johnbillion.confidence.protocol.Session
import com.johnbillion.confidence.protocol.SessionStatus
import org.junit.Assert.assertEquals
import org.junit.Test

class ShortcutsTest {
    private fun session(id: String, status: SessionStatus, at: Long, title: String = id, trashedAt: Long? = null) = Session(
        id = id,
        title = title,
        status = status,
        config = AgentConfig(agent = "fake", permissions = PermissionMode.entries.first()),
        createdAt = 0,
        lastActivityAt = at,
        lastSequence = 0,
        trashedAt = trashedAt,
    )

    @Test
    fun waitingFirstThenWorkingEachNewestFirst() {
        val sessions = listOf(
            session("run-old", SessionStatus.Running, 1),
            session("wait-old", SessionStatus.Waiting, 2),
            session("run-new", SessionStatus.Running, 5),
            session("wait-new", SessionStatus.Waiting, 4),
        )
        val list = sessionShortcuts("srv", sessions, 10)
        assertEquals(listOf("wait-new", "wait-old", "run-new", "run-old"), list.map { it.sessionId })
        assertEquals(listOf(true, true, false, false), list.map { it.waiting })
        assertEquals("session:srv:wait-new", list.first().id)
    }

    @Test
    fun leavesOutOtherStatusesAndTrashedSessions() {
        val sessions = SessionStatus.entries.mapIndexed { i, s -> session(s.wire, s, i.toLong()) } +
            session("trashed", SessionStatus.Waiting, 99, trashedAt = 1)
        assertEquals(listOf("waiting", "running"), sessionShortcuts("srv", sessions, 10).map { it.sessionId })
    }

    @Test
    fun keepsToTheLimit() {
        val sessions = (1..8).map { session("s$it", SessionStatus.Running, it.toLong()) }
        assertEquals(listOf("s8", "s7", "s6"), sessionShortcuts("srv", sessions, 3).map { it.sessionId })
        assertEquals(emptyList<SessionShortcut>(), sessionShortcuts("srv", sessions, 0))
        assertEquals(emptyList<SessionShortcut>(), sessionShortcuts("srv", sessions, -1))
    }

    @Test
    fun labelsAreTheTitleShortened() {
        val s = sessionShortcuts("srv", listOf(session("a", SessionStatus.Waiting, 1, title = "  Fix the flaky reconnect test please  ")), 1).single()
        assertEquals("Fix the f…", s.shortLabel)
        assertEquals("Fix the flaky reconnect…", s.longLabel)
        assertEquals("Short", sessionShortcuts("srv", listOf(session("b", SessionStatus.Running, 1, title = "Short")), 1).single().shortLabel)
        assertEquals("Session", sessionShortcuts("srv", listOf(session("c", SessionStatus.Running, 1, title = " ")), 1).single().shortLabel)
    }
}
