import ConfidenceCore
import SwiftUI

/// Sessions that need attention: running, waiting for you and unsettled, newest activity first.
func activeSessions(_ s: ServerState) -> [Session] {
    s.sessions.filter { $0.trashedAt == nil && $0.status != .settled }.sorted { $0.lastActivityAt > $1.lastActivityAt }
}

func settledSessions(_ s: ServerState) -> [Session] {
    s.sessions.filter { $0.trashedAt == nil && $0.status == .settled }.sorted { $0.lastActivityAt > $1.lastActivityAt }
}

func sortedProjects(_ s: ServerState) -> [Project] {
    s.projects.filter { $0.trashedAt == nil }.sorted {
        ($0.kind != .home ? 1 : 0, $0.name.lowercased()) < ($1.kind != .home ? 1 : 0, $1.name.lowercased())
    }
}

struct MainView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        // A server that has never synced has no projects yet ("No project" always exists once it has).
        if let server = model.state.current, server.projects.isEmpty {
            ConnectingView(server: server)
        } else if let server = model.state.current {
            NavigationSplitView {
                Sidebar(server: server)
                    .navigationSplitViewColumnWidth(min: 240, ideal: 300)
            } detail: {
                VStack(spacing: 0) {
                    ConnectionBanner(server: server)
                    FailedActions(server: server)
                    detail(server)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .toolbar {
                ToolbarItem(placement: .navigation) {
                    Button {
                        model.route = .newSession(projectId: nil, draftId: nil)
                    } label: {
                        Label("New Session", systemImage: "square.and.pencil")
                    }
                    .accessibilityIdentifier("new-session")
                }
            }
        }
    }

    @ViewBuilder
    private func detail(_ server: ServerState) -> some View {
        switch model.route {
        case .session(let id): ChatScreen(sessionId: id, server: server).id("\(server.key)/\(id)")
        case .newSession(let projectId, let draftId): NewSessionScreen(projectId: projectId, draftId: draftId, server: server).id("new/\(draftId ?? projectId ?? "")")
        case .project(let id): SessionListScreen(kind: .project(id), server: server)
        case .settled: SessionListScreen(kind: .settled, server: server)
        case .trash: TrashScreen(server: server)
        case .undoHistory: UndoHistoryScreen(server: server)
        case .terminal(let id): TerminalScreen(sessionId: id, server: server).id("terminal/\(server.key)/\(id)")
        case nil: ContentUnavailableView("No session open", systemImage: "bubble.left.and.text.bubble.right", description: Text("Pick a session, or start a new one with ⌘N."))
        }
    }
}

private struct Sidebar: View {
    @Environment(AppModel.self) private var model
    let server: ServerState
    @State private var addingProject = false

    var body: some View {
        @Bindable var model = model
        let active = activeSessions(server)
        List(selection: $model.route) {
            if model.state.servers.count > 1 {
                // Only with more than one server does the UI mention servers at all.
                Picker("Server", selection: Binding(get: { server.key }, set: { model.setCurrentServer($0) })) {
                    ForEach(model.state.servers, id: \.key) { Text($0.name).tag($0.key) }
                }
                .hoverHighlight()
            }
            Section("Active") {
                if active.isEmpty {
                    Text("Nothing running or waiting.").foregroundStyle(.secondary)
                }
                ForEach(active, id: \.id) { s in
                    SessionRow(session: s, server: server).tag(Route.session(s.id))
                }
            }
            Section {
                Label("Settled sessions", systemImage: "checkmark.circle")
                    .sidebarHover()
                    .badge(settledSessions(server).count)
                    .tag(Route.settled)
                Label("Trash", systemImage: "trash")
                    .sidebarHover()
                    .tag(Route.trash)
                Label("Undo history", systemImage: "arrow.uturn.backward")
                    .sidebarHover()
                    .tag(Route.undoHistory)
            }
            Section {
                ForEach(sortedProjects(server), id: \.id) { p in
                    let count = server.sessions.filter { $0.trashedAt == nil && ($0.projectId == p.id || (p.kind == .home && $0.projectId == nil)) }.count
                    Label { Text(p.name) } icon: { ProjectIconView(project: p, size: 16) }
                        .sidebarHover()
                        .badge(count)
                        .help(p.kind == .home ? "Sessions without a project" : p.path)
                        .contextMenu { ProjectMenu(project: p, server: server) }
                        .tag(Route.project(p.id))
                }
                ForEach(pendingProjects(server), id: \.commandId) { o in
                    Label { Text(pendingProjectLabel(o)).foregroundStyle(.secondary) } icon: { ProgressView().controlSize(.small) }
                }
            } header: {
                HStack {
                    Text("Projects")
                    Spacer()
                    Button { addingProject = true } label: { Image(systemName: "plus").accessibilityLabel("Add project") }
                        .buttonStyle(QuietButtonStyle(padding: 2))
                        .help("Add project")
                }
            }
        }
        .sheet(isPresented: $addingProject) { NewProjectView(server: server) }
        .alert("Rename Project", isPresented: Binding(get: { model.renamingProject != nil }, set: { if !$0 { model.renamingProject = nil } })) {
            ProjectRenameFields()
        }
    }
}

/// New session here, Rename and Remove. "No project" can't be renamed or removed.
struct ProjectMenu: View {
    @Environment(AppModel.self) private var model
    let project: Project
    let server: ServerState

    var body: some View {
        Button("New Session Here") { model.route = .newSession(projectId: project.id, draftId: nil) }
        if project.kind != .home {
            Button("Rename…") { model.renamingProject = (project.id, project.name) }
            Button("Remove", role: .destructive) {
                if model.route == .project(project.id) { model.route = nil }
                model.run(Operations.projectsRemove, ["projectId": .string(project.id)], done: "Removed \(project.name)", server: server.key)
            }
        }
    }
}

