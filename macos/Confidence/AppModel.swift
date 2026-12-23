import AppKit
import ConfidenceCore
import Foundation
import Observation

struct ServerState {
    var key: String
    var name: String
    var url: String
    var connection: ConnectionState
    var connected: Bool
    var deviceId: String?
    var projects: [Project]
    /// Sessions from the server, sessions started offline and not sent yet, and unsent new-session drafts.
    var sessions: [Session]
    /// Sessions started offline and waiting in the outbox.
    var draftIds: Set<String>
    /// New sessions typed on this device and never sent, by session id.
    var sessionDrafts: [String: SessionDraft]
    var outbox: [OutboxItem]
    var confirmation: PendingConfirmation?
    /// Events of the sessions open on screen.
    var events: [String: [StoredEvent]]
    /// Open sessions still catching up on events this device has not seen.
    var loading: Set<String>
    var serverNewer: Bool

    var home: Project? { projects.first { $0.kind == .home } }
}

struct AppState {
    var loaded = false
    var servers: [ServerState] = []
    var currentKey: String?
    var prefs: [String: String] = [:]

    var current: ServerState? { servers.first { $0.key == currentKey } ?? servers.first }
}

/// A new session typed and not sent. It lives only on this device. `id` becomes the session id when sent.
struct SessionDraft: Codable, Hashable {
    var id: String
    var projectId: String?
    var text = ""
    var config = AgentConfigPatch()
    var updatedAt = 0
    var attachments: [DraftAttachment] = []
    var schedule: ScheduleChoice?

    init(id: String, projectId: String?, text: String, config: AgentConfigPatch, updatedAt: Int, attachments: [DraftAttachment], schedule: ScheduleChoice? = nil) {
        self.id = id
        self.projectId = projectId
        self.text = text
        self.config = config
        self.updatedAt = updatedAt
        self.attachments = attachments
        self.schedule = schedule
    }

    // Drafts saved before attachments or schedules existed have neither.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        projectId = try c.decodeIfPresent(String.self, forKey: .projectId)
        text = try c.decodeIfPresent(String.self, forKey: .text) ?? ""
        config = try c.decodeIfPresent(AgentConfigPatch.self, forKey: .config) ?? AgentConfigPatch()
        updatedAt = try c.decodeIfPresent(Int.self, forKey: .updatedAt) ?? 0
        attachments = try c.decodeIfPresent([DraftAttachment].self, forKey: .attachments) ?? []
        schedule = try c.decodeIfPresent(ScheduleChoice.self, forKey: .schedule)
    }

    var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && attachments.isEmpty }
}

/// Where the main window is.
enum Route: Hashable {
    case session(String)
    case newSession(projectId: String?, draftId: String?)
    case project(String)
    case settled
    case trash
    case undoHistory
    case terminal(sessionId: String)
}

/// The short message at the bottom of the window. Reversible actions get Undo for `UndoToast.seconds`.
struct Toast: Identifiable, Equatable {
    let id = UUID()
    var text: String
    var undo: (serverKey: String, commandId: String)?
    let shownAt = Date()

    static func == (a: Toast, b: Toast) -> Bool { a.id == b.id }
}

/// Why settling a session would cut its agent off, or nil when the agent isn't mid-turn.
func settleWarning(_ status: SessionStatus) -> String? {
    switch status {
    case .running, .background: "The agent is still working. Settling the session stops it."
    case .waiting: "The agent is waiting for your answer. Settling the session stops it."
    default: nil
    }
}

struct PendingSettle {
    let text: String
    let settle: () -> Void
}

/// Owns one sync engine per server and publishes an immutable `AppState` for the UI. Everything runs on the main thread.
@Observable
final class AppModel {
    private(set) var state = AppState()
    var route: Route?
    var toast: Toast?
    /// A `confidence://pair` link waiting for "Pair with <name>?".
    var pendingPair: PairingLink?
    /// A settle waiting for "Are you sure?" because the session's agent is still working.
    var pendingSettle: PendingSettle?
    /// The project whose Rename… was chosen, from the sidebar or the project's toolbar.
    var renamingProject: (id: String, name: String)?
    /// Bumped on every `changed` topic from a server, so open lists (undo history) refetch.
    private(set) var topicTick = 0

