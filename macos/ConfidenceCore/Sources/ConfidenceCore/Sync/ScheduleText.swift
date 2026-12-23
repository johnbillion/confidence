import Foundation

/// A schedule being picked. `unit` is nil for a single run. Weekdays use the server's numbering, 0 for Sunday.
/// `startNow` makes a repeat start when it is saved instead of at `runAt`. A single run always uses `runAt`.
/// `afterSettled` waits for that session to be settled instead of a time, once only.
/// The same as `ScheduleChoice` on Android and the web.
public struct ScheduleChoice: Codable, Hashable, Sendable {
    public var runAt: Int
    public var unit: RecurrenceUnit?
    public var every: Int
    public var weekdays: Set<Int>
    public var `repeat`: ScheduleRepeat
    public var timeZone: String
    public var startNow: Bool
    public var afterSettled: String?

    public init(runAt: Int, unit: RecurrenceUnit? = nil, every: Int = 1, weekdays: Set<Int> = [], `repeat`: ScheduleRepeat = .newSession, timeZone: String = TimeZone.current.identifier, startNow: Bool = false, afterSettled: String? = nil) {
        self.runAt = runAt
        self.unit = unit
        self.every = every
        self.weekdays = weekdays
        self.repeat = `repeat`
        self.timeZone = timeZone
        self.startNow = startNow
        self.afterSettled = afterSettled
    }

    /// The next whole hour, or now for a repeat.
    public static func defaultChoice(now: Int = nowMs(), `repeat`: ScheduleRepeat = .newSession) -> ScheduleChoice {
        let hour = 3_600_000
        return ScheduleChoice(runAt: (now / hour + 1) * hour, repeat: `repeat`, startNow: true)
    }

    public init(_ s: Schedule) {
        self.init(
            runAt: s.runAt,
            unit: s.recurrence?.unit,
            every: s.recurrence?.every ?? 1,
            weekdays: Set(s.recurrence?.weekdays ?? []),
            repeat: s.repeat,
            timeZone: s.recurrence?.timeZone ?? TimeZone.current.identifier,
            afterSettled: s.afterSettled
        )
    }

    public var startsNow: Bool { unit != nil && startNow }

    public var recurrence: Recurrence? {
        guard let unit else { return nil }
        return Recurrence(every: every, unit: unit, weekdays: unit == .week && !weekdays.isEmpty ? weekdays.sorted() : nil, timeZone: timeZone)
    }

    // The server starts a schedule with no run time now.
    public var input: ScheduleInput {
        if let afterSettled { return ScheduleInput(afterSettled: afterSettled, repeat: `repeat`) }
        return ScheduleInput(runAt: startsNow ? nil : runAt, recurrence: recurrence, repeat: `repeat`)
    }

    /// For a restored draft: a single run whose time has passed is dropped, and a repeat whose start has passed starts now.
    /// Waiting for a session is kept here; New session drops it once that session can't be picked.
    public func restored(now: Int = nowMs()) -> ScheduleChoice? {
        if afterSettled != nil || startsNow || runAt >= now { return self }
        guard unit != nil else { return nil }
        var c = self
        c.startNow = true
        return c
    }

    /// The picker's label in New session: "Tomorrow, 09:00", "Every day from now", "Every day from tomorrow, 09:00",
    /// or `When "Fix the build" is settled` with `target`, the session an `afterSettled` choice waits for.
    public func describe(target: SettleTarget = .gone, now: Int = nowMs(), zone: TimeZone = .current, locale: Locale = .current) -> String {
        if afterSettled != nil {
            if case .session(let title) = target { return "When \"\(title)\" is settled" }
            return "When a session is settled"
        }
        let t = describeTime(runAt, now: now, zone: zone, locale: locale)
        guard let r = recurrence else { return t }
        let from = startsNow ? "now" : (t.hasPrefix("Today") || t.hasPrefix("Tomorrow")) ? t.prefix(1).lowercased() + t.dropFirst() : t
        return "\(describeRecurrence(r, locale: locale)) from \(from)"
    }

    public static func nowMs() -> Int { Int(Date().timeIntervalSince1970 * 1000) }
}

