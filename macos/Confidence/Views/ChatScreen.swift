import AppKit
import ConfidenceCore
import SwiftUI

struct ChatScreen: View {
    @Environment(AppModel.self) private var model
    let sessionId: String
    let server: ServerState

    @State private var text = ""
    @State private var files: [DraftAttachment] = []
    @State private var renaming = false
    @State private var newTitle = ""
    @State private var stopAt: Date?
    @State private var forceStop = false
    /// The sheet's starting choice and prompt, and whether it edits the current schedule rather than scheduling the typed message.
    @State private var scheduling: Scheduling?

    struct Scheduling: Identifiable {
        let id = UUID()
        let initial: ScheduleChoice
        let prompt: String
        let editing: Bool
    }

    var body: some View {
        let session = server.sessions.first { $0.id == sessionId }
        Group {
            if let session {
                chat(session)
            } else {
                missing
            }
        }
        .onAppear {
            model.openSession(sessionId, server: server.key)
            (text, files) = model.messageDraft(server.key, sessionId)
        }
        .onDisappear {
            model.closeSession(sessionId, server: server.key)
            model.saveMessageDraft(server.key, sessionId, text, files)
        }
        .task(id: "\(text)/\(files.map(\.id))") {
            try? await Task.sleep(for: .milliseconds(400))
            model.saveMessageDraft(server.key, sessionId, text, files)
        }
    }

    /// A fork opens before the server has made it; its session arrives with the command's result.
    @ViewBuilder
    private var missing: some View {
        let forking = server.outbox.last { $0.op == Operations.sessionsFork && $0.input["newSessionId"]?.stringValue == sessionId }
        if let forking, forking.status == .failed {
            Text("Could not make the fork: \(forking.error?.message ?? "the server refused it")").foregroundStyle(.red)
        } else if forking != nil {
            HStack(spacing: 12) {
                ProgressView().controlSize(.small)
                Text("Making the fork…")
            }
        } else {
            ContentUnavailableView("This session is gone", systemImage: "questionmark.bubble")
        }
    }