    @ObservationIgnored private let clock: LiveClock
    @ObservationIgnored private let transport: Transport
    @ObservationIgnored private let network: NetworkMonitor
    /// The in-process server UI tests run against, as Android's TestGraph does.
    @ObservationIgnored let fakeServer: FakeServer?
    @ObservationIgnored private let outbox = FileOutbox()
    @ObservationIgnored private let cache = FileCache()
    @ObservationIgnored private let prefs = Prefs()
    @ObservationIgnored let attachments = AttachmentFiles()
    @ObservationIgnored private let notifier = Notifier()
    /// The launch-at-login value last applied per server, so a refused change isn't retried on every refresh.
    @ObservationIgnored private var appliedLaunchAtLogin: [String: Bool] = [:]
    let projectIcons = ProjectIcons()
    @ObservationIgnored private var referencedFiles: Set<String> = []
    @ObservationIgnored private var engines: [String: SyncEngine] = [:]
    @ObservationIgnored private var order: [String] = []
    @ObservationIgnored private var listeners: [String: EngineListener] = [:]
    @ObservationIgnored private var open: [String: [String: Int]] = [:]
    /// The last presence each server was told, so only changes are sent.
    @ObservationIgnored private var presenceSent: [String: PresenceMessage] = [:]
    @ObservationIgnored private var presenceHeartbeat: Cancellable?
    /// Sequence each opening session must reach before its chat is drawn, by server and session.
    @ObservationIgnored private var catchingUp: [String: [String: Int]] = [:]
    @ObservationIgnored private var terminalWatchers: [UUID: (String, ServerMessage) -> Void] = [:]
    @ObservationIgnored private var publishScheduled = false
    @ObservationIgnored private var started = false

    init() {
        let clock = LiveClock()
        self.clock = clock
        if TestMode.enabled {
            let server = FakeServer(clock: clock)
            fakeServer = server
            transport = server
            network = NetworkMonitor(fake: TestMode.network)
        } else {
            fakeServer = nil
            transport = WebSocketTransport()
            network = NetworkMonitor()
        }
    }

