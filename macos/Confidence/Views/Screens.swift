import ConfidenceCore
import SwiftUI

/// Pick a project (the last one used is preselected), type, send, now or on a schedule. The text is kept as a draft until sent.
struct NewSessionScreen: View {
    @Environment(AppModel.self) private var model
    let projectId: String?
    let draftId: String?
    let server: ServerState

    @State private var sessionId = ""
    @State private var picked: String?
    @State private var text = ""
    @State private var files: [DraftAttachment] = []
    @State private var patch = AgentConfigPatch()
    @State private var schedule: ScheduleChoice?
    @State private var scheduling = false
    @State private var loaded = false

    var body: some View {
        let projects = sortedProjects(server)
        let config = applyPatch(model.defaultConfig(server.key), patch)
        VStack(spacing: 0) {
            HStack {
                Picker("Project", selection: $picked) {
                    ForEach(projects, id: \.id) { p in Text(p.name).tag(Optional(p.id)) }
                }
                .fixedSize()
                .hoverHighlight()
                Button { scheduling = true } label: {
                    Label(pickedSchedule.map { pickerLabel($0) } ?? "Start Now", systemImage: "clock")
                }
                .hoverHighlight()
                .accessibilityIdentifier("schedule-picker")
                if pickedSchedule != nil {
                    Button { schedule = nil } label: { Image(systemName: "xmark") }
                        .buttonStyle(QuietButtonStyle())
                        .help("Start now instead")
                        .accessibilityLabel("Start now instead")
                        .accessibilityIdentifier("schedule-clear")
                }
                Spacer()
            }
            .padding(16)
            Spacer()
            Divider()
            Composer(text: $text, files: $files, schedule: { scheduling = true }) { _ in send() }
        }
        .sheet(isPresented: $scheduling) {
            ScheduleSheet(initial: pickedSchedule ?? .defaultChoice(), allowNewSession: true, candidates: candidates) { c, _ in schedule = c }
        }
        .navigationTitle("New Session")
        .toolbar {
            ToolbarItemGroup {
                AgentMenu(config: config, pending: false, agents: model.agents(server.key)) { patch = merge(patch, $0) }
                if draftId != nil {
                    Button(role: .destructive) {
                        model.discardSessionDraft(server.key, sessionId)
                        text = ""
                        files = []
                        model.route = nil
                    } label: {
                        Label("Discard Draft", systemImage: "trash")
                    }
                }
            }
        }
        .onAppear(perform: load)
        .onDisappear(perform: save)
        .task(id: "\(text)/\(picked ?? "")/\(patch.hashValue)/\(files.map(\.id))/\(pickedSchedule.hashValue)") {
            guard loaded else { return }
            try? await Task.sleep(for: .milliseconds(400))
            save()
        }
    }

    private func load() {
        guard !loaded else { return }
        let projects = server.projects.filter { $0.trashedAt == nil }
        sessionId = draftId ?? UUID().uuidString.lowercased()
        let saved = server.sessionDrafts[sessionId]
        // The last used project: this Mac's last pick, else the server's most recent.
        let lastUsed = model.state.prefs["lastProject:\(server.key)"].flatMap { id in projects.contains { $0.id == id } ? id : nil }
            ?? projects.filter { $0.kind == .project }.max { ($0.lastUsedAt ?? 0) < ($1.lastUsedAt ?? 0) }?.id
            ?? server.home?.id
        picked = (projectId ?? saved?.projectId).flatMap { id in projects.contains { $0.id == id } ? id : nil } ?? lastUsed
        text = saved?.text ?? ""
        files = saved?.attachments ?? []
        patch = saved?.config ?? AgentConfigPatch()
        schedule = saved?.schedule?.restored()
        loaded = true
    }

    private func save() {
        guard loaded else { return }
        model.saveSessionDraft(server.key, SessionDraft(id: sessionId, projectId: picked, text: text, config: patch, updatedAt: Int(Date().timeIntervalSince1970 * 1000), attachments: files, schedule: pickedSchedule))
    }

    /// Sessions in the picked project that a schedule can wait for.
    private var candidates: [Session] {
        let project = server.projects.first { $0.id == picked }
        return settleCandidates(server.sessions, projectId: project?.kind == .project ? project?.id : nil) { id in
            id == sessionId || server.draftIds.contains(id) || server.sessionDrafts[id] != nil
        }
    }

    /// A session to wait for that can no longer be picked (another project, settled, trashed or deleted) drops back to starting now.
    private var pickedSchedule: ScheduleChoice? {
        guard let s = schedule, let id = s.afterSettled else { return schedule }
        return candidates.contains { $0.id == id } ? s : nil
    }

