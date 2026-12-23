import Foundation

/// A dictionary that keeps insertion order, like Kotlin's `linkedMapOf`. Replacing a value keeps its place.
public struct OrderedMap<Value> {
    public private(set) var keys: [String] = []
    private var storage: [String: Value] = [:]

    public init() {}

    public subscript(key: String) -> Value? {
        get { storage[key] }
        set {
            if let newValue {
                if storage[key] == nil { keys.append(key) }
                storage[key] = newValue
            } else if storage.removeValue(forKey: key) != nil {
                keys.removeAll { $0 == key }
            }
        }
    }

    public var values: [Value] { keys.map { storage[$0]! } }
    public func contains(_ key: String) -> Bool { storage[key] != nil }
}

/// An in-memory server for client tests. It speaks the real protocol, keeps receipts so a
/// command id runs once, keeps undo entries, and models projects, sessions and settings.
/// Scenario files and UI tests drive it; scenarios/README.md describes its behaviour so every
/// client's test runner matches it.
public final class FakeServer: Transport {
    public static let day = 24 * 60 * 60 * 1000

    private let clock: Clock
    private let latencyMs: Int

    /// The API version sent in `welcome`.
    public var `protocol`: Int = protocolVersion
    /// When false, connections fail as if the server were down.
    public var reachable = true
    /// When false, results are held back until set to true again.
    public var respond = true {
        didSet {
            guard respond else { return }
            let held = heldResults
            heldResults.removeAll()
            for (c, m) in held { deliver(c, m) }
        }
    }
    /// Drop this many results (the command still runs).
    public var dropResults = 0
    /// Drop this many incoming commands before they reach the server.
    public var dropIncoming = 0

    public private(set) var received: [CommandMessage] = []
    /// Operations that actually ran (after de-duplicating by command id).
    public private(set) var ran: [CommandMessage] = []
    public private(set) var connections: [Conn] = []
    public var projects = OrderedMap<Project>()
    /// Icon bytes, base64 encoded, by project id. A project's `icon` field says it has one.
    public var iconData: [String: String] = [:]
    public var sessions = OrderedMap<Session>()
    public var settings: [String: JSONValue] = ["server:server.name": "fake"]
    public var events: [String: [StoredEvent]] = [:]
    private var receipts: [String: ResultMessage] = [:]
    private var undo = OrderedMap<(entry: UndoEntry, op: String, input: JSONValue)>()
    private var heldResults: [(Conn, ServerMessage)] = []
    private var counter = 0

    public init(clock: Clock, latencyMs: Int = 0) {
        self.clock = clock
        self.latencyMs = latencyMs
        projects["home"] = Project(id: "home", name: "No project", path: "/home/me/.confidence/home", kind: .home, createdAt: 0)
    }

    public final class Conn: Socket {
        fileprivate weak var server: FakeServer?
        public let listener: TransportListener
        public fileprivate(set) var open = true
        public var silent = false
        public fileprivate(set) var subscriptions = Set<String>()

        fileprivate init(server: FakeServer, listener: TransportListener) {
            self.server = server
            self.listener = listener
        }

        @discardableResult
        public func send(_ text: String) -> Bool {
            guard open, let server else { return false }
            if silent { return true }
            guard let msg = try? ProtocolJSON.decoder().decode(ClientMessage.self, from: Data(text.utf8)) else { return true }
            if case .command = msg, server.dropIncoming > 0 {
                server.dropIncoming -= 1
                return true
            }
            _ = server.clock.schedule(server.latencyMs) { [weak self] in
                guard let self, self.open else { return }
                self.server?.handle(self, msg)
            }
            return true
        }

        public func close() { end("closed by client") }

        /// The network drops this connection.
        public func cut() { end("connection lost") }

        private func end(_ reason: String) {
            guard open else { return }
            open = false
            server?.connections.removeAll { $0 === self }
            _ = server?.clock.schedule(0) { [self] in listener.onClosed(self, reason) }
        }
    }

    public func connect(url: String, listener: TransportListener) -> Socket {
        let c = Conn(server: self, listener: listener)
        if !reachable {
            c.open = false
            _ = clock.schedule(latencyMs) { listener.onClosed(c, "unreachable") }
            return c
        }
        connections.append(c)
        _ = clock.schedule(latencyMs) { [weak self] in
            guard let self, c.open else { return }
            listener.onOpen(c)
            self.send(c, .welcome(WelcomeMessage(protocol: self.protocol, serverId: "fake", serverName: "fake", deviceId: "device-1", user: "me@example.com")))
        }
        return c
    }