    private func chat(_ session: Session) -> some View {
        let view = buildChatState(events: server.events[sessionId] ?? [], outbox: server.outbox, sessionId: sessionId)
        let settled = view.settled || session.status == .settled
        let statusNote: String? = settled ? "Settled. Send a message to reopen it."
            : view.agentStopped ? "The agent stopped. Send a message to start it again."
            : view.waitingForYou ? "Waiting for you." : nil
        let forkNote = session.forkedFrom.map { f in
            f.method == .replay ? "Forked by replay: the agent was given the history up to the fork." : "Forked from another session."
        }
        let pending = session.status == .scheduled
        return VStack(spacing: 0) {
            if server.loading.contains(sessionId) {
                ProgressView("Loading the conversation…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .accessibilityIdentifier("chat-loading")
            } else {
                ChatList(items: view.items, turnRunning: view.turnRunning && !view.waitingForYou, forkNote: forkNote, statusNote: statusNote, sessionId: sessionId, server: server)
            }
            Divider()
            if let schedule = session.schedule {
                ScheduleCard(
                    schedule: schedule,
                    started: !pending,
                    target: schedule.afterSettled.map { SettleTarget(server.sessions, id: $0) } ?? .gone,
                    onOpenTarget: {
                        if let id = schedule.afterSettled { model.route = .session(id) }
                    },
                    onEdit: {
                        scheduling = Scheduling(initial: ScheduleChoice(schedule), prompt: schedule.prompt, editing: true)
                    },
                    onStop: {
                        if pending {
                            model.run(Operations.sessionsDelete, ["sessionId": .string(sessionId)], done: "Cancelled")
                            model.route = nil
                        } else {
                            model.run(Operations.sessionsSchedule, ["sessionId": .string(sessionId)], done: "Schedule stopped")
                        }
                    }
                )
            }
            // A session that hasn't started takes no messages; its schedule card says what it will send.
            if !pending {
                Composer(text: $text, files: $files, turnRunning: view.turnRunning, send: { send(queue: $0) }, fork: { fork(view) }, schedule: scheduleMessage) {
                    if view.turnRunning { stopButton }
                }
            }
        }
        .sheet(item: $scheduling) { s in
            ScheduleSheet(initial: s.initial, allowNewSession: pending, candidates: candidates(for: session), prompt: s.prompt) { c, prompt in
                var input: [String: JSONValue] = ["sessionId": .string(sessionId), "schedule": AppModel.json(c.input)]
                if let prompt, !prompt.isEmpty { input["prompt"] = .string(prompt) }
                model.run(Operations.sessionsSchedule, .object(input), done: s.editing ? "Schedule changed" : "Scheduled")
                if !s.editing { clearMessage() }
            }
        }
        .navigationTitle(view.title ?? session.title)
        .toolbar {
            ToolbarItemGroup {
                AgentMenu(config: session.nextConfig ?? session.config, pending: session.nextConfig != nil, agents: model.agents(server.key)) { p in
                    model.run(Operations.sessionsConfigure, ["sessionId": .string(sessionId), "config": AppModel.json(p)], done: "Applies from the next turn")
                }
                Menu {
                    Button("Rename…") {
                        newTitle = session.title
                        renaming = true
                    }
                    Button("Terminal") { model.route = .terminal(sessionId: sessionId) }
                    SessionMenu(session: session, server: server)
                } label: {
                    Label("More", systemImage: "ellipsis.circle")
                }
                .accessibilityIdentifier("session-menu")
            }
        }
        .alert("Rename", isPresented: $renaming) {
            TextField("Title", text: $newTitle)
            Button("Save") {
                let t = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty { model.run(Operations.sessionsRename, ["sessionId": .string(sessionId), "title": .string(t)], done: "Renamed") }
            }
            Button("Cancel", role: .cancel) {}
        }
        .task(id: "\(view.turnRunning)/\(stopAt?.timeIntervalSince1970 ?? 0)") {
            forceStop = false
            if !view.turnRunning {
                stopAt = nil
                return
            }
            guard stopAt != nil else { return }
            try? await Task.sleep(for: .seconds(2))
            forceStop = true
        }
    }

    /// An icon, not a text button, so switching to Force stop doesn't move the text field.
    @ViewBuilder
    private var stopButton: some View {
        if forceStop {
            Button { model.run(Operations.sessionsStop, ["sessionId": .string(sessionId), "force": true]) } label: {
                Image(systemName: "xmark.octagon.fill").foregroundStyle(.red)
            }
            .help("Force stop")
            .buttonStyle(QuietButtonStyle())
        } else {
            Button {
                stopAt = Date()
                model.run(Operations.sessionsStop, ["sessionId": .string(sessionId)])
            } label: {
                Image(systemName: "stop.circle")
            }
            .help("Stop")
            .keyboardShortcut(".", modifiers: .command)
            .buttonStyle(QuietButtonStyle())
        }
    }

    private var message: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var hasMessage: Bool { !message.isEmpty || !files.isEmpty }

    private func clearMessage() {
        text = ""
        files = []
    }

    /// During a turn the server steers when the agent can; `queue` asks it to wait for the turn to end.
    private func send(queue: Bool) {
        guard hasMessage else { return }
        var input: [String: JSONValue] = ["sessionId": .string(sessionId), "messageId": .string(UUID().uuidString.lowercased()), "text": .string(message)]
        if !files.isEmpty { input["attachments"] = .array(files.map(\.input)) }
        if queue { input["queue"] = true }
        model.run(Operations.sessionsSend, .object(input))
        clearMessage()
    }

    private func candidates(for session: Session) -> [Session] {
        settleCandidates(server.sessions, projectId: session.projectId) { id in
            id == sessionId || server.draftIds.contains(id) || server.sessionDrafts[id] != nil
        }
    }

    private func scheduleMessage() {
        if !files.isEmpty {
            model.tell("Files can only be scheduled when starting a new session.")
        } else if message.isEmpty {
            model.tell("Type the message to schedule first.")
        } else {
            scheduling = Scheduling(initial: .defaultChoice(repeat: .sameSession), prompt: message, editing: false)
        }
    }

    /// Forks from the end of the session, sending the message box's contents as the fork's first message.
    private func fork(_ view: ChatState) {
        let seq = server.events[sessionId]?.last?.sequence
        if view.turnRunning {
            model.tell("Can't fork while the agent is working. Stop the turn or wait for it to finish.")
        } else if server.draftIds.contains(sessionId) || seq == nil {
            model.tell("Can't fork until the server has this session.")
        } else if let seq {
            let newId = UUID().uuidString.lowercased()
            var input: [String: JSONValue] = ["sessionId": .string(sessionId), "atSequence": .integer(seq), "newSessionId": .string(newId)]
            if hasMessage { input["messageId"] = .string(UUID().uuidString.lowercased()) }
            if !message.isEmpty { input["text"] = .string(message) }
            if !files.isEmpty { input["attachments"] = .array(files.map(\.input)) }
            model.run(Operations.sessionsFork, .object(input))
            clearMessage()
            model.route = .session(newId)
        }
    }
}

/// The chat. While a turn runs it follows the bottom; scrolling up pauses that until you scroll back down.
/// When the turn ends on an agent message taller than the window, it scrolls once to that message's top.
private struct ChatList: View {
    let items: [ChatItem]
    let turnRunning: Bool
    let forkNote: String?
    let statusNote: String?
    let sessionId: String
    let server: ServerState

