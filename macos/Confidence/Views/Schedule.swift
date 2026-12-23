import ConfidenceCore
import SwiftUI

/// Picks when to send and how to repeat. `allowNewSession` offers "New session each time", which only a
/// session that has not started can do. With `prompt`, the message can be changed too.
/// `candidates` are the sessions it can wait for to be settled instead of a time.
struct ScheduleSheet: View {
    let initial: ScheduleChoice
    let allowNewSession: Bool
    let candidates: [Session]
    var prompt: String?
    let onSave: (ScheduleChoice, String?) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var choice: ScheduleChoice
    @State private var waits: Bool
    @State private var everyText: String
    @State private var promptText: String?
    @State private var date: Date

    init(initial: ScheduleChoice, allowNewSession: Bool, candidates: [Session], prompt: String? = nil, onSave: @escaping (ScheduleChoice, String?) -> Void) {
        self.initial = initial
        self.allowNewSession = allowNewSession
        self.candidates = candidates
        self.prompt = prompt
        self.onSave = onSave
        var c = initial
        if !allowNewSession { c.repeat = .sameSession }
        _choice = State(initialValue: c)
        _waits = State(initialValue: initial.afterSettled != nil)
        _everyText = State(initialValue: String(initial.every))
        _promptText = State(initialValue: prompt)
        _date = State(initialValue: Date(timeIntervalSince1970: Double(initial.runAt) / 1000))
    }

    // Monday first; 0 is Sunday on the wire.
    private static let week = [1, 2, 3, 4, 5, 6, 0]

    private var every: Int? { Int(everyText).flatMap { (1...1000).contains($0) ? $0 : nil } }
    private var runAt: Int { Int(date.timeIntervalSince1970 * 1000) }
    private var valid: Bool {
        let when = waits ? candidates.contains(where: { $0.id == choice.afterSettled }) : (choice.unit == nil || every != nil)
        return when && (promptText.map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? true)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("Schedule").font(.headline).padding([.horizontal, .top], 20)
            Form {
                if promptText != nil {
                    Section("Message") {
                        TextField("Message", text: Binding(get: { promptText ?? "" }, set: { promptText = $0 }), axis: .vertical)
                            .labelsHidden()
                            .lineLimit(3...8)
                            .accessibilityIdentifier("schedule-prompt")
                    }
                }
                Section("When") {
                    Picker("When", selection: $waits) {
                        Text("At a set time").tag(false).accessibilityIdentifier("schedule-at-time")
                        Text("When a session is settled").tag(true).accessibilityIdentifier("schedule-after-settled")
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .accessibilityIdentifier("schedule-when")
                    if waits {
                        if candidates.isEmpty {
                            Text("No other active sessions in this project.")
                                .foregroundStyle(.secondary)
                                .accessibilityIdentifier("schedule-no-sessions")
                        } else {
                            Picker("Session", selection: $choice.afterSettled) {
                                ForEach(candidates, id: \.id) { s in
                                    Text(s.title).tag(Optional(s.id)).accessibilityIdentifier("schedule-after-\(s.id)")
                                }
                            }
                            .pickerStyle(.radioGroup)
                            .labelsHidden()
                            .accessibilityIdentifier("schedule-sessions")
                        }
                        Text("Starts once, when the session you pick is settled.").font(.caption).foregroundStyle(.secondary)
                    } else {
                        if choice.unit != nil {
                            Picker("Starts", selection: $choice.startNow) {
                                Text("Now").tag(true).accessibilityIdentifier("start-now")
                                Text("At a time").tag(false).accessibilityIdentifier("start-at")
                            }
                            .pickerStyle(.segmented)
                            .accessibilityIdentifier("schedule-start")
                        }
                        if !choice.startsNow {
                            DatePicker("Date", selection: $date, displayedComponents: .date)
                                .accessibilityIdentifier("schedule-date")
                            DatePicker("Time", selection: $date, displayedComponents: .hourAndMinute)
                                .accessibilityIdentifier("schedule-time")
                            if runAt < ScheduleChoice.nowMs() {
                                Text("That time has passed, so it runs now.").font(.caption).foregroundStyle(.red)
                            }
                        }
                    }
                }
                if !waits { repeatSection }
            }
            .formStyle(.grouped)
            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .hoverHighlight()
                Button("Save") { save() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(!valid)
                    .hoverHighlight()
                    .accessibilityIdentifier("schedule-save")
            }
            .padding([.horizontal, .bottom], 20)
        }
        .frame(width: 520)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("schedule-dialog")
    }