    /// Existing connections stop answering anything (a half-open socket after sleep); new ones work.
    public func silenceExisting() { for c in connections { c.silent = true } }

    public func cutAll() { for c in connections { c.cut() } }

    private func send(_ c: Conn, _ m: ServerMessage) {
        guard c.open, !c.silent, let data = try? ProtocolJSON.encoder().encode(m) else { return }
        c.listener.onMessage(c, String(decoding: data, as: UTF8.self))
    }

    private func deliver(_ c: Conn, _ m: ServerMessage) {
        _ = clock.schedule(latencyMs) { [weak self] in self?.send(c, m) }
    }

    fileprivate func handle(_ c: Conn, _ m: ClientMessage) {
        switch m {
        case .ping(let p):
            send(c, .pong(PongMessage(nonce: p.nonce)))
        case .subscribe(let s):
            c.subscriptions.insert(s.sessionId)
            for e in events[s.sessionId] ?? [] where e.sequence > s.afterSequence {
                send(c, .sessionEvent(SessionEventMessage(event: e)))
            }
        case .command(let cmd):
            command(c, cmd)
        default:
            break
        }
    }

    private func command(_ c: Conn, _ m: CommandMessage) {
        received.append(m)
        let result: ResultMessage
        if var stored = receipts[m.commandId] {
            stored.duplicate = true
            result = stored
        } else {
            result = execute(m)
            if Operations.all[m.op]?.kind != .read { receipts[m.commandId] = result }
        }
        if dropResults > 0 {
            dropResults -= 1
            return
        }
        if respond { send(c, .result(result)) } else { heldResults.append((c, .result(result))) }
    }

    private struct OpFail: Error {
        let code: String
        let message: String
    }

    private func execute(_ m: CommandMessage) -> ResultMessage {
        ran.append(m)
        do {
            let (output, undoInfo) = try apply(m.op, m.input)
            var entry: UndoEntry?
            if let undoOp = Operations.all[m.op]?.undo, let undoInfo {
                counter += 1
                let e = UndoEntry(undoId: "u-\(counter)", op: m.op, description: undoInfo.description, createdAt: clock.now(), undone: false, actor: .user)
                undo[e.undoId] = (e, undoOp, undoInfo.input)
                entry = e
            }
            return ResultMessage(commandId: m.commandId, op: m.op, ok: true, output: output, undo: entry)
        } catch let e as OpFail {
            return ResultMessage(commandId: m.commandId, op: m.op, ok: false, error: ErrorInfo(code: e.code, message: e.message))
        } catch {
            return ResultMessage(commandId: m.commandId, op: m.op, ok: false, error: ErrorInfo(code: "internal", message: "\(error)"))
        }
    }

    private func project(_ id: String?) throws -> Project {
        guard let id, let p = projects[id] else { throw OpFail(code: "not_found", message: "No project \(id ?? "")") }
        return p
    }

    private func session(_ id: String?) throws -> Session {
        guard let id, let s = sessions[id] else { throw OpFail(code: "not_found", message: "No session \(id ?? "")") }
        return s
    }

    private func json<T: Encodable>(_ value: T) -> JSONValue {
        // Generated types always encode.
        // swiftlint:disable:next force_try
        try! ProtocolJSON.toJSONValue(value)
    }

    public func emit(_ sessionId: String, _ body: EventBody) {
        var list = events[sessionId] ?? []
        let e = StoredEvent(sessionId: sessionId, sequence: list.count + 1, at: clock.now(), body: body)
        list.append(e)
        events[sessionId] = list
        if var s = sessions[sessionId] {
            s.lastSequence = e.sequence
            s.lastActivityAt = clock.now()
            sessions[sessionId] = s
        }
        for c in connections where c.subscriptions.contains(sessionId) { send(c, .sessionEvent(SessionEventMessage(event: e))) }
    }

    private func setStatus(_ id: String, _ status: SessionStatus) throws {
        var s = try session(id)
        s.status = status
        sessions[id] = s
    }