    @State private var position = ScrollPosition(edge: .bottom)
    @State private var following = true
    @State private var atBottom = true
    @State private var userScrolled = false
    @State private var viewport: CGFloat = 0
    @State private var heights: [String: CGFloat] = [:]

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 6) {
                if let forkNote { Note(text: forkNote) }
                ForEach(items, id: \.key) { item in
                    ChatRow(item: item, sessionId: sessionId, server: server)
                        .id(item.key)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { heights[item.key] = $0 }
                }
                if let statusNote { Note(text: statusNote) }
            }
            .padding(.vertical, 12)
            .scrollTargetLayout()
        }
        .scrollPosition($position)
        .defaultScrollAnchor(.bottom)
        .onScrollGeometryChange(for: Bool.self) { g in
            g.contentOffset.y + g.containerSize.height >= g.contentSize.height - 24
        } action: { _, bottom in
            atBottom = bottom
        }
        .onScrollGeometryChange(for: CGFloat.self) { $0.containerSize.height } action: { _, h in viewport = h }
        // Reacting to the laid-out content height, not to the items, so the scroll lands on the real bottom.
        .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height } action: { _, _ in
            if following { position.scrollTo(edge: .bottom) }
        }
        .onScrollPhaseChange { _, phase in
            switch phase {
            case .tracking, .interacting, .decelerating:
                following = false
                userScrolled = true
            case .idle where userScrolled:
                userScrolled = false
                if atBottom { following = true }
            default:
                break
            }
        }
        // A new message from you, on any device, starts following again.
        .onChange(of: lastUserKey) {
            following = true
            position.scrollTo(edge: .bottom)
        }
        .onChange(of: turnRunning) { _, running in
            guard !running, following, case .assistant(let a)? = items.last, (heights[a.key] ?? 0) > viewport else { return }
            following = false
            withAnimation { position.scrollTo(id: a.key, anchor: .top) }
        }
        .overlay(alignment: .bottomTrailing) {
            if !atBottom {
                Button {
                    following = true
                    withAnimation { position.scrollTo(edge: .bottom) }
                } label: {
                    Image(systemName: "arrow.down").frame(width: 16, height: 16)
                }
                .buttonStyle(QuietButtonStyle(padding: 8, cornerRadius: 16))
                .glassEffect(in: .circle)
                .help("Jump to bottom")
                .padding(12)
            }
        }
    }

    private var lastUserKey: String? {
        items.last { if case .user = $0 { true } else { false } }?.key
    }
}

