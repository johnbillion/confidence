package com.johnbillion.confidence

import com.johnbillion.confidence.protocol.AgentConfig
import com.johnbillion.confidence.protocol.PermissionMode
import com.johnbillion.confidence.protocol.ProtocolJson
import com.johnbillion.confidence.protocol.Recurrence
import com.johnbillion.confidence.protocol.RecurrenceUnit
import com.johnbillion.confidence.protocol.Schedule
import com.johnbillion.confidence.protocol.ScheduleInput
import com.johnbillion.confidence.protocol.ScheduleRepeat
import com.johnbillion.confidence.protocol.Session
import com.johnbillion.confidence.protocol.SessionStatus
import com.johnbillion.confidence.ui.ScheduleChoice
import com.johnbillion.confidence.ui.describeRecurrence
import com.johnbillion.confidence.ui.describeSchedule
import com.johnbillion.confidence.ui.describeTime
import com.johnbillion.confidence.ui.settleCandidates
import com.johnbillion.confidence.ui.settleTargetTitle
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.ZoneId
import java.util.Locale

class ScheduleTextTest {
    private val uk = Locale.UK
    private val london = ZoneId.of("Europe/London")

    @Test
    fun describesRepeats() {
        assertEquals("Every day", describeRecurrence(Recurrence(1, RecurrenceUnit.Day, timeZone = "UTC"), uk))
        assertEquals("Every 15 minutes", describeRecurrence(Recurrence(15, RecurrenceUnit.Minute, timeZone = "UTC"), uk))
        // Monday first, whatever order they come in; 0 is Sunday.
        assertEquals("Every 2 weeks on Mon, Fri, Sun", describeRecurrence(Recurrence(2, RecurrenceUnit.Week, listOf(0, 5, 1), "UTC"), uk))
    }

    @Test
    fun describesTimesNearAndFar() {
        val now = 1_766_188_800_000 // Sat 20 Dec 2025, 00:00 in London
        assertEquals("Today, 09:00", describeTime(now + 9 * 3_600_000, now, london, uk))
        assertEquals("Tomorrow, 09:00", describeTime(now + 33 * 3_600_000, now, london, uk))
        assertEquals("Tue 23 Dec, 09:00", describeTime(now + 81 * 3_600_000, now, london, uk))
        assertEquals("Fri 1 Jan 2027, 09:00", describeTime(1_798_794_000_000, now, london, uk))
    }

    @Test
    fun choiceSendsWeekdaysOnlyForWeeks() {
        val c = ScheduleChoice(runAt = 1, unit = RecurrenceUnit.Day, weekdays = setOf(1), timeZone = "UTC")
        assertNull(c.recurrence()!!.weekdays)
        assertEquals(listOf(1L, 3L), c.copy(unit = RecurrenceUnit.Week, weekdays = setOf(3, 1)).recurrence()!!.weekdays)
        assertNull(c.copy(unit = null).toInput().recurrence)
        assertEquals(ScheduleRepeat.NewSession, c.toInput().repeat)
    }

    @Test
    fun aRepeatCanStartNow() {
        val c = ScheduleChoice(runAt = 5, unit = RecurrenceUnit.Day, timeZone = "UTC", startNow = true)
        assertNull(c.toInput().runAt)
        assertEquals("Every day from now", c.describe())
        assertEquals(5L, c.copy(startNow = false).toInput().runAt)
        // A single run always has a time.
        assertEquals(5L, c.copy(unit = null).toInput().runAt)
    }

    @Test
    fun aDraftKeepsItsSchedule() {
        val c = ScheduleChoice(runAt = 1_000, unit = RecurrenceUnit.Week, every = 2, weekdays = setOf(1, 5), repeat = ScheduleRepeat.SameSession, timeZone = "Europe/London")
        val draft = SessionDraft("s1", text = "hi", schedule = c)
        val json = ProtocolJson.encodeToString(SessionDraft.serializer(), draft)
        assertEquals(draft, ProtocolJson.decodeFromString(SessionDraft.serializer(), json))
        // Drafts saved before schedules were kept still load.
        assertNull(ProtocolJson.decodeFromString(SessionDraft.serializer(), """{"id":"s1","text":"hi"}""").schedule)
    }