public func unitName(_ unit: RecurrenceUnit, plural: Bool) -> String { plural ? "\(unit.rawValue)s" : unit.rawValue }

/// Server weekday `d` (0 is Sunday): "Mon", or "Monday" with `long`.
public func weekdayName(_ d: Int, long: Bool = false, locale: Locale = .current) -> String {
    var cal = Calendar(identifier: .gregorian)
    cal.locale = locale
    return (long ? cal.weekdaySymbols : cal.shortWeekdaySymbols)[((d % 7) + 7) % 7]
}

/// "Every day", "Every 2 weeks on Mon, Fri".
public func describeRecurrence(_ r: Recurrence, locale: Locale = .current) -> String {
    let base = r.every == 1 ? "Every \(unitName(r.unit, plural: false))" : "Every \(r.every) \(unitName(r.unit, plural: true))"
    // Monday first.
    let days = (r.weekdays ?? []).sorted { ($0 + 6) % 7 < ($1 + 6) % 7 }.map { weekdayName($0, locale: locale) }
    return days.isEmpty ? base : "\(base) on \(days.joined(separator: ", "))"
}

/// "Mon 21 Dec, 09:00", or "Today, 09:00" and "Tomorrow, 09:00" when close.
public func describeTime(_ at: Int, now: Int = ScheduleChoice.nowMs(), zone: TimeZone = .current, locale: Locale = .current) -> String {
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = zone
    let date = Date(timeIntervalSince1970: Double(at) / 1000)
    let today = cal.startOfDay(for: Date(timeIntervalSince1970: Double(now) / 1000))
    let days = cal.dateComponents([.day], from: today, to: cal.startOfDay(for: date)).day ?? 0
    let f = DateFormatter()
    f.locale = locale
    f.timeZone = zone
    let day: String
    switch days {
    case 0: day = "Today"
    case 1: day = "Tomorrow"
    default:
        f.dateFormat = cal.component(.year, from: date) == cal.component(.year, from: today) ? "EEE d MMM" : "EEE d MMM yyyy"
        day = f.string(from: date)
    }
    f.dateFormat = nil
    f.dateStyle = .none
    f.timeStyle = .short
    return "\(day), \(f.string(from: date))"
}

/// The session a schedule waits for, or `gone` when it is in the trash or deleted for good.
public enum SettleTarget: Hashable, Sendable {
    case session(title: String)
    case gone

    public init(_ sessions: [Session], id: String) {
        if let s = sessions.first(where: { $0.id == id }), s.trashedAt == nil {
            self = .session(title: s.title)
        } else {
            self = .gone
        }
    }

    public var title: String? {
        if case .session(let title) = self { return title }
        return nil
    }
}

/// Sessions a schedule can wait for: active ones in the same project (`projectId` nil for No project)
/// that have started, other than those `except` names.
public func settleCandidates(_ sessions: [Session], projectId: String?, except: (String) -> Bool) -> [Session] {
    sessions.filter { $0.projectId == projectId && $0.trashedAt == nil && $0.status != .settled && $0.status != .scheduled && !except($0.id) }
}

public let settleTargetGoneText = "The session this was waiting for is gone"

/// "Starts when "Fix the build" is settled", or that the session it waited for is gone.
public func describeAfterSettled(_ target: SettleTarget, started: Bool) -> String {
    guard let title = target.title else { return settleTargetGoneText }
    return "\(started ? "Sends" : "Starts") when \"\(title)\" is settled"
}

/// What a session's schedule card says. `target` is the session an `afterSettled` schedule waits for.
public func describeSchedule(_ s: Schedule, started: Bool, target: SettleTarget = .gone, now: Int = ScheduleChoice.nowMs(), zone: TimeZone = .current, locale: Locale = .current) -> String {
    if s.afterSettled != nil { return describeAfterSettled(target, started: started) }
    let t = describeTime(s.runAt, now: now, zone: zone, locale: locale)
    guard let r = s.recurrence else { return "\(started ? "Sends" : "Starts") \(t.prefix(1).lowercased() + t.dropFirst())" }
    let place = s.repeat == .newSession ? "a new session each time" : "in this session"
    return "\(describeRecurrence(r, locale: locale)), \(place). Next: \(t)"
}