private struct Note: View {
    let text: String

    var body: some View {
        Text(text)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(.quaternary)
    }
}

private struct ChatRow: View {
    @Environment(AppModel.self) private var model
    let item: ChatItem
    let sessionId: String
    let server: ServerState

    var body: some View {
        Group {
            switch item {
            case .user(let u): user(u)
            case .assistant(let a):
                VStack(alignment: .leading, spacing: 2) {
                    MarkdownView(a.text)
                    CopyButton(text: a.text)
                }
            case .reasoning(let r): Reasoning(text: r.text)
            case .tool(let t): ToolCard(tool: t)
            case .files(let f):
                VStack(alignment: .leading) {
                    ForEach(Array(f.changes.enumerated()), id: \.offset) { _, c in
                        Text("\(c.kind.rawValue) \(c.path)").font(.caption.monospaced())
                    }
                }
                .card()
            case .plan(let p):
                VStack(alignment: .leading, spacing: 2) {
                    Text("Plan").font(.headline)
                    ForEach(Array(p.entries.enumerated()), id: \.offset) { _, e in
                        Text("\(e.status == .completed ? "✓" : e.status == .inProgress ? "▸" : "○") \(e.text)").font(.callout)
                    }
                }
                .card()
            case .approval(let a): ApprovalCard(item: a, sessionId: sessionId, server: server)
            case .notice(let n):
                Text(n.text).font(.caption).foregroundStyle(n.level == .error ? .red : .secondary)
            }
        }
        .padding(.horizontal, 16)
        .frame(maxWidth: .infinity, alignment: alignment)
    }

    private var alignment: Alignment {
        if case .user = item { return .trailing }
        return .leading
    }

    private func user(_ u: ChatItem.User) -> some View {
        VStack(alignment: .trailing, spacing: 4) {
            if !u.text.isEmpty {
                Text(u.text)
                    .textSelection(.enabled)
                    .padding(10)
                    .background(Color.accentColor.opacity(0.15), in: .rect(cornerRadius: 12))
                    .frame(maxWidth: 520, alignment: .trailing)
                CopyButton(text: u.text)
            }
            ForEach(Array(u.attachments.enumerated()), id: \.offset) { _, f in
                Label(f.name, systemImage: "doc").font(.caption)
            }
            if let error = u.error {
                Text(error).font(.caption).foregroundStyle(.red)
            }
            HStack {
                if u.status != .sent {
                    Text(statusLabel(u.status)).font(.caption).accessibilityIdentifier("message-status")
                    if u.status == .failed, let o = server.outbox.first(where: { $0.lane == sessionId && $0.input["messageId"]?.stringValue == String(u.key.dropFirst(2)) }) {
                        Button("Retry") { model.retry(o.commandId, server: server.key) }.hoverHighlight()
                        Button("Discard") { model.dismiss(o.commandId, server: server.key) }.hoverHighlight()
                    }
                }
                switch u.delivery {
                case "steered": Text("Steered the running turn").font(.caption).foregroundStyle(.secondary)
                case "queued": Text("Queued for the next turn").font(.caption).foregroundStyle(.secondary)
                default: EmptyView()
                }
            }
        }
    }
}

private struct CopyButton: View {
    let text: String

    var body: some View {
        Button {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
        } label: {
            Image(systemName: "doc.on.doc").font(.caption)
        }
        .buttonStyle(QuietButtonStyle(padding: 3))
        .foregroundStyle(.secondary)
        .help("Copy")
    }
}