    /// A turn: echo the text, or ask for approval when the text starts with "approve:".
    private func turn(_ sessionId: String, _ messageId: String, _ text: String, _ input: JSONValue) throws {
        let files = input["attachments"]?.arrayValue?.map { a -> Attachment in
            let id = a["id"]?.stringValue ?? ""
            let name = a["name"]?.stringValue ?? ""
            let size = Data(base64Encoded: a["data"]?.stringValue ?? "")?.count ?? 0
            return Attachment(id: id, name: name, mimeType: a["mimeType"]?.stringValue ?? "", size: size, path: "/attachments/\(sessionId)/\(id)/\(name)")
        }
        emit(sessionId, .userMessage(UserMessageEvent(messageId: messageId, text: text, delivery: "started", attachments: files)))
        emit(sessionId, .turnStarted(TurnStartedEvent(turnId: "turn-\(messageId)")))
        if text.hasPrefix("approve:") {
            try setStatus(sessionId, .waiting)
            let title = String(text.dropFirst("approve:".count)).trimmingCharacters(in: .whitespacesAndNewlines)
            emit(sessionId, .approvalRequested(ApprovalRequestedEvent(
                requestId: "a-\(messageId)", kind: .command, title: title,
                options: [ApprovalOption(id: "allow", label: "Allow", kind: .allow), ApprovalOption(id: "deny", label: "Deny", kind: .deny)]
            )))
            return
        }
        emit(sessionId, .message(MessageEvent(itemId: "m-\(messageId)", text: "You said: \(text)")))
        emit(sessionId, .turnEnded(TurnEndedEvent(turnId: "turn-\(messageId)", outcome: .completed)))
        try setStatus(sessionId, .idle)
    }

    /// An empty string in a patch clears the field; a missing one keeps it.
    private func toSchedule(_ i: ScheduleInput, _ prompt: String, _ rep: ScheduleRepeat) -> Schedule {
        Schedule(runAt: i.runAt ?? clock.now(), afterSettled: i.afterSettled, prompt: prompt, recurrence: i.recurrence, repeat: i.repeat ?? rep)
    }

    /// As on the server: another session in the same project, outside the trash, once only.
    private func checkAfterSettled(_ i: ScheduleInput?, _ sessionId: String, _ projectId: String?) throws {
        guard let id = i?.afterSettled else { return }
        if i?.runAt != nil || i?.recurrence != nil {
            throw OpFail(code: "invalid_input", message: "A schedule that waits for a session to be settled runs once")
        }
        guard id != sessionId, let target = sessions[id], target.projectId == projectId, target.trashedAt == nil else {
            throw OpFail(code: "invalid_input", message: "Pick another session in the same project")
        }
    }

    /// Sends a waiting schedule's prompt now, as the server does when the session it waits for is settled.
    private func runWaiting(_ id: String) throws {
        guard var s = sessions[id], let schedule = s.schedule, s.trashedAt == nil else { return }
        s.schedule = nil
        s.status = .running
        sessions[id] = s
        try turn(id, "\(id)-scheduled", schedule.prompt, .object([:]))
    }

    private func targetSettled(_ i: ScheduleInput?) -> Bool {
        guard let id = i?.afterSettled, let target = sessions[id] else { return false }
        return target.status == .settled && target.trashedAt == nil
    }

    private func mergeConfig(_ base: AgentConfig, _ patch: AgentConfigPatch) -> AgentConfig {
        var c = base
        c.agent = patch.agent ?? base.agent
        if let m = patch.model { c.model = m.isEmpty ? nil : m }
        if let e = patch.effort { c.effort = e.isEmpty ? nil : e }
        return c
    }

    private func configPatch(_ c: AgentConfig) -> AgentConfigPatch {
        AgentConfigPatch(agent: c.agent, model: c.model ?? "", effort: c.effort ?? "")
    }

    private func decode<T: Decodable>(_ type: T.Type, _ value: JSONValue?) throws -> T {
        guard let value else { throw OpFail(code: "invalid_input", message: "Missing input") }
        return try ProtocolJSON.decode(type, from: value)
    }