    @Test
    fun aRestoredScheduleNeverRunsAtAPastTime() {
        val once = ScheduleChoice(runAt = 1_000, timeZone = "UTC")
        assertEquals(once, once.restored(now = 1_000))
        assertNull(once.restored(now = 1_001))
        val repeat = once.copy(unit = RecurrenceUnit.Day)
        assertEquals(repeat.copy(startNow = true), repeat.restored(now = 2_000))
        assertEquals(repeat.copy(startNow = true), repeat.copy(startNow = true).restored(now = 2_000))
    }

    @Test
    fun aChoiceCanWaitForASessionToBeSettled() {
        val c = ScheduleChoice(runAt = 1_000, unit = RecurrenceUnit.Day, timeZone = "UTC", startNow = true, afterSettled = "s1")
        assertEquals(ScheduleInput(afterSettled = "s1", repeat = ScheduleRepeat.NewSession), c.toInput())
        val schedule = Schedule(runAt = 5, afterSettled = "s1", prompt = "hi", repeat = ScheduleRepeat.NewSession)
        assertEquals("s1", ScheduleChoice.from(schedule).afterSettled)
        assertNull(ScheduleChoice.from(schedule.copy(afterSettled = null)).afterSettled)
    }

    @Test
    fun aRestoredDraftKeepsWaitingForASession() {
        val c = ScheduleChoice(runAt = 1_000, timeZone = "UTC", afterSettled = "s1")
        assertEquals(c, c.restored(now = 2_000))
        val draft = SessionDraft("s2", text = "hi", schedule = c)
        val json = ProtocolJson.encodeToString(SessionDraft.serializer(), draft)
        assertEquals("s1", ProtocolJson.decodeFromString(SessionDraft.serializer(), json).schedule?.afterSettled)
    }

    @Test
    fun describesWaitingForASession() {
        val c = ScheduleChoice(runAt = 1_000, timeZone = "UTC", afterSettled = "s1")
        assertEquals("When \"Fix the build\" is settled", c.describe("Fix the build"))
        assertEquals("When a session is settled", c.describe(null))
        val s = Schedule(runAt = 5, afterSettled = "s1", prompt = "hi", repeat = ScheduleRepeat.NewSession)
        assertEquals("Starts when Fix the build is settled", describeSchedule(s, started = false, targetTitle = "Fix the build"))
        assertEquals("Sends when Fix the build is settled", describeSchedule(s, started = true, targetTitle = "Fix the build"))
        assertEquals("The session this was waiting for is gone", describeSchedule(s, started = false, targetTitle = null))
    }

    @Test
    fun findsSessionsToWaitFor() {
        fun session(id: String, projectId: String? = "p1", status: SessionStatus = SessionStatus.Idle, trashedAt: Long? = null) =
            Session(id = id, projectId = projectId, title = "T $id", status = status, config = AgentConfig(agent = "claude", permissions = PermissionMode.Ask), createdAt = 0, lastActivityAt = 0, lastSequence = 0, trashedAt = trashedAt)
        val sessions = listOf(
            session("ok"),
            session("running", status = SessionStatus.Running),
            session("self"),
            session("draft"),
            session("other", projectId = "p2"),
            session("none", projectId = null),
            session("settled", status = SessionStatus.Settled),
            session("scheduled", status = SessionStatus.Scheduled),
            session("trashed", trashedAt = 1),
        )
        assertEquals(listOf("ok", "running"), settleCandidates(sessions, "p1") { it == "self" || it == "draft" }.map { it.id })
        assertEquals(listOf("none"), settleCandidates(sessions, null) { false }.map { it.id })
        assertEquals("T ok", settleTargetTitle(sessions, "ok"))
        assertNull(settleTargetTitle(sessions, "trashed"))
        assertNull(settleTargetTitle(sessions, "missing"))
    }
}