    func start() {
        guard !started else { return }
        started = true
        if TestMode.enabled, TestMode.paired, prefs.servers.isEmpty {
            prefs.putServer(ServerRow(key: "srv-fake", url: "wss://box.tail1234.ts.net/ws", name: "box"))
        }
        for row in prefs.servers { addEngine(row) }
        network.onChange = { [weak self] s in
            guard let self else { return }
            for key in self.order { self.networkChanged(key, s) }
        }
        network.start()
        let center = NSWorkspace.shared.notificationCenter
        center.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.setForeground(false) }
        }
        center.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.setForeground(true) }
        }
        // Notification permission may have changed in System Settings.
        NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                for key in self.order where self.engines[key]?.isConnected == true { self.reportDevice(key) }
                self.reportPresence()
            }
        }
        NotificationCenter.default.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.reportPresence() }
        }
        if !prefs.servers.isEmpty && !TestMode.enabled { notifier.requestPermission() }
        publishNow()
    }

    /// Sends this Mac's actual device settings, then refreshes the settings.
    private func reportDevice(_ key: String) {
        Task {
            let actual = await DeviceState.actual()
            engines[key]?.request(Operations.devicesReport, ["actual": .object(actual)]) { [weak self] _ in self?.refreshSettings(key) }
        }
    }

    /// Applies the settings this Mac can change itself: launch at login.
    private func applyDeviceSettings(_ key: String) {
        guard !TestMode.enabled, let deviceId = state.servers.first(where: { $0.key == key })?.deviceId,
              let entry = settings(key).first(where: { $0.key == "app.launchAtLogin" && $0.scope == "device:\(deviceId)" }),
              let wanted = entry.value.boolValue, appliedLaunchAtLogin[key] != wanted
        else { return }
        appliedLaunchAtLogin[key] = wanted
        if entry.actual?.boolValue != wanted {
            DeviceState.setLaunchAtLogin(wanted)
            reportDevice(key)
        }
    }

    /// Saves the cache before the app quits.
    func flush() { cache.flush() }

    private func addEngine(_ row: ServerRow) {
        let engine = SyncEngine(serverKey: row.key, url: row.url, transport: transport, clock: clock, outbox: outbox, cache: cache, attachments: attachments)
        let listener = EngineListener(self, key: row.key)
        engine.addListener(listener)
        engines[row.key] = engine
        listeners[row.key] = listener
        if !order.contains(row.key) { order.append(row.key) }
        engine.start(.offline)
        networkChanged(row.key, network.state)
    }

    /// Applies a network change, checking off the main thread whether the server's name resolves.
    private func networkChanged(_ key: String, _ s: NetworkState) {
        guard let engine = engines[key] else { return }
        guard s.hasNetwork, s.hasVpn, !network.fake, let host = URLComponents(string: engine.url)?.host else {
            engine.onNetworkChanged(s)
            return
        }
        Task {
            let ok = await NetworkMonitor.resolves(host)
            var next = s
            next.serverResolves = ok
            engine.onNetworkChanged(next)
        }
    }

    private func setForeground(_ yes: Bool) {
        for e in engines.values { e.onForeground(yes) }
    }

    fileprivate func onWelcome(_ key: String, _ welcome: WelcomeMessage) {
        if var row = prefs.servers.first(where: { $0.key == key }), row.name != welcome.serverName {
            row.name = welcome.serverName
            prefs.putServer(row)
        }
        prefs.set("deviceId:\(key)", welcome.deviceId)
        // A new connection starts with no presence on the server.
        presenceSent[key] = nil
        reportPresence()
        // Agents and settings are cached so a session can be configured while offline.
        engines[key]?.request(Operations.agentsList, .emptyObject) { [weak self] r in
            if r.ok, let out = r.output { self?.setPref("agents:\(key)", Self.text(out)) }
        }
        reportDevice(key)
    }

    fileprivate func onTopic(_ key: String, _ topic: String) {
        if topic == "settings" { refreshSettings(key) }
        topicTick += 1
    }

    fileprivate func onTerminal(_ key: String, _ message: ServerMessage) {
        for w in terminalWatchers.values { w(key, message) }
    }

    /// Terminal output and exits from every server, until `unwatchTerminal`.
    func watchTerminal(_ watcher: @escaping (_ serverKey: String, ServerMessage) -> Void) -> UUID {
        let id = UUID()
        terminalWatchers[id] = watcher
        return id
    }

    func unwatchTerminal(_ id: UUID) { terminalWatchers[id] = nil }

    /// Terminal traffic, which goes straight to the server and never through the outbox.
    func sendRaw(_ message: ClientMessage, server: String) { _ = engines[server]?.sendRaw(message) }

    fileprivate func schedulePublish() {
        guard !publishScheduled else { return }
        publishScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.publishScheduled = false
            self.publishNow()
        }
    }

    private func publishNow() {
        let servers: [ServerState] = order.compactMap { key in
            guard let e = engines[key], let row = prefs.servers.first(where: { $0.key == key }) else { return nil }
            let items = outbox.all(key)
            let sessions = cache.sessions(key)
            let known = Set(sessions.map(\.id))
            let drafts = items.filter { $0.op == Operations.sessionsCreate && $0.status != .sent }
                .compactMap(draftSession)
                .filter { !known.contains($0.id) }
            let projects = cache.projects(key)
            // Sending removes the draft just after queueing the create, so the two can briefly overlap.
            let queued = known.union(drafts.map(\.id))
            let unsent = sessionDrafts(key).filter { !queued.contains($0.id) }
            let unsentSessions = unsent.map { d in
                Session(
                    id: d.id,
                    projectId: projects.first { $0.id == d.projectId && $0.kind == .project }?.id,
                    title: Self.sessionTitle(d.text, files: d.attachments.map(\.name)),
                    status: .idle,
                    config: AgentConfig(agent: ""),
                    createdAt: d.updatedAt, lastActivityAt: d.updatedAt, lastSequence: 0
                )
            }
            var events: [String: [StoredEvent]] = [:]
            for id in (open[key] ?? [:]).keys { events[id] = cache.events(key, id) }
            for (id, target) in catchingUp[key] ?? [:] where cache.cursor(key, id) >= target || open[key]?[id] == nil {
                catchingUp[key]?[id] = nil
            }
            // Offline there is nothing to wait for, so show what is cached.
            let loading = e.isConnected ? Set((catchingUp[key] ?? [:]).keys) : []
            return ServerState(
                key: key, name: row.name, url: row.url,
                connection: e.connection, connected: e.isConnected,
                deviceId: e.welcome?.deviceId ?? prefs["deviceId:\(key)"],
                projects: projects,
                sessions: unsentSessions + drafts + sessions,
                draftIds: Set(drafts.map(\.id)),
                sessionDrafts: Dictionary(unsent.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last }),
                outbox: items,
                confirmation: e.pendingConfirmation,
                events: events,
                loading: loading,
                serverNewer: e.serverNewer
            )
        }
        state = AppState(loaded: true, servers: servers, currentKey: prefs["currentServer"], prefs: prefs.values)
        collectAttachments(servers)
        reportPresence()
    }

    /// The session on screen in front of you, by server.
    private var looking: (server: String, session: String)? {
        if NSApp?.isActive == true, case .session(let id)? = route, let key = state.current?.key { (key, id) } else { nil }
    }

    /// Whether you are using this Mac's app: it is the active app and you touched the keyboard or mouse lately.
    private var inUse: Bool {
        guard NSApp?.isActive == true else { return false }
        let idle = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!)
        return idle < Self.idleSeconds
    }

    private static let idleSeconds: Double = 5 * 60

    /// Tells each server whether you are using this app and which session is on screen, so it sends
    /// notifications only here. Repeated every minute while in use, which also notices going idle.
    private func reportPresence(again: Bool = false) {
        let active = inUse
        let looking = looking
        for (key, e) in engines {
            let message = PresenceMessage(active: active, sessionId: active && looking?.server == key ? looking?.session : nil)
            if !again && presenceSent[key] == message { continue }
            if e.sendRaw(.presence(message)) { presenceSent[key] = message }
        }
        if !active {
            presenceHeartbeat?.cancel()
            presenceHeartbeat = nil
        } else if presenceHeartbeat == nil {
            presenceHeartbeat = clock.schedule(60_000) { [weak self] in
                self?.presenceHeartbeat = nil
                self?.reportPresence(again: true)
            }
        }
    }

    fileprivate func onNotify(_ key: String, _ message: NotifyMessage) {
        if let looking, looking.server == key, looking.session == message.sessionId { return }
        notifier.post(title: message.title, body: message.body, server: key, session: message.sessionId)
    }

    /// Deletes attachment copies once no draft or unsent message refers to them.
    private func collectAttachments(_ servers: [ServerState]) {
        var referenced = Set<String>()
        for s in servers {
            for o in s.outbox where o.status != .sent {
                for a in o.input["attachments"]?.arrayValue ?? [] { if let id = a["id"]?.stringValue { referenced.insert(id) } }
            }
            for d in s.sessionDrafts.values { referenced.formUnion(d.attachments.map(\.id)) }
        }
        for (k, v) in prefs.values where k.hasPrefix("messageDraftFiles:") {
            referenced.formUnion((Self.decode([DraftAttachment].self, v) ?? []).map(\.id))
        }
        guard referenced != referencedFiles else { return }
        referencedFiles = referenced
        let files = attachments
        Task.detached { files.collect(referenced) }
    }

    private func draftSession(_ item: OutboxItem) -> Session? {
        guard let id = item.input["sessionId"]?.stringValue else { return nil }
        let files = (item.input["attachments"]?.arrayValue ?? []).compactMap { $0["name"]?.stringValue }
        let prompt = item.input["prompt"]?.stringValue ?? ""
        let scheduled = item.input["schedule"].flatMap { try? ProtocolJSON.decode(ScheduleInput.self, from: $0) }
        return Session(
            id: id, projectId: item.input["projectId"]?.stringValue,
            title: Self.sessionTitle(prompt, files: files),
            status: scheduled != nil ? .scheduled : .idle, config: AgentConfig(agent: ""),
            createdAt: item.createdAt, lastActivityAt: item.createdAt, lastSequence: 0,
            schedule: scheduled.map { Schedule(runAt: $0.runAt ?? item.createdAt, afterSettled: $0.afterSettled, prompt: prompt, recurrence: $0.recurrence, repeat: $0.repeat ?? .newSession) }
        )
    }

    /// As the server makes it: the first line of the prompt, else the attached files' names.
    static func sessionTitle(_ prompt: String, files: [String] = []) -> String {
        let line = prompt.trimmingCharacters(in: .whitespacesAndNewlines).split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
        if !line.isEmpty { return String(line.prefix(60)) }
        let names = String(files.joined(separator: ", ").prefix(60))
        return names.isEmpty ? "New session" : names
    }

    private func sessionDrafts(_ key: String) -> [SessionDraft] {
        let prefix = "sessionDraft:\(key):"
        return prefs.values.filter { $0.key.hasPrefix(prefix) }.compactMap { Self.decode(SessionDraft.self, $0.value) }
    }

    private func engine(_ key: String?) -> SyncEngine? {
        engines[key ?? state.current?.key ?? ""] ?? order.first.flatMap { engines[$0] }
    }

    // MARK: Actions for the UI

    /// Adds the server from a pairing link, keyed by its server id. Pairing again updates it.
    func pair(_ link: PairingLink) {
        let url = Self.serverURL(link.url)
        let existing = prefs.servers.first { $0.key == link.serverId }
        let row = ServerRow(key: link.serverId, url: url, name: link.name)
        prefs.putServer(row)
        if existing == nil || existing?.url != url {
            engines.removeValue(forKey: row.key)?.stop()
            addEngine(row)
        }
        prefs.set("currentServer", row.key)
        if !TestMode.enabled { notifier.requestPermission() }
        publishNow()
    }

    /// Pairs with a server's web app URL (`https://host[:port]`). The URL has no server id, so this
    /// connects once to take the id and name from the server's welcome. `done` gets the link, or
    /// nil and the reason it couldn't connect.
    func pair(webAppURL url: String, done: @escaping (PairingLink?, String?) -> Void) {
        let probe = WelcomeProbe { [weak self] welcome, reason in
            guard let welcome else { return done(nil, reason ?? "Can't reach the server") }
            let link = PairingLink(url: url, name: welcome.serverName, serverId: welcome.serverId)
            self?.pair(link)
            done(link, nil)
        }
        probe.socket = transport.connect(url: Self.serverURL(url), listener: probe)
    }

    func setCurrentServer(_ key: String) {
        setPref("currentServer", key)
        route = nil
    }

    func setPref(_ key: String, _ value: String?) {
        if prefs.set(key, value) { publishNow() }
    }

    func saveSessionDraft(_ serverKey: String, _ draft: SessionDraft) {
        let key = "sessionDraft:\(serverKey):\(draft.id)"
        if draft.isEmpty {
            setPref(key, nil)
            return
        }
        // Opening a draft without changing it keeps its place in the list.
        if var old = prefs[key].flatMap({ Self.decode(SessionDraft.self, $0) }) {
            old.updatedAt = draft.updatedAt
            if old == draft { return }
        }
        setPref(key, Self.encode(draft))
    }

    func discardSessionDraft(_ serverKey: String, _ id: String) { setPref("sessionDraft:\(serverKey):\(id)", nil) }

    func messageDraft(_ serverKey: String, _ sessionId: String) -> (text: String, files: [DraftAttachment]) {
        (prefs["messageDraft:\(serverKey):\(sessionId)"] ?? "",
         prefs["messageDraftFiles:\(serverKey):\(sessionId)"].flatMap { Self.decode([DraftAttachment].self, $0) } ?? [])
    }

    func saveMessageDraft(_ serverKey: String, _ sessionId: String, _ text: String, _ files: [DraftAttachment]) {
        let a = prefs.set("messageDraft:\(serverKey):\(sessionId)", text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : text)
        let b = prefs.set("messageDraftFiles:\(serverKey):\(sessionId)", files.isEmpty ? nil : Self.encode(files))
        if a || b { publishNow() }
    }

    /// Copies files into the app's storage and adds them to `files`, within the per-message limits.
    func attach(_ urls: [URL], to files: inout [DraftAttachment]) {
        for url in urls {
            guard files.count < maxAttachments else {
                tell("Attach at most \(maxAttachments) files to one message")
                return
            }
            do {
                files.append(try attachments.importFile(url, budget: maxAttachmentBytes - files.reduce(0) { $0 + $1.size }))
            } catch {
                tell(error.localizedDescription)
            }
        }
    }

    /// For pasted images, which have no file of their own.
    func attach(_ data: Data, name: String, mimeType: String, to files: inout [DraftAttachment]) {
        guard files.count < maxAttachments else {
            tell("Attach at most \(maxAttachments) files to one message")
            return
        }
        do {
            files.append(try attachments.importData(data, name: name, mimeType: mimeType, budget: maxAttachmentBytes - files.reduce(0) { $0 + $1.size }))
        } catch {
            tell(error.localizedDescription)
        }
    }

    /// Runs an operation through the outbox. Reversible ones show Undo, with `done` as the message.
    @discardableResult
    func run(_ op: String, _ input: JSONValue, done: String? = nil, server: String? = nil) -> String {
        let id = UUID().uuidString.lowercased()
        guard let e = engine(server) else { return id }
        toast = nil
        e.perform(op, input, commandId: id)
        if Operations.all[op]?.kind == .reversible {
            toast = Toast(text: done ?? "Done", undo: (e.serverKey, id))
        }
        return id
    }

    func tell(_ text: String) { toast = Toast(text: text) }

    func undo(_ toast: Toast) {
        self.toast = nil
        guard let u = toast.undo else { return }
        engines[u.serverKey]?.undo(u.commandId)
    }

    /// Runs `settle` at once, or asks first when the session's agent is still working.
    func askSettle(_ session: Session, settle: @escaping () -> Void) {
        if let text = settleWarning(session.status) {
            pendingSettle = PendingSettle(text: text, settle: settle)
        } else {
            settle()
        }
    }

    func undoQueued(_ commandId: String, server: String) { engines[server]?.undo(commandId) }
    func confirm(_ yes: Bool, server: String) { engines[server]?.confirm(yes) }
    func retry(_ commandId: String, server: String) { engines[server]?.retry(commandId) }
    func dismiss(_ commandId: String, server: String) { engines[server]?.dismiss(commandId) }

    /// A read. Fails at once when offline.
    func request(_ op: String, _ input: JSONValue = .emptyObject, server: String? = nil, _ callback: @escaping (ResultMessage) -> Void) {
        guard let e = engine(server) else {
            callback(ResultMessage(commandId: "", op: op, ok: false, error: ErrorInfo(code: "offline", message: "Not connected")))
            return
        }
        e.request(op, input, callback)
    }

    func refreshSettings(_ key: String) {
        engines[key]?.request(Operations.settingsList, .emptyObject) { [weak self] r in
            guard let self, r.ok, let out = r.output else { return }
            self.setPref("settings:\(key)", Self.text(out))
            self.applyDeviceSettings(key)
        }
    }

    /// The session is on screen: follow its events. Counted, so two views can hold it.
    func openSession(_ sessionId: String, server: String) {
        guard let e = engines[server] else { return }
        open[server, default: [:]][sessionId, default: 0] += 1
        if let target = cache.sessions(server).first(where: { $0.id == sessionId })?.lastSequence,
           cache.cursor(server, sessionId) < target {
            catchingUp[server, default: [:]][sessionId] = target
            // If the session list overstated the sequence, don't hide the chat for good.
            _ = clock.schedule(10_000) { [weak self] in
                guard let self, self.catchingUp[server]?[sessionId] != nil else { return }
                self.catchingUp[server]?[sessionId] = nil
                self.publishNow()
            }
        }
        e.subscribe(sessionId)
        publishNow()
    }

    func closeSession(_ sessionId: String, server: String) {
        guard let e = engines[server], let n = open[server]?[sessionId] else { return }
        if n <= 1 {
            open[server]?[sessionId] = nil
            e.unsubscribe(sessionId)
        } else {
            open[server]?[sessionId] = n - 1
        }
    }

    func agents(_ key: String) -> [AgentInfo] {
        state.prefs["agents:\(key)"].flatMap { Self.decode(AgentsListOutput.self, $0) }?.agents ?? []
    }

    func settings(_ key: String) -> [SettingEntry] {
        state.prefs["settings:\(key)"].flatMap { Self.decode(SettingsListOutput.self, $0) }?.settings ?? []
    }

    /// The server's defaults for new sessions, from the cached settings.
    func defaultConfig(_ key: String) -> AgentConfig {
        let s = settings(key)
        func v(_ k: String) -> String? {
            guard let value = s.first(where: { $0.key == k && $0.scope == "server" })?.value.stringValue, !value.isEmpty else { return nil }
            return value
        }
        return AgentConfig(agent: v("defaults.agent") ?? "", model: v("defaults.model"), effort: v("defaults.effort"))
    }

    // MARK: Links

    func handle(_ url: URL) {
        let text = url.absoluteString
        // Only brings the main window forward (from the Dock menu).
        if url.host == "open" { return }
        if TestMode.enabled, url.host == "test" {
            testHook(url.pathComponents.dropFirst().map { $0 })
            return
        }
        if let link = SessionLink.parse(text) {
            openSessionLink(link)
            return
        }
        switch PairingLink.parse(text) {
        case .ok(let link): pendingPair = link
        case .bad(let reason): tell(reason)
        }
    }

    private func openSessionLink(_ link: SessionLink) {
        // With one server paired, any link opens on it: a server added by address may have a different key.
        let key = state.servers.count == 1 ? state.servers[0].key : state.servers.first { $0.key == link.serverId }?.key
        guard let key else {
            tell("That session is on a server this Mac isn't paired with.")
            return
        }
        setPref("currentServer", key)
        route = .session(link.sessionId)
    }

    /// What UI tests change from outside: `confidence://test/network/offline`, `…/network/online`,
    /// `…/network/noVpn`, `…/server/unreachable`, `…/server/reachable`, `…/server/protocol/<n>`.
    private func testHook(_ parts: [String]) {
        switch parts {
        case ["network", "offline"]: network.set(.offline)
        case ["network", "online"]: network.set(.online)
        case ["network", "noVpn"]: network.set(.noVpn)
        case ["server", "unreachable"]:
            fakeServer?.reachable = false
            fakeServer?.cutAll()
        case ["server", "reachable"]: fakeServer?.reachable = true
        case let p where p.count == 3 && p[0] == "server" && p[1] == "protocol":
            fakeServer?.`protocol` = Int(p[2]) ?? protocolVersion
            fakeServer?.cutAll()
        default: break
        }
    }

    // MARK: Helpers

    /// `https://box.tail1234.ts.net` → `wss://box.tail1234.ts.net/ws`.
    static func serverURL(_ address: String) -> String {
        var a = address.trimmingCharacters(in: .whitespacesAndNewlines)
        while a.hasSuffix("/") { a.removeLast() }
        if a.hasPrefix("wss://") || a.hasPrefix("ws://") { return a.dropFirst(a.hasPrefix("wss://") ? 6 : 5).contains("/") ? a : a + "/ws" }
        if a.hasPrefix("https://") { return "wss://" + a.dropFirst(8) + "/ws" }
        if a.hasPrefix("http://") { return "ws://" + a.dropFirst(7) + "/ws" }
        return "wss://\(a)/ws"
    }

    static func decode<T: Decodable>(_ type: T.Type, _ text: String) -> T? {
        try? ProtocolJSON.decoder().decode(type, from: Data(text.utf8))
    }

    static func encode<T: Encodable>(_ value: T) -> String {
        (try? ProtocolJSON.encoder().encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }

    static func text(_ value: JSONValue) -> String { encode(value) }

    static func json<T: Encodable>(_ value: T) -> JSONValue { (try? ProtocolJSON.toJSONValue(value)) ?? .emptyObject }

    static func status(_ c: ConnectionState) -> String {
        switch c.status {
        case .noNetwork: "No network"
        case .tailscaleDown: "Tailscale is off"
        case .connecting: "Connecting"
        case .connected: "Connected"
        case .serverUnreachable: "Can't reach the server"
        }
    }
}