private struct Reasoning: View {
    let text: String
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button { open.toggle() } label: {
                Label("Thinking", systemImage: open ? "chevron.down" : "chevron.right")
            }
            .buttonStyle(QuietButtonStyle())
            if open {
                Text(text).textSelection(.enabled)
            }
        }
        .font(.callout.italic())
        .foregroundStyle(.secondary)
    }
}

private struct ToolCard: View {
    let tool: ChatItem.Tool
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let output = tool.output {
                Button { open.toggle() } label: { header.frame(maxWidth: .infinity, alignment: .leading) }
                    .buttonStyle(QuietButtonStyle(padding: 2))
                if open {
                    Text(String(output.prefix(4000))).font(.caption.monospaced()).textSelection(.enabled)
                }
            } else {
                header.padding(2)
            }
        }
        .card()
    }

    private var header: some View {
        HStack(spacing: 8) {
            // A fixed-size slot, so the title stays put when the spinner turns into a tick.
            ZStack {
                if !tool.done {
                    ProgressView().controlSize(.mini)
                } else if tool.isError {
                    Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.red)
                } else {
                    Image(systemName: "checkmark").foregroundStyle(.secondary)
                }
            }
            .frame(width: 16, height: 16)
            toolName.font(.callout.weight(.medium)).foregroundStyle(tool.isError ? .red : .primary)
        }
    }

    /// The title, else the tool's name, with an MCP tool's server in bold.
    private var toolName: Text {
        if let title = tool.title { return Text(verbatim: title) }
        guard let mcp = McpToolLabel(tool.name) else { return Text(verbatim: tool.name) }
        return Text("\(Text(verbatim: mcp.lead).bold())\(Text(verbatim: mcp.rest))")
    }
}

private struct ApprovalCard: View {
    @Environment(AppModel.self) private var model
    let item: ChatItem.Approval
    let sessionId: String
    let server: ServerState
    @State private var answers: [String: String] = [:]