    private func pickerLabel(_ c: ScheduleChoice) -> String {
        c.describe(target: c.afterSettled.map { SettleTarget(server.sessions, id: $0) } ?? .gone)
    }

    private func send() {
        let prompt = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty || !files.isEmpty else { return }
        let project = server.projects.first { $0.id == picked }
        if let picked { model.setPref("lastProject:\(server.key)", picked) }
        var input: [String: JSONValue] = ["sessionId": .string(sessionId), "prompt": .string(prompt), "messageId": .string(UUID().uuidString.lowercased())]
        if let project, project.kind == .project { input["projectId"] = .string(project.id) }
        if case .object(let c) = AppModel.json(patch), !c.isEmpty { input["config"] = .object(c) }
        if !files.isEmpty { input["attachments"] = .array(files.map(\.input)) }
        if let pickedSchedule { input["schedule"] = AppModel.json(pickedSchedule.input) }
        model.run(Operations.sessionsCreate, .object(input))
        loaded = false
        text = ""
        files = []
        schedule = nil
        model.discardSessionDraft(server.key, sessionId)
        model.route = .session(sessionId)
    }

    /// A new agent resets model and effort, as on the server.
    private func merge(_ a: AgentConfigPatch, _ b: AgentConfigPatch) -> AgentConfigPatch {
        let reset = b.agent != nil && b.agent != a.agent
        return AgentConfigPatch(agent: b.agent ?? a.agent, model: b.model ?? (reset ? nil : a.model), effort: b.effort ?? (reset ? nil : a.effort), permissions: b.permissions ?? a.permissions)
    }
}

struct SessionListScreen: View {
    enum Kind { case project(String), settled }

    @Environment(AppModel.self) private var model
    let kind: Kind
    let server: ServerState

    var body: some View {
        let (title, sessions, project) = contents
        List {
            if let project {
                Text(project.kind == .home ? "Sessions without a project share one folder: \(project.path)" : project.path)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
            }
            if sessions.isEmpty {
                Text(empty).foregroundStyle(.secondary)
            }
            ForEach(sessions, id: \.id) { s in
                Button { open(s) } label: {
                    SessionRow(session: s, server: server, showProject: project == nil).contentShape(.rect)
                }
                .buttonStyle(.plain)
            }
        }
        .navigationTitle(title)
        .toolbar {
            if let project {
                ToolbarItemGroup {
                    Button { model.route = .newSession(projectId: project.id, draftId: nil) } label: {
                        Label("New Session in \(project.name)", systemImage: "plus")
                    }
                    if project.kind != .home {
                        Menu {
                            ProjectMenu(project: project, server: server)
                        } label: {
                            Label("More", systemImage: "ellipsis.circle")
                        }
                    }
                }
            }
        }
    }

    private var contents: (String, [Session], Project?) {
        switch kind {
        case .settled:
            return ("Settled", settledSessions(server), nil)
        case .project(let id):
            let p = server.projects.first { $0.id == id }
            let list = server.sessions.filter { s in s.trashedAt == nil && (s.projectId == id || (p?.kind == .home && s.projectId == nil)) }
                .sorted { $0.lastActivityAt > $1.lastActivityAt }
            return (p?.name ?? "Project", list, p)
        }
    }

    private var empty: String {
        if case .settled = kind { return "No settled sessions." }
        return "No sessions yet."
    }

    private func open(_ s: Session) {
        if let d = server.sessionDrafts[s.id] {
            model.route = .newSession(projectId: d.projectId, draftId: d.id)
        } else {
            model.route = .session(s.id)
        }
    }
}

/// Sessions in the trash, with the days left before they are deleted for good.
struct TrashScreen: View {
    @Environment(AppModel.self) private var model
    let server: ServerState