private struct ProjectRenameFields: View {
    @Environment(AppModel.self) private var model
    @State private var name = ""

    var body: some View {
        TextField("Name", text: $name).onAppear { name = model.renamingProject?.name ?? "" }
        Button("Save") {
            let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
            if let id = model.renamingProject?.id, !n.isEmpty {
                model.run(Operations.projectsRename, ["projectId": .string(id), "name": .string(n)], done: "Renamed")
            }
            model.renamingProject = nil
        }
        Button("Cancel", role: .cancel) { model.renamingProject = nil }
    }
}

/// A session in a list: status icon and label on the left, title, and project and age below.
struct SessionRow: View {
    @Environment(AppModel.self) private var model
    let session: Session
    let server: ServerState
    var showProject = true

    var body: some View {
        let draft = server.draftIds.contains(session.id)
        let unsent = server.sessionDrafts[session.id] != nil
        let project = server.projects.first { $0.id == session.projectId }?.name ?? "No project"
        HStack(spacing: 10) {
            StatusColumn(session: session, draft: draft, unsent: unsent)
            VStack(alignment: .leading, spacing: 2) {
                Text(session.title).lineLimit(1)
                HStack(spacing: 4) {
                    if showProject { ProjectIconView(project: server.projects.first { $0.id == session.projectId }, size: 12, fallback: false) }
                    Text(showProject ? "\(project) · \(ago(session.lastActivityAt))" : ago(session.lastActivityAt))
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }
        }
        .padding(.vertical, 2)
        .padding(.horizontal, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(.rect)
        .hoverBackground()
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("session-row")
        .contextMenu { SessionMenu(session: session, server: server) }
        .swipeActions(edge: .leading) {
            if !unsent && !draft && session.status != .scheduled {
                if session.status == .settled {
                    Button("Unsettle") { model.run(Operations.sessionsReopen, ["sessionId": .string(session.id)], done: "Unsettled") }.tint(.green)
                } else {
                    Button("Settle") {
                        model.askSettle(session) { model.run(Operations.sessionsSettle, ["sessionId": .string(session.id)], done: "Settled") }
                    }
                    .tint(.green)
                }
            }
        }
        .swipeActions(edge: .trailing) {
            if session.status == .settled {
                Button("Delete", role: .destructive) { model.run(Operations.sessionsDelete, ["sessionId": .string(session.id)], done: "Moved to the trash") }
            }
        }
    }
}

/// Settle or Unsettle, Delete, New session and Copy link: the context menu on a row and the session's toolbar menu.
struct SessionMenu: View {
    @Environment(AppModel.self) private var model
    let session: Session
    let server: ServerState

    var body: some View {
        let id = JSONValue.string(session.id)
        Button("New Session Here") { model.route = .newSession(projectId: session.projectId ?? server.home?.id, draftId: nil) }
        Button("Copy Link") {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(SessionLink(serverId: server.key, sessionId: session.id).description, forType: .string)
        }
        Divider()
        if session.status == .settled {
            Button("Unsettle") { model.run(Operations.sessionsReopen, ["sessionId": id], done: "Unsettled") }
        } else if session.status != .scheduled { // Nothing to settle before it starts.
            Button("Settle") {
                model.askSettle(session) {
                    model.run(Operations.sessionsSettle, ["sessionId": id], done: "Settled")
                    if model.route == .session(session.id) { model.route = nil }
                }
            }
        }
        Button("Move to Trash", role: .destructive) {
            model.run(Operations.sessionsDelete, ["sessionId": id], done: "Moved to the trash")
            if model.route == .session(session.id) { model.route = nil }
        }
    }
}

struct StatusColumn: View {
    let session: Session
    let draft: Bool
    let unsent: Bool

    var body: some View {
        let (label, icon, color) = Self.look(session, draft: draft, unsent: unsent)
        VStack(spacing: 2) {
            Image(systemName: icon)
                .foregroundStyle(color)
                .symbolEffect(.wiggle, options: .repeat(.periodic(delay: 5)), isActive: !draft && !unsent && session.status == .waiting)
            Text(label).font(.system(size: 9)).foregroundStyle(color).lineLimit(1)
        }
        .frame(width: 58)
    }

    /// Short labels, because they sit under the icon in a narrow column.
    static func look(_ s: Session, draft: Bool, unsent: Bool) -> (String, String, Color) {
        if unsent { return ("Draft", "square.and.pencil", .secondary) }
        if draft { return ("Not sent", "icloud.and.arrow.up", .secondary) }
        switch s.status {
        case .idle: return ("Unsettled", "checkmark.circle", .green)
        // Fixed hues, not the system accent, so no two statuses can match.
        case .running: return ("Running", "play.circle.fill", .blue)
        case .waiting: return ("Waiting", "bell.badge.fill", .orange)
        case .background: return ("Background", "hourglass", .purple)
        case .settled: return ("Settled", "checkmark.circle.fill", .secondary)
        case .error: return ("Error", "exclamationmark.circle.fill", .red)
        case .scheduled: return ("Scheduled", "clock", .teal)
        }
    }
}

func ago(_ at: Int, now: Int = Int(Date().timeIntervalSince1970 * 1000)) -> String {
    let m = (now - at) / 60_000
    if m < 1 { return "just now" }
    if m < 60 { return "\(m)m ago" }
    if m < 60 * 24 { return "\(m / 60)h ago" }
    return "\(m / (60 * 24))d ago"
}