    private var repeatSection: some View {
        Section("Repeat") {
            Picker("Repeat", selection: $choice.unit) {
                Text("Once").tag(RecurrenceUnit?.none).accessibilityIdentifier("repeat-once")
                ForEach(RecurrenceUnit.allCases, id: \.self) { u in
                    Text(unitName(u, plural: true).capitalized).tag(Optional(u)).accessibilityIdentifier("repeat-\(u.rawValue)")
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .accessibilityIdentifier("schedule-repeat")
            if let unit = choice.unit {
                HStack {
                    Text("Every")
                    TextField("Every", text: $everyText)
                        .labelsHidden()
                        .frame(width: 64)
                        .onChange(of: everyText) { _, new in
                            let digits = String(new.filter(\.isNumber).prefix(4))
                            if digits != new { everyText = digits }
                        }
                        .accessibilityIdentifier("repeat-every")
                    Text(unitName(unit, plural: every != 1))
                    if every == nil { Text("1 to 1000").font(.caption).foregroundStyle(.red) }
                }
                if unit == .week { weekdays }
                if allowNewSession {
                    Picker("Each run", selection: $choice.repeat) {
                        Text("New session each time").tag(ScheduleRepeat.newSession).accessibilityIdentifier("repeat-new-session")
                        Text("Same session").tag(ScheduleRepeat.sameSession).accessibilityIdentifier("repeat-same-session")
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .accessibilityIdentifier("schedule-each-run")
                }
            }
        }
    }

    private var weekdays: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 4) {
                Text("On")
                ForEach(Self.week, id: \.self) { d in
                    Toggle(weekdayName(d), isOn: Binding(
                        get: { choice.weekdays.contains(d) },
                        set: { on in if on { choice.weekdays.insert(d) } else { choice.weekdays.remove(d) } }
                    ))
                    .toggleStyle(.button)
                    .hoverHighlight()
                    .accessibilityIdentifier("weekday-\(d)")
                }
            }
            if choice.weekdays.isEmpty {
                let first = choice.startsNow ? Date() : date
                let day = Calendar.current.component(.weekday, from: first) - 1
                Text("With no days picked, it repeats on \(weekdayName(day, long: true))s.").font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private func save() {
        guard valid else { return }
        var c = choice
        c.runAt = runAt
        if waits {
            c.unit = nil
            c.startNow = false
            c.every = 1
        } else {
            c.afterSettled = nil
            c.every = c.unit == nil ? 1 : (every ?? 1)
        }
        onSave(c, promptText?.trimmingCharacters(in: .whitespacesAndNewlines))
        dismiss()
    }
}

/// What a session's schedule will send and when, with Edit and Cancel, Stop repeating or Don't send.
/// `target` is the session an `afterSettled` schedule waits for; its title opens it with `onOpenTarget`.
struct ScheduleCard: View {
    let schedule: Schedule
    let started: Bool
    let target: SettleTarget
    let onOpenTarget: () -> Void
    let onEdit: () -> Void
    let onStop: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            summary
                .font(.callout.weight(.semibold))
            if !schedule.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(schedule.prompt).lineLimit(4).textSelection(.enabled)
            }
            if let files = schedule.attachments, !files.isEmpty {
                Text(files.map(\.name).joined(separator: ", ")).font(.caption).foregroundStyle(.secondary)
            }
            HStack {
                Button("Edit…", action: onEdit)
                    .hoverHighlight()
                    .accessibilityIdentifier("schedule-edit")
                Button(!started ? "Cancel" : schedule.recurrence != nil ? "Stop Repeating" : "Don't Send", action: onStop)
                    .hoverHighlight()
                    .accessibilityIdentifier("schedule-stop")
            }
            .padding(.top, 4)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.quaternary.opacity(0.6), in: .rect(cornerRadius: 16))
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("schedule-card")
    }

    @ViewBuilder
    private var summary: some View {
        if schedule.afterSettled != nil, let title = target.title {
            Label {
                HStack(spacing: 4) {
                    Text(started ? "Sends when" : "Starts when")
                    Button(title, action: onOpenTarget)
                        .buttonStyle(.link)
                        .help("Open \(title)")
                        .accessibilityIdentifier("schedule-target")
                    Text("is settled")
                }
            } icon: {
                Image(systemName: "clock")
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("schedule-summary")
        } else {
            Label(describeSchedule(schedule, started: started, target: target), systemImage: "clock")
                .accessibilityIdentifier("schedule-summary")
        }
    }
}