    var body: some View {
        let trashed = server.sessions.filter { $0.trashedAt != nil }.sorted { ($0.trashedAt ?? 0) > ($1.trashedAt ?? 0) }
        let projects = server.projects.filter { $0.trashedAt != nil }
        List {
            Text("Items here are deleted for good after 30 days.").foregroundStyle(.secondary)
            if trashed.isEmpty && projects.isEmpty { Text("The trash is empty.").foregroundStyle(.secondary) }
            ForEach(trashed, id: \.id) { s in
                HStack {
                    VStack(alignment: .leading) {
                        Text(s.title)
                        Text(daysLeft(s.purgeAt)).font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("Restore") { model.run(Operations.sessionsRestore, ["sessionId": .string(s.id)], done: "Restored") }.hoverHighlight()
                    // Permanent: the engine asks "Are you sure?" before anything is queued.
                    Button("Delete", role: .destructive) { model.run(Operations.sessionsPurge, ["sessionId": .string(s.id)]) }
                        .hoverHighlight()
                        .accessibilityIdentifier("purge")
                }
            }
            ForEach(projects, id: \.id) { p in
                HStack {
                    ProjectIconView(project: p, size: 20)
                    VStack(alignment: .leading) {
                        Text(p.name)
                        Text("Project · \(daysLeft(p.purgeAt))").font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("Restore") { model.run(Operations.projectsRestore, ["projectId": .string(p.id)], done: "Restored \(p.name)") }.hoverHighlight()
                }
            }
        }
        .navigationTitle("Trash")
    }
}

/// As on Android: "Deleted today", "1 day left", "5 days left".
func daysLeft(_ purgeAt: Int?, now: Date = Date()) -> String {
    guard let purgeAt else { return "" }
    let dayMs = 86_400_000
    let days = (max(0, purgeAt - Int(now.timeIntervalSince1970 * 1000)) + dayMs - 1) / dayMs
    switch days {
    case 0: return "Deleted today"
    case 1: return "1 day left"
    default: return "\(days) days left"
    }
}

/// Every reversible action, newest first, any of which can be undone later.
struct UndoHistoryScreen: View {
    @Environment(AppModel.self) private var model
    let server: ServerState
    @State private var entries: [UndoEntry]?
    @State private var error: String?

    var body: some View {
        // Reversible actions still in the outbox: undoing them cancels them before they are sent.
        let queued = server.outbox.filter { Operations.all[$0.op]?.kind == .reversible && $0.status == .queued }
        List {
            ForEach(queued, id: \.commandId) { o in
                HStack {
                    VStack(alignment: .leading) {
                        Text(opLabel(o.op))
                        Text("Not sent yet").font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("Undo") { model.undoQueued(o.commandId, server: server.key) }.hoverHighlight()
                }
            }
            if let error, queued.isEmpty { Text(error).foregroundStyle(.secondary) }
            if entries?.isEmpty == true && queued.isEmpty { Text("Nothing to undo.").foregroundStyle(.secondary) }
            ForEach(entries ?? [], id: \.undoId) { e in
                HStack {
                    VStack(alignment: .leading) {
                        Text(e.description)
                        Text(ago(e.createdAt) + (e.actor == .agent ? " · by an agent" : "")).font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    if e.undone {
                        Text("Undone").foregroundStyle(.secondary)
                    } else {
                        Button("Undo") { model.run(Operations.undoRun, ["undoId": .string(e.undoId)]) }.hoverHighlight()
                    }
                }
            }
        }
        .navigationTitle("Undo History")
        .task(id: "\(model.topicTick)/\(server.connected)") { load() }
    }

    private func load() {
        model.request(Operations.undoList, server: server.key) { r in
            if r.ok, let out = r.output, let list = try? ProtocolJSON.decode(UndoListOutput.self, from: out) {
                entries = list.entries
                error = nil
            } else if entries == nil {
                error = r.error?.message ?? "Can't load the history while offline."
            }
        }
    }
}

/// This Mac's settings and the server's, the outbox, and the paired servers, as on Android.
struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var addingServer = false
    @State private var sharing = false

    var body: some View {
        if let server = model.state.current {
            let settings = model.settings(server.key).map { shown($0, server) }
            let deviceScope = server.deviceId.map { "device:\($0)" }
            let device = settings.filter { $0.scope == deviceScope }
            let serverSettings = settings.filter { $0.scope == "server" }
            Form {
                if settings.isEmpty { Text("Settings show once the app has connected.").foregroundStyle(.secondary) }
                if !device.isEmpty {
                    Section("This Mac") {
                        ForEach(device, id: \.key) { SettingRow(entry: $0, server: server, deviceSetting: true) }
                    }
                }
                if !serverSettings.isEmpty {
                    Section("Agents and sessions") {
                        ForEach(serverSettings, id: \.key) { SettingRow(entry: $0, server: server, deviceSetting: false) }
                    }
                }
                Section("Waiting to send") {
                    let waiting = server.outbox.filter { $0.status != .sent }
                    if waiting.isEmpty { Text("Nothing waiting.").foregroundStyle(.secondary) }
                    ForEach(waiting, id: \.commandId) { o in
                        HStack {
                            VStack(alignment: .leading) {
                                Text(opLabel(o.op))
                                Text(statusLabel(o.status) + (o.error.map { ": \($0.message)" } ?? "")).font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if o.status == .failed { Button("Retry") { model.retry(o.commandId, server: server.key) }.hoverHighlight() }
                        }
                    }
                }
                Section(model.state.servers.count > 1 ? "Servers" : "More") {
                    if model.state.servers.count > 1 {
                        ForEach(model.state.servers, id: \.key) { s in
                            HStack {
                                VStack(alignment: .leading) {
                                    Text(s.name)
                                    Text("\(s.url) · \(AppModel.status(s.connection))").font(.caption).foregroundStyle(.secondary)
                                }
                                Spacer()
                                if s.key == server.key {
                                    Text("Current").foregroundStyle(.secondary)
                                } else {
                                    Button("Use") { model.setCurrentServer(s.key) }.hoverHighlight()
                                }
                            }
                        }
                    }
                    Button("Show Pairing Link…") { sharing = true }.hoverHighlight()
                    Button("Add Another Server…") { addingServer = true }.hoverHighlight()
                }
            }
            .formStyle(.grouped)
            .sheet(isPresented: $addingServer) {
                PairingView(firstRun: false).frame(width: 520, height: 320)
            }
            .sheet(isPresented: $sharing) {
                PairingLinkView(server: server).frame(width: 420, height: 520)
            }
        } else {
            Text("Pair with a server first.").padding()
        }
    }

    /// Settings changes still in the outbox show at once.
    private func shown(_ e: SettingEntry, _ server: ServerState) -> SettingEntry {
        let pending = server.outbox.last {
            $0.op == Operations.settingsSet && $0.status != .sent && $0.status != .failed
                && $0.input["key"]?.stringValue == e.key && $0.input["scope"]?.stringValue == e.scope
        }
        guard let value = pending?.input["value"] else { return e }
        var copy = e
        copy.value = value
        return copy
    }
}

private struct SettingRow: View {
    @Environment(AppModel.self) private var model
    let entry: SettingEntry
    let server: ServerState
    let deviceSetting: Bool
    @State private var draft = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(entry.description)
                Spacer()
                // Settings only the user can change in System Settings aren't changed here, except what this Mac can apply itself.
                if !deviceSetting || entry.systemScreen == nil || entry.key == "app.launchAtLogin" { control }
            }
            if let note = entry.note {
                Text(note).font(.caption).foregroundStyle(.secondary)
            }
            if deviceSetting {
                Text("Wanted: \(display(entry.value)) · On this Mac: \(entry.actual.map(display) ?? "Not reported")")
                    .font(.caption)
                    .foregroundStyle(entry.actual != nil && entry.actual != entry.value ? .orange : .secondary)
                if let screen = entry.systemScreen, entry.actual != nil, entry.actual != entry.value {
                    Button("Open System Settings") { DeviceState.open(screen) }.hoverHighlight()
                }
            }
        }
    }

    @ViewBuilder
    private var control: some View {
        switch entry.type {
        case .boolean:
            Toggle("", isOn: Binding(get: { entry.value.boolValue ?? false }, set: { set(.bool($0)) }))
                .labelsHidden()
                .toggleStyle(.switch)
                .hoverHighlight()
        case .enum:
            Picker("", selection: Binding(get: { entry.value.stringValue ?? "" }, set: { set(.string($0)) })) {
                ForEach(entry.allowed ?? [], id: \.self) { Text($0).tag($0) }
            }
            .labelsHidden()
            .fixedSize()
            .hoverHighlight()
        case .string, .integer:
            TextField("", text: $draft, prompt: Text("Default"))
                .textFieldStyle(.roundedBorder)
                .frame(width: 180)
                .onAppear { draft = entry.value.stringValue ?? entry.value.intValue.map(String.init) ?? "" }
                .onChange(of: entry.value) { draft = entry.value.stringValue ?? entry.value.intValue.map(String.init) ?? "" }
                .onSubmit {
                    let current = entry.value.stringValue ?? entry.value.intValue.map(String.init) ?? ""
                    guard draft != current else { return }
                    set(entry.type == .integer ? .integer(Int(draft) ?? 0) : .string(draft))
                }
        }
    }

    private func set(_ value: JSONValue) {
        model.run(Operations.settingsSet, ["scope": .string(entry.scope), "key": .string(entry.key), "value": value], done: "Setting changed", server: server.key)
    }

    private func display(_ v: JSONValue) -> String {
        switch v {
        case .null: "Not set"
        case .string(let s): s.isEmpty ? "Not set" : s
        case .bool(let b): b ? "On" : "Off"
        case .integer(let i): "\(i)"
        case .number(let d): "\(d)"
        default: AppModel.text(v)
        }
    }
}