    var body: some View {
        // An answer still in the outbox counts as answered, so it isn't sent twice.
        let sent = server.outbox.first { $0.op == Operations.approvalsAnswer && $0.input["requestId"]?.stringValue == item.requestId }
        let answered = item.resolvedWith ?? sent?.input["optionId"]?.stringValue
        let given = item.answers ?? sent?.input["answers"]?.objectValue?.compactMapValues(\.stringValue) ?? [:]
        VStack(alignment: .leading, spacing: 8) {
            Text(item.title).font(.headline)
            if let detail = item.detail { Text(detail).font(.caption.monospaced()).textSelection(.enabled) }
            ForEach(item.questions, id: \.id) { q in
                Text(q.prompt)
                if let choices = q.choices, !choices.isEmpty {
                    Picker(q.prompt, selection: Binding(get: { answers[q.id] ?? given[q.id] ?? "" }, set: { answers[q.id] = $0 })) {
                        ForEach(choices, id: \.self) { Text($0).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .disabled(answered != nil)
                } else {
                    TextField("Answer", text: Binding(get: { answers[q.id] ?? given[q.id] ?? "" }, set: { answers[q.id] = $0 }))
                        .disabled(answered != nil)
                }
            }
            if let answered {
                // For questions the option is always "Send", so show what was chosen.
                let chosen = item.questions.compactMap { given[$0.id].flatMap { $0.isEmpty ? nil : $0 } }
                let label = chosen.isEmpty ? (item.options.first { $0.id == answered }?.label ?? answered) : chosen.joined(separator: ", ")
                Text("Answered: \(label)" + (item.resolvedWith == nil ? " (\(statusLabel(sent?.status ?? .queued).lowercased()))" : ""))
                    .font(.callout.weight(.medium))
            } else {
                HStack {
                    ForEach(item.options, id: \.id) { o in
                        Button(o.label) { answer(o.id) }
                            .accessibilityIdentifier("option-\(o.id)")
                            .disabled(o.kind == .allow && !allAnswered)
                            .buttonStyle(.borderedProminent)
                            .tint(o.kind == .deny ? .secondary : .accentColor)
                            .hoverHighlight()
                    }
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.orange.opacity(0.12), in: .rect(cornerRadius: 10))
    }

    private var allAnswered: Bool {
        item.questions.allSatisfy { !(answers[$0.id] ?? "").trimmingCharacters(in: .whitespaces).isEmpty }
    }

    private func answer(_ optionId: String) {
        var input: [String: JSONValue] = ["sessionId": .string(sessionId), "requestId": .string(item.requestId), "optionId": .string(optionId)]
        if !answers.isEmpty { input["answers"] = .object(answers.mapValues { .string($0) }) }
        model.run(Operations.approvalsAnswer, .object(input))
    }
}

private extension View {
    func card() -> some View {
        padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.quaternary.opacity(0.6), in: .rect(cornerRadius: 8))
    }
}

func configSummary(_ c: AgentConfig, _ agents: [AgentInfo]) -> String {
    let a = agents.first { $0.id == c.agent }
    let model = c.model.map { m in a?.models.first { $0.id == m }?.name ?? m }
    return [a?.name ?? (c.agent.isEmpty ? "Default agent" : c.agent), model, c.effort].compactMap { $0 }.joined(separator: " · ")
}

/// Applies a patch locally, the way the server does (an empty model or effort means the default).
func applyPatch(_ base: AgentConfig, _ p: AgentConfigPatch) -> AgentConfig {
    var c = base
    if let a = p.agent, a != c.agent {
        c.agent = a
        c.model = nil
        c.effort = nil
    }
    if let m = p.model { c.model = m.isEmpty ? nil : m }
    if let e = p.effort { c.effort = e.isEmpty ? nil : e }
    return c
}

/// Agent, model and effort behind one small menu in the toolbar, never in the message box.
struct AgentMenu: View {
    let config: AgentConfig
    let pending: Bool
    let agents: [AgentInfo]
    let onPatch: (AgentConfigPatch) -> Void

    var body: some View {
        let current = agents.first { $0.id == config.agent }
        Menu(configSummary(config, agents) + (pending ? " (next turn)" : "")) {
            Section("Agent") {
                let choices = agents.filter(\.available)
                ForEach(choices.isEmpty ? [current].compactMap { $0 } : choices, id: \.id) { a in
                    Toggle(a.name, isOn: Binding(get: { a.id == config.agent }, set: { _ in onPatch(AgentConfigPatch(agent: a.id)) }))
                }
            }
            if let current, !current.models.isEmpty {
                Section("Model") {
                    Toggle("Default", isOn: Binding(get: { config.model == nil }, set: { _ in onPatch(AgentConfigPatch(model: "")) }))
                }
                // Menus can't nest sections, so each tier is its own section after Model.
                ForEach(modelGroups(current.models), id: \.label) { g in
                    Section(g.label) {
                        ForEach(g.models, id: \.id) { m in
                            Toggle(isOn: Binding(get: { m.id == config.model }, set: { _ in onPatch(AgentConfigPatch(model: m.id)) })) {
                                Text(m.name)
                                // A second Text is the menu item's subtitle, the native stand-in for badges.
                                if let tags = m.tags, !tags.isEmpty {
                                    Text(tags.joined(separator: " · "))
                                }
                            }
                        }
                    }
                }
            }
            if let current, !current.efforts.isEmpty {
                Section("Effort") {
                    Toggle("Default", isOn: Binding(get: { config.effort == nil }, set: { _ in onPatch(AgentConfigPatch(effort: "")) }))
                    ForEach(current.efforts, id: \.self) { e in
                        Toggle(e, isOn: Binding(get: { e == config.effort }, set: { _ in onPatch(AgentConfigPatch(effort: e)) }))
                    }
                }
            }
        }
        .fixedSize()
    }
}
