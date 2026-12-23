import Foundation
import XCTest
@testable import ConfidenceCore

/// Matches `ScheduleTextTest` on Android.
final class ScheduleTextTests: XCTestCase {
    private let uk = Locale(identifier: "en_GB")
    private let london = TimeZone(identifier: "Europe/London")!

    func testDescribesRepeats() {
        XCTAssertEqual(describeRecurrence(Recurrence(every: 1, unit: .day, timeZone: "UTC"), locale: uk), "Every day")
        XCTAssertEqual(describeRecurrence(Recurrence(every: 15, unit: .minute, timeZone: "UTC"), locale: uk), "Every 15 minutes")
        // Monday first, whatever order they come in; 0 is Sunday.
        XCTAssertEqual(describeRecurrence(Recurrence(every: 2, unit: .week, weekdays: [0, 5, 1], timeZone: "UTC"), locale: uk), "Every 2 weeks on Mon, Fri, Sun")
    }

    func testDescribesTimesNearAndFar() {
        let now = 1_766_188_800_000 // Sat 20 Dec 2025, 00:00 in London
        XCTAssertEqual(describeTime(now + 9 * 3_600_000, now: now, zone: london, locale: uk), "Today, 09:00")
        XCTAssertEqual(describeTime(now + 33 * 3_600_000, now: now, zone: london, locale: uk), "Tomorrow, 09:00")
        XCTAssertEqual(describeTime(now + 81 * 3_600_000, now: now, zone: london, locale: uk), "Tue 23 Dec, 09:00")
        XCTAssertEqual(describeTime(1_798_794_000_000, now: now, zone: london, locale: uk), "Fri 1 Jan 2027, 09:00")
    }

    func testDescribesASessionsSchedule() {
        let now = 1_766_188_800_000
        let once = Schedule(runAt: now + 9 * 3_600_000, prompt: "hi", repeat: .newSession)
        XCTAssertEqual(describeSchedule(once, started: false, now: now, zone: london, locale: uk), "Starts today, 09:00")
        XCTAssertEqual(describeSchedule(once, started: true, now: now, zone: london, locale: uk), "Sends today, 09:00")
        var daily = once
        daily.recurrence = Recurrence(every: 1, unit: .day, timeZone: "Europe/London")
        XCTAssertEqual(describeSchedule(daily, started: false, now: now, zone: london, locale: uk), "Every day, a new session each time. Next: Today, 09:00")
        daily.repeat = .sameSession
        XCTAssertEqual(describeSchedule(daily, started: true, now: now, zone: london, locale: uk), "Every day, in this session. Next: Today, 09:00")
    }

    func testChoiceSendsWeekdaysOnlyForWeeks() {
        var c = ScheduleChoice(runAt: 1, unit: .day, weekdays: [1], timeZone: "UTC")
        XCTAssertNil(c.recurrence!.weekdays)
        XCTAssertEqual(c.repeat, c.input.repeat)
        XCTAssertEqual(c.input.repeat, .newSession)
        c.unit = .week
        c.weekdays = [3, 1]
        XCTAssertEqual(c.recurrence!.weekdays, [1, 3])
        c.unit = nil
        XCTAssertNil(c.input.recurrence)
    }

    func testARepeatCanStartNow() {
        let now = 1_766_188_800_000
        var c = ScheduleChoice(runAt: 5, unit: .day, timeZone: "UTC", startNow: true)
        XCTAssertNil(c.input.runAt)
        XCTAssertEqual(c.describe(now: now, zone: london, locale: uk), "Every day from now")
        c.startNow = false
        XCTAssertEqual(c.input.runAt, 5)
        // A single run always has a time.
        c.startNow = true
        c.unit = nil
        XCTAssertEqual(c.input.runAt, 5)
    }

    func testTheDefaultIsTheNextWholeHourStartingNow() {
        let c = ScheduleChoice.defaultChoice(now: 1_766_188_800_000 + 1_234_567)
        XCTAssertEqual(c.runAt, 1_766_188_800_000 + 3_600_000)
        XCTAssertTrue(c.startNow)
        XCTAssertNil(c.unit)
        XCTAssertEqual(c.input.runAt, c.runAt)
        XCTAssertEqual(ScheduleChoice.defaultChoice(repeat: .sameSession).repeat, .sameSession)
    }

    func testAChoiceRoundTripsAsJSON() throws {
        let c = ScheduleChoice(runAt: 1_000, unit: .week, every: 2, weekdays: [1, 5], repeat: .sameSession, timeZone: "Europe/London")
        XCTAssertEqual(try JSONDecoder().decode(ScheduleChoice.self, from: JSONEncoder().encode(c)), c)
    }