/// Connects once to read a server's welcome, then closes. Transport callbacks arrive on the main thread.
nonisolated private final class WelcomeProbe: TransportListener, @unchecked Sendable {
    private var done: (@MainActor (WelcomeMessage?, String?) -> Void)?
    /// Holds the socket, and through it this probe, until the welcome or the close.
    var socket: Socket?

    init(done: @escaping @MainActor (WelcomeMessage?, String?) -> Void) {
        self.done = done
    }

    func onOpen(_ socket: Socket) {
        socket.send((try? ProtocolJSON.encodeClientMessage(.hello(HelloMessage(protocol: protocolVersion)))) ?? "")
    }

    func onMessage(_ socket: Socket, _ text: String) {
        guard case .welcome(let welcome) = try? ProtocolJSON.decodeServerMessage(text) else { return }
        socket.close()
        finish(welcome, nil)
    }

    func onClosed(_ socket: Socket, _ reason: String?) { finish(nil, reason) }

    private func finish(_ welcome: WelcomeMessage?, _ reason: String?) {
        guard let done else { return }
        self.done = nil
        socket = nil
        MainActor.assumeIsolated { done(welcome, reason) }
    }
}

/// Engine callbacks arrive on the main thread, where the model lives.
nonisolated private final class EngineListener: SyncListener, @unchecked Sendable {
    private weak var model: AppModel?
    private let key: String

    init(_ model: AppModel, key: String) {
        self.model = model
        self.key = key
    }

    func onChanged() { MainActor.assumeIsolated { model?.schedulePublish() } }
    func onWelcome(_ welcome: WelcomeMessage) { MainActor.assumeIsolated { model?.onWelcome(key, welcome) } }
    func onTopicChanged(_ topic: String) { MainActor.assumeIsolated { model?.onTopic(key, topic) } }
    func onTerminal(_ message: ServerMessage) { MainActor.assumeIsolated { model?.onTerminal(key, message) } }
    func onNotify(_ message: NotifyMessage) { MainActor.assumeIsolated { model?.onNotify(key, message) } }
}