    /// Runs an operation on the model. Returns the output and, for reversible ones, the undo input and description.
    private func apply(_ op: String, _ i: JSONValue) throws -> (JSONValue, (input: JSONValue, description: String)?) {
        let now = clock.now()
        func str(_ k: String) -> String? { i[k]?.stringValue }
        func projectOut(_ p: Project) -> JSONValue { ["project": json(p)] }
        func sessionOut(_ s: Session) -> JSONValue { ["session": json(s)] }
        switch op {
        case "server.info":
            return (["serverId": "fake", "serverName": "fake", "version": "0", "user": "me@example.com", "home": "/home/me"], nil)
        case "projects.list":
            return (["projects": .array(projects.values.map(json))], nil)
        case "projects.create", "projects.clone", "projects.add":
            let path: String
            if let p = str("path") {
                path = p
            } else {
                let fromURL = (str("url") ?? "").split(separator: "/", omittingEmptySubsequences: false).last.map(String.init) ?? ""
                let name = str("name") ?? (fromURL.hasSuffix(".git") ? String(fromURL.dropLast(4)) : fromURL)
                path = "\(str("parentPath") ?? "null")/\(name)"
            }
            if projects.values.contains(where: { $0.path == path }) { throw OpFail(code: "duplicate", message: "\(path) is already a project") }
            counter += 1
            let lastPart = path.split(separator: "/", omittingEmptySubsequences: false).last.map(String.init) ?? path
            let p = Project(id: "p-\(counter)", name: str("name") ?? lastPart, path: path, kind: .project, createdAt: now, lastUsedAt: now)
            projects[p.id] = p
            return (projectOut(p), nil)
        case "projects.rename":
            var p = try project(str("projectId"))
            if p.kind == .home { throw OpFail(code: "invalid_input", message: "No project cannot be renamed") }
            let before = p.name
            p.name = str("name") ?? ""
            projects[p.id] = p
            return (projectOut(p), (["projectId": .string(p.id), "name": .string(before)], "Renamed \(before)"))
        case "projects.remove":
            var p = try project(str("projectId"))
            if p.kind == .home { throw OpFail(code: "invalid_input", message: "No project cannot be removed") }
            p.trashedAt = now
            p.purgeAt = now + 30 * Self.day
            projects[p.id] = p
            return (projectOut(p), (["projectId": .string(p.id)], "Removed \(p.name)"))
        case "projects.restore":
            var p = try project(str("projectId"))
            p.trashedAt = nil
            p.purgeAt = nil
            projects[p.id] = p
            return (projectOut(p), (["projectId": .string(p.id)], "Restored \(p.name)"))
        case "projects.icon":
            let p = try project(str("projectId"))
            guard let icon = p.icon else { throw OpFail(code: "not_found", message: "\(p.name) has no icon") }
            return (["hash": .string(icon.hash), "mimeType": .string(icon.mimeType), "data": .string(iconData[p.id] ?? "")], nil)
        case "sessions.list":
            let view = str("view")
            let list = sessions.values.filter { view == "trash" ? $0.trashedAt != nil : $0.trashedAt == nil && (view != "active" || $0.status != .settled) }
            return (["sessions": .array(list.map(json))], nil)
        case "sessions.get":
            let s = try session(str("sessionId"))
            return (["session": json(s), "link": .string(SessionLink(serverId: "fake", sessionId: s.id).description)], nil)
        case "sessions.create":
            guard let id = str("sessionId") else { throw OpFail(code: "invalid_input", message: "No sessionId") }
            if sessions.contains(id) { throw OpFail(code: "duplicate", message: "Session \(id) exists") }
            let patch = try i["config"].map { try decode(AgentConfigPatch.self, $0) } ?? AgentConfigPatch()
            let prompt = str("prompt") ?? ""
            let firstLine = prompt.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).first.map(String.init) ?? ""
            let scheduled = try i["schedule"].map { try decode(ScheduleInput.self, $0) }
            try checkAfterSettled(scheduled, id, str("projectId"))
            sessions[id] = Session(
                id: id, projectId: str("projectId"), title: String(firstLine.prefix(60)), status: scheduled != nil ? .scheduled : .running,
                config: mergeConfig(AgentConfig(agent: "claude"), patch), createdAt: now, lastActivityAt: now, lastSequence: 0,
                schedule: scheduled.map { toSchedule($0, prompt, .newSession) }
            )
            if scheduled == nil {
                try turn(id, str("messageId") ?? id, prompt, i)
            } else if targetSettled(scheduled) {
                try runWaiting(id)
            }
            return (sessionOut(try session(id)), nil)
        case "sessions.schedule":
            var s = try session(str("sessionId"))
            let before = s.schedule
            let input = try i["schedule"].map { try decode(ScheduleInput.self, $0) }
            let pending = s.status == .scheduled
            if input == nil && pending { throw OpFail(code: "invalid_input", message: "This session hasn't started yet") }
            let prompt = str("prompt") ?? before?.prompt
            if input != nil && prompt == nil { throw OpFail(code: "invalid_input", message: "Type a message to schedule") }
            let rep: ScheduleRepeat = input?.repeat ?? before?.repeat ?? (pending ? .newSession : .sameSession)
            try checkAfterSettled(input, s.id, s.projectId)
            s.schedule = input.map { toSchedule($0, prompt!, rep) }
            sessions[s.id] = s
            if targetSettled(input) { try runWaiting(s.id) }
            var undoInput: [String: JSONValue] = ["sessionId": .string(s.id)]
            if let b = before {
                let when = b.afterSettled != nil
                    ? ScheduleInput(afterSettled: b.afterSettled, recurrence: b.recurrence, repeat: b.repeat)
                    : ScheduleInput(runAt: b.runAt, recurrence: b.recurrence, repeat: b.repeat)
                undoInput["schedule"] = json(when)
                undoInput["prompt"] = .string(b.prompt)
            }
            return (sessionOut(try session(s.id)), (.object(undoInput), "Changed the schedule of \(s.title)"))
        case "sessions.send":
            let s = try session(str("sessionId"))
            try setStatus(s.id, .running)
            try turn(s.id, str("messageId") ?? "", str("text") ?? "", i)
            return (["delivery": "started"], nil)
        case "sessions.stop":
            return (["forced": false], nil)
        case "sessions.configure":
            var s = try session(str("sessionId"))
            let before = s.nextConfig ?? s.config
            let next = mergeConfig(before, try decode(AgentConfigPatch.self, i["config"]))
            s.nextConfig = next == s.config ? nil : next
            sessions[s.id] = s
            return (sessionOut(s), (["sessionId": .string(s.id), "config": json(configPatch(before))], "Changed settings"))
        case "sessions.rename":
            var s = try session(str("sessionId"))
            let before = s.title
            s.title = str("title") ?? ""
            sessions[s.id] = s
            return (sessionOut(s), (["sessionId": .string(s.id), "title": .string(before)], "Renamed \(before)"))
        case "sessions.settle":
            var s = try session(str("sessionId"))
            if s.status == .settled { return (sessionOut(s), nil) }
            s.status = .settled
            sessions[s.id] = s
            emit(s.id, .settled(SettledEvent()))
            for w in sessions.values where w.schedule?.afterSettled == s.id { try runWaiting(w.id) }
            return (sessionOut(try session(s.id)), (["sessionId": .string(s.id)], "Settled \(s.title)"))
        case "sessions.reopen":
            var s = try session(str("sessionId"))
            if s.status != .settled { return (sessionOut(s), nil) }
            s.status = .idle
            sessions[s.id] = s
            emit(s.id, .reopened(ReopenedEvent()))
            return (sessionOut(try session(s.id)), (["sessionId": .string(s.id)], "Reopened \(s.title)"))
        case "sessions.delete":
            var s = try session(str("sessionId"))
            s.trashedAt = now
            s.purgeAt = now + 30 * Self.day
            s.status = .settled
            sessions[s.id] = s
            return (sessionOut(s), (["sessionId": .string(s.id)], "Moved \(s.title) to the trash"))
        case "sessions.restore":
            var s = try session(str("sessionId"))
            s.trashedAt = nil
            s.purgeAt = nil
            sessions[s.id] = s
            return (sessionOut(s), (["sessionId": .string(s.id)], "Restored \(s.title)"))
        case "sessions.purge":
            let s = try session(str("sessionId"))
            if s.trashedAt == nil { throw OpFail(code: "invalid_input", message: "Not in the trash") }
            sessions[s.id] = nil
            events[s.id] = nil
            return (["sessionId": .string(s.id)], nil)
        case "sessions.fork":
            let s = try session(str("sessionId"))
            guard let id = str("newSessionId") else { throw OpFail(code: "invalid_input", message: "No newSessionId") }
            var f = s
            f.id = id
            f.title = "\(s.title) (fork)"
            f.status = .idle
            f.createdAt = now
            f.lastActivityAt = now
            f.lastSequence = 0
            f.forkedFrom = ForkInfo(sessionId: s.id, sequence: i["atSequence"]?.intValue ?? 0, method: .native)
            sessions[id] = f
            if let text = str("text"), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                try setStatus(id, .running)
                try turn(id, str("messageId") ?? id, text, i)
            }
            return (sessionOut(try session(id)), nil)
        case "approvals.answer":
            let sid = str("sessionId") ?? ""
            let requestId = str("requestId") ?? ""
            let option = str("optionId") ?? ""
            emit(sid, .approvalResolved(ApprovalResolvedEvent(requestId: requestId, optionId: option, by: .user)))
            emit(sid, .message(MessageEvent(itemId: "m-\(requestId)", text: option == "deny" ? "Denied" : "Approved")))
            emit(sid, .turnEnded(TurnEndedEvent(turnId: "turn-\(requestId)", outcome: .completed)))
            try setStatus(sid, .idle)
            return (["resolved": true], nil)
        case "settings.set":
            let scope = str("scope") ?? ""
            let key = str("key") ?? ""
            let value = i["value"] ?? .null
            let before = settings["\(scope):\(key)"] ?? ""
            settings["\(scope):\(key)"] = value
            let setting: JSONValue = ["key": .string(key), "scope": .string(scope), "type": "string", "description": "", "changeableBy": "userOrAgent", "value": value]
            return (["setting": setting], (["key": .string(key), "scope": .string(scope), "value": before], "Changed \(key)"))
        case "undo.run":
            let id = str("undoId") ?? ""
            guard let u = undo[id] else { throw OpFail(code: "not_found", message: "No undo entry \(id)") }
            if u.entry.undone { throw OpFail(code: "already_undone", message: "Already undone") }
            _ = try apply(u.op, u.input)
            var done = u.entry
            done.undone = true
            undo[id] = (done, u.op, u.input)
            return (["entry": json(done)], nil)
        case "undo.list":
            return (["entries": .array(undo.values.reversed().map { json($0.entry) })], nil)
        case "commands.receipts":
            let ids = i["commandIds"]?.arrayValue?.compactMap(\.stringValue) ?? []
            let received = ids.compactMap { receipts[$0] }.map { json(Receipt(commandId: $0.commandId, op: $0.op, ok: $0.ok, error: $0.error)) }
            return (["received": .array(received), "missing": .array(ids.filter { receipts[$0] == nil }.map { .string($0) })], nil)
        case "agents.list":
            let agents: JSONValue = ["agents": [
                ["id": "claude", "name": "Claude", "available": true, "models": [["id": "fable", "name": "Fable 5.2", "tier": "mostCapable"], ["id": "opus", "name": "Opus 5.6", "tier": "mostCapable", "tags": ["Security"]], ["id": "opus-5-5", "name": "Opus 5.5", "tier": "mostCapable"], ["id": "sonnet", "name": "Sonnet 5.6", "tier": "balanced"], ["id": "haiku", "name": "Haiku 5.5", "tier": "fast"]], "efforts": ["low", "medium", "high"], "canSteer": true, "canFork": true],
                ["id": "codex", "name": "Codex", "available": true, "models": [["id": "gpt-5", "name": "GPT-5"]], "efforts": ["low", "medium", "high"], "canSteer": true, "canFork": true],
            ]]
            return (agents, nil)
        case "settings.list":
            let list: JSONValue = [
                ["key": "defaults.agent", "scope": "server", "type": "enum", "allowed": ["claude", "codex"], "description": "Agent used for new sessions.", "changeableBy": "userOrAgent", "value": settings["server:defaults.agent"] ?? "claude"],
                ["key": "push.enabled", "scope": "server", "type": "boolean", "description": "Notify you when a session needs you, finishes or fails.", "changeableBy": "userOrAgent", "value": settings["server:push.enabled"] ?? true],
                ["key": "push.onlyNeedsYou", "scope": "server", "type": "boolean", "description": "Only notify when a session needs you: an approval, a question or a failed turn.", "changeableBy": "userOrAgent", "value": settings["server:push.onlyNeedsYou"] ?? false],
                ["key": "notifications.enabled", "scope": "device:device-1", "type": "boolean", "description": "Notifications are allowed on this device.", "changeableBy": "user", "value": true, "actual": false, "systemScreen": "appNotificationSettings"],
            ]
            return (["settings": list], nil)
        case "fs.list":
            let path = str("path") ?? "/home/me"
            var out: [String: JSONValue] = ["path": .string(path), "home": "/home/me"]
            if path != "/" {
                let parent = path.range(of: "/", options: .backwards).map { String(path[..<$0.lowerBound]) } ?? path
                out["parent"] = .string(parent.isEmpty ? "/" : parent)
            }
            out["entries"] = .array(["code", "notes"].map { n in ["name": .string(n), "path": .string("\(path)/\(n)"), "isDir": true] })
            return (.object(out), nil)
        case "devices.report":
            return (["settings": []], nil)
        case "push.register":
            return (["registered": true], nil)
        default:
            throw OpFail(code: "unknown_operation", message: "The fake server does not implement \(op)")
        }
    }

    /// The setting's value, or JSON null when it has none.
    public func setting(_ scope: String, _ key: String) -> JSONValue { settings["\(scope):\(key)"] ?? .null }
}