    func testARestoredScheduleNeverRunsAtAPastTime() {
        let once = ScheduleChoice(runAt: 1_000, timeZone: "UTC")
        XCTAssertEqual(once.restored(now: 1_000), once)
        XCTAssertNil(once.restored(now: 1_001))
        var repeating = once
        repeating.unit = .day
        var started = repeating
        started.startNow = true
        XCTAssertEqual(repeating.restored(now: 2_000), started)
        XCTAssertEqual(started.restored(now: 2_000), started)
    }

    func testAChoiceFromASessionsSchedule() {
        let s = Schedule(runAt: 9, prompt: "p", recurrence: Recurrence(every: 3, unit: .week, weekdays: [2], timeZone: "Asia/Tokyo"), repeat: .sameSession)
        XCTAssertEqual(ScheduleChoice(s), ScheduleChoice(runAt: 9, unit: .week, every: 3, weekdays: [2], repeat: .sameSession, timeZone: "Asia/Tokyo"))
    }

    private func session(_ id: String, title: String = "", projectId: String? = nil, status: SessionStatus = .idle, trashed: Bool = false) -> Session {
        Session(
            id: id, projectId: projectId, title: title.isEmpty ? id : title, status: status, config: AgentConfig(agent: "fake", permissions: .ask),
            createdAt: 0, lastActivityAt: 0, lastSequence: 0, trashedAt: trashed ? 1 : nil
        )
    }

    func testAChoiceThatWaitsForASessionSendsOnlyThatSession() {
        let c = ScheduleChoice(runAt: 5, unit: .day, repeat: .sameSession, timeZone: "UTC", startNow: true, afterSettled: "s1")
        XCTAssertEqual(c.input, ScheduleInput(afterSettled: "s1", repeat: .sameSession))
    }

    func testAChoiceFromAScheduleThatWaitsForASession() {
        let s = Schedule(runAt: 9, afterSettled: "s1", prompt: "p", repeat: .newSession)
        XCTAssertEqual(ScheduleChoice(s).afterSettled, "s1")
        XCTAssertEqual(ScheduleChoice(s).input, ScheduleInput(afterSettled: "s1", repeat: .newSession))
    }

    func testARestoredDraftKeepsAChoiceThatWaitsForASession() throws {
        let c = ScheduleChoice(runAt: 1_000, timeZone: "UTC", afterSettled: "s1")
        XCTAssertEqual(c.restored(now: 5_000), c)
        XCTAssertEqual(try JSONDecoder().decode(ScheduleChoice.self, from: JSONEncoder().encode(c)), c)
    }

    func testThePickerNamesTheSessionItWaitsFor() {
        let c = ScheduleChoice(runAt: 1_000, timeZone: "UTC", afterSettled: "s1")
        XCTAssertEqual(c.describe(target: .session(title: "Fix the build")), "When \"Fix the build\" is settled")
        XCTAssertEqual(c.describe(target: .gone), "When a session is settled")
    }

    func testTheCardSaysWhichSessionItWaitsForOrThatItIsGone() {
        let s = Schedule(runAt: 9, afterSettled: "s1", prompt: "p", repeat: .newSession)
        XCTAssertEqual(describeSchedule(s, started: false, target: .session(title: "Fix the build")), "Starts when \"Fix the build\" is settled")
        XCTAssertEqual(describeSchedule(s, started: true, target: .session(title: "Fix the build")), "Sends when \"Fix the build\" is settled")
        XCTAssertEqual(describeSchedule(s, started: false, target: .gone), "The session this was waiting for is gone")
    }

    func testTheTargetIsGoneWhenTrashedOrDeleted() {
        let sessions = [session("s1", title: "Fix the build"), session("s2", trashed: true)]
        XCTAssertEqual(SettleTarget(sessions, id: "s1"), .session(title: "Fix the build"))
        XCTAssertEqual(SettleTarget(sessions, id: "s2"), .gone)
        XCTAssertEqual(SettleTarget(sessions, id: "s3"), .gone)
    }

    func testCandidatesAreOtherActiveStartedSessionsInTheSameProject() {
        let sessions = [
            session("a", projectId: "p1"),
            session("b", projectId: "p1", status: .running),
            session("other-project", projectId: "p2"),
            session("no-project"),
            session("settled", projectId: "p1", status: .settled),
            session("scheduled", projectId: "p1", status: .scheduled),
            session("trashed", projectId: "p1", trashed: true),
            session("draft", projectId: "p1"),
            session("self", projectId: "p1"),
        ]
        let except: (String) -> Bool = { $0 == "self" || $0 == "draft" }
        XCTAssertEqual(settleCandidates(sessions, projectId: "p1", except: except).map(\.id), ["a", "b"])
        XCTAssertEqual(settleCandidates(sessions, projectId: nil, except: except).map(\.id), ["no-project"])
    }
}
