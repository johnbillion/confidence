import Foundation

public enum ConnectionStatus: String, Hashable, Sendable, CaseIterable {
    case noNetwork, tailscaleDown, connecting, connected, serverUnreachable
}

public struct ConnectionState: Hashable, Sendable {
    public var status: ConnectionStatus
    public var nextRetryAt: Int?
    public var lastError: String?

    public init(status: ConnectionStatus, nextRetryAt: Int? = nil, lastError: String? = nil) {
        self.status = status
        self.nextRetryAt = nextRetryAt
        self.lastError = lastError
    }
}

public struct SyncConfig: Hashable, Sendable {
    public var backoffBaseMs = 1_000
    public var backoffMaxForegroundMs = 30_000
    public var backoffMaxBackgroundMs = 300_000
    /// While Tailscale is down, only this slow probe runs (plus network and VPN changes).
    public var tailscaleProbeMs = 60_000
    public var heartbeatMs = 20_000
    public var heartbeatTimeoutMs = 10_000
    /// On foreground, how long the old socket gets to answer before the new one wins.
    public var foregroundProbeMs = 1_500

    public init() {}
}

/// A command that waits for the user to confirm (permanent operations).
public struct PendingConfirmation: Hashable, Sendable {
    public var op: String
    public var input: JSONValue
    public var text: String
}

public struct UndoOffer: Hashable, Sendable {
    public var commandId: String
    public var entry: UndoEntry
}

public enum UndoResult: String, Hashable, Sendable {
    case cancelled, requested, sent, notUndoable
}

public protocol SyncListener: AnyObject {
    func onChanged()
    func onUndoOffer(_ offer: UndoOffer)
    func onTerminal(_ message: ServerMessage)
    /// The server chose this client to show a notification.
    func onNotify(_ message: NotifyMessage)
    func onWelcome(_ welcome: WelcomeMessage)
    /// The server said a list changed (`settings`, `undo`, `terminals`, ...).
    func onTopicChanged(_ topic: String)
}

public extension SyncListener {
    func onChanged() {}
    func onUndoOffer(_ offer: UndoOffer) {}
    func onTerminal(_ message: ServerMessage) {}
    func onNotify(_ message: NotifyMessage) {}
    func onWelcome(_ welcome: WelcomeMessage) {}
    func onTopicChanged(_ topic: String) {}
}

/// The client's sync core for one server: the outbox, the connection state machine and catch-up.
/// Not thread-safe: call it, and deliver transport callbacks, on one thread.
public final class SyncEngine {
    public static let globalLane = "global"

    public let serverKey: String
    public let url: String
    public let outbox: OutboxStore
    public let cache: CacheStore
    private let transport: Transport
    private let clock: Clock
    private let random: RandomSource
    private let config: SyncConfig
    private let idFactory: () -> String
    private let attachments: AttachmentSource

    public private(set) var connection = ConnectionState(status: .noNetwork)
    public private(set) var network = NetworkState.offline
    public private(set) var foreground = true
    public private(set) var welcome: WelcomeMessage?
    /// The server's major API version is newer than this client's, so some things may not work.
    public var serverNewer: Bool { (welcome?.protocol ?? 0) > protocolVersion }
    public private(set) var pendingConfirmation: PendingConfirmation?
    /// Number of connection attempts, for tests and diagnostics.
    public private(set) var connectAttempts = 0
    /// The backoff delay chosen after the last failed attempt.
    public private(set) var lastRetryDelay: Int?

    private var socket: Socket?
    private var welcomed = false
    private var racing: Socket?
    private var probeNonce: String?
    private var probeTimer: Cancellable?
    private var attempt = 0
    private var retryTimer: Cancellable?
    private var heartbeatTimer: Cancellable?
    private var heartbeatDeadline: Cancellable?
    private var ready = false
    private var started = false
    private var inFlight: [String: String] = [:]
    private var requests: [String: (ResultMessage) -> Void] = [:]
    private var subscriptions: [String] = []
    private var listeners: [SyncListener] = []
    private lazy var transportListener = EngineTransportListener(self)

    public init(
        serverKey: String,
        url: String,
        transport: Transport,
        clock: Clock,
        outbox: OutboxStore,
        cache: CacheStore,
        random: RandomSource = SystemRandom(),
        config: SyncConfig = SyncConfig(),
        idFactory: @escaping () -> String = { UUID().uuidString.lowercased() },
        attachments: AttachmentSource = NoAttachments()
    ) {
        self.serverKey = serverKey
        self.url = url
        self.transport = transport
        self.clock = clock
        self.outbox = outbox
        self.cache = cache
        self.random = random
        self.config = config
        self.idFactory = idFactory
        self.attachments = attachments
    }

    public func addListener(_ l: SyncListener) { listeners.append(l) }

    public func removeListener(_ l: SyncListener) { listeners.removeAll { $0 === l } }

    private func changed() { for l in listeners { l.onChanged() } }

    private func setStatus(_ status: ConnectionStatus, nextRetryAt: Int? = nil) {
        setStatus(status, nextRetryAt: nextRetryAt, error: connection.lastError)
    }

    private func setStatus(_ status: ConnectionStatus, nextRetryAt: Int? = nil, error: String?) {
        let next = ConnectionState(status: status, nextRetryAt: nextRetryAt, lastError: error)
        if next != connection {
            connection = next
            changed()
        }
    }

    // MARK: Lifecycle

    public func start(_ initialNetwork: NetworkState) {
        started = true
        network = initialNetwork
        evaluate()
    }

    public func stop() {
        started = false
        retryTimer?.cancel()
        closeSocket()
        racing?.close()
        racing = nil
    }

    public func onNetworkChanged(_ state: NetworkState) {
        if state == network { return }
        network = state
        resetBackoff()
        if !state.hasNetwork || state.tailscaleDown { closeSocket() }
        evaluate()
    }

    public func onForeground(_ isForeground: Bool) {
        if isForeground == foreground { return }
        foreground = isForeground
        if !isForeground { return }
        resetBackoff()
        if let s = socket, welcomed {
            // The old socket may be dead after a sleep: ping it, and race a fresh connection.
            let nonce = "probe-\(idFactory())"
            probeNonce = nonce
            s.send(encode(.ping(PingMessage(nonce: nonce))))
            racing = openSocket()
            probeTimer = clock.schedule(config.foregroundProbeMs) { [weak self] in self?.probeTimedOut() }
        } else {
            evaluate()
        }
    }

    private func resetBackoff() {
        attempt = 0
        retryTimer?.cancel()
        retryTimer = nil
    }

    private func evaluate() {
        guard started else { return }
        if !network.hasNetwork {
            retryTimer?.cancel()
            setStatus(.noNetwork, error: nil)
        } else if socket != nil {
            return
        } else if network.tailscaleDown {
            setStatus(.tailscaleDown, nextRetryAt: clock.now() + config.tailscaleProbeMs)
            retryTimer?.cancel()
            retryTimer = clock.schedule(config.tailscaleProbeMs) { [weak self] in self?.connectNow() }
        } else {
            connectNow()
        }
    }

    private func openSocket() -> Socket {
        connectAttempts += 1
        return transport.connect(url: url, listener: transportListener)
    }

    private func connectNow() {
        retryTimer?.cancel()
        retryTimer = nil
        if !started || !network.hasNetwork || socket != nil { return }
        if !network.tailscaleDown { setStatus(.connecting) }
        socket = openSocket()
    }

    private func closeSocket() {
        guard let s = socket else { return }
        socket = nil
        onDisconnected()
        s.close()
    }

    private func onDisconnected() {
        welcomed = false
        ready = false
        heartbeatTimer?.cancel()
        heartbeatDeadline?.cancel()
        probeTimer?.cancel()
        inFlight.removeAll()
        let failed = requests
        requests.removeAll()
        for (id, cb) in failed { cb(offlineResult(id)) }
    }

    private func scheduleRetry(_ reason: String?) {
        guard started else { return }
        if !network.hasNetwork {
            setStatus(.noNetwork, error: nil)
        } else if network.tailscaleDown {
            setStatus(.tailscaleDown, nextRetryAt: clock.now() + config.tailscaleProbeMs, error: reason)
            retryTimer = clock.schedule(config.tailscaleProbeMs) { [weak self] in self?.connectNow() }
        } else {
            attempt += 1
            let delay = backoffDelay(attempt)
            lastRetryDelay = delay
            setStatus(.serverUnreachable, nextRetryAt: clock.now() + delay, error: reason)
            retryTimer = clock.schedule(delay) { [weak self] in self?.connectNow() }
        }
    }

    /// Exponential backoff with jitter: half to all of min(base * 2^(n-1), cap).
    public func backoffDelay(_ n: Int) -> Int {
        let cap = foreground ? config.backoffMaxForegroundMs : config.backoffMaxBackgroundMs
        let exp = min(cap, config.backoffBaseMs << min(n - 1, 20))
        return exp / 2 + Int(random.nextDouble() * Double(exp / 2))
    }

    private func probeTimedOut() {
        probeTimer = nil
        probeNonce = nil
        // The old socket did not answer: let the racing one take over.
        if let old = socket, racing != nil {
            socket = nil
            onDisconnected()
            old.close()
            socket = racing
            racing = nil
            setStatus(.connecting)
        }
    }

    // MARK: Transport callbacks

    fileprivate func transportOpened(_ s: Socket) {
        if s === socket || s === racing {
            s.send(encode(.hello(HelloMessage(protocol: protocolVersion))))
        }
    }

    fileprivate func transportMessage(_ s: Socket, _ text: String) {
        if s === racing {
            handleRacing(s, text)
            return
        }
        guard s === socket else { return }
        heartbeatDeadline?.cancel()
        heartbeatDeadline = nil
        guard let message = try? ProtocolJSON.decodeServerMessage(text) else { return }
        handle(message)
    }

    fileprivate func transportClosed(_ s: Socket, _ reason: String?) {
        if s === racing {
            racing = nil
            return
        }
        guard s === socket else { return }
        socket = nil
        onDisconnected()
        if racing != nil {
            socket = racing
            racing = nil
            setStatus(.connecting)
        } else {
            scheduleRetry(reason)
        }
    }

    private func handleRacing(_ s: Socket, _ text: String) {
        guard let message = try? ProtocolJSON.decodeServerMessage(text), case .welcome = message else { return }
        // The new socket answered first: switch to it.
        let old = socket
        socket = s
        racing = nil
        probeTimer?.cancel()
        probeNonce = nil
        if let old {
            onDisconnected()
            old.close()
        }
        handle(message)
    }

    private func handle(_ m: ServerMessage) {
        switch m {
        case .welcome(let w):
            onWelcome(w)
        case .pong(let p):
            if p.nonce == probeNonce {
                // The old socket is alive: drop the racing one.
                probeNonce = nil
                probeTimer?.cancel()
                racing?.close()
                racing = nil
            }
        case .result(let r):
            onResult(r)
        case .sessionEvent(let e):
            onEvent(e)
        case .snapshot(let s):
            cache.putSession(serverKey, s.session)
            cache.replaceEvents(serverKey, s.session.id, s.events, upToSequence: s.upToSequence)
            changed()
        case .changed(let c):
            refresh()
            for l in listeners { l.onTopicChanged(c.topic) }
        case .terminalOutput, .terminalExit:
            for l in listeners { l.onTerminal(m) }
        case .notify(let n):
            for l in listeners { l.onNotify(n) }
        case .error:
            break
        }
    }

    private func onWelcome(_ m: WelcomeMessage) {
        welcomed = true
        welcome = m
        attempt = 0
        setStatus(.connected, error: nil)
        for l in listeners { l.onWelcome(m) }
        startHeartbeat()
        for id in subscriptions { sendSubscribe(id) }
        checkReceipts()
        refresh()
    }

    private func startHeartbeat() {
        heartbeatTimer?.cancel()
        heartbeatTimer = clock.schedule(config.heartbeatMs) { [weak self] in
            guard let self, let s = self.socket else { return }
            s.send(self.encode(.ping(PingMessage(nonce: "hb-\(self.clock.now())"))))
            self.heartbeatDeadline = self.clock.schedule(self.config.heartbeatTimeoutMs) { [weak self] in
                // No answer: the connection is dead even if the socket has not noticed.
                guard let self, let dead = self.socket else { return }
                self.socket = nil
                self.onDisconnected()
                dead.close()
                self.scheduleRetry("No heartbeat")
            }
            self.startHeartbeat()
        }
    }

    // MARK: Outbox

    private func laneFor(_ input: JSONValue) -> String { input["sessionId"]?.stringValue ?? Self.globalLane }

    /// Runs an operation, asking first for permanent ones. Returns the command id, or nil if it waits for confirmation.
    @discardableResult
    public func perform(_ op: String, _ input: JSONValue, commandId: String? = nil) -> String? {
        guard let spec = Operations.all[op] else { preconditionFailure("Unknown operation \(op)") }
        if spec.kind == .permanent {
            pendingConfirmation = PendingConfirmation(op: op, input: input, text: spec.confirm ?? "Are you sure?")
            changed()
            return nil
        }
        return submit(op, input, commandId: commandId)
    }

    /// The answer to a permanent operation's prompt. Cancelling changes nothing.
    @discardableResult
    public func confirm(_ yes: Bool) -> String? {
        guard let p = pendingConfirmation else { return nil }
        pendingConfirmation = nil
        changed()
        return yes ? submit(p.op, p.input) : nil
    }

    /// Writes the command to the outbox, then sends it when it can.
    @discardableResult
    public func submit(_ op: String, _ input: JSONValue, commandId: String? = nil) -> String {
        let id = commandId ?? idFactory()
        outbox.put(OutboxItem(commandId: id, serverKey: serverKey, lane: laneFor(input), op: op, input: input, status: .queued, createdAt: clock.now(), order: outbox.nextOrder()))
        changed()
        pump()
        return id
    }

    /// Undo: cancels a command still in the outbox, or runs its undo operation once it has run.
    /// Only reversible operations can be undone. What a create operation makes is removed with its
    /// own delete or archive operation instead.
    @discardableResult
    public func undo(_ commandId: String) -> UndoResult {
        guard var item = outbox.get(commandId), Operations.all[item.op]?.kind == .reversible else { return .notUndoable }
        switch item.status {
        case .queued:
            outbox.remove(commandId)
            changed()
            return .cancelled
        case .sending:
            item.undoRequested = true
            outbox.put(item)
            return .requested
        case .sent:
            guard let u = item.undo else { return .notUndoable }
            submit(Operations.undoRun, ["undoId": .string(u.undoId)])
            return .sent
        case .failed:
            return .notUndoable
        }
    }

    /// Retries a failed command under a new command id (the old id's failure is kept by the server). Returns the new id.
    @discardableResult
    public func retry(_ commandId: String) -> String? {
        guard var item = outbox.get(commandId), item.status == .failed else { return nil }
        outbox.remove(commandId)
        let id = idFactory()
        item.commandId = id
        item.status = .queued
        item.error = nil
        item.order = outbox.nextOrder()
        outbox.put(item)
        changed()
        pump()
        return id
    }

    public func dismiss(_ commandId: String) {
        outbox.remove(commandId)
        changed()
    }

    /// After reconnecting, ask which in-flight commands arrived. Those that did are done; the
    /// rest go back in the queue and are resent in order.
    private func checkReceipts() {
        let unsure = outbox.all(serverKey).filter { $0.status == .sending }
        if unsure.isEmpty {
            ready = true
            pump()
            return
        }
        let input: JSONValue = ["commandIds": .array(unsure.map { .string($0.commandId) })]
        sendRequest(Operations.commandsReceipts, input) { [weak self] r in
            guard let self, r.ok, let output = r.output,
                  let out = try? ProtocolJSON.decode(CommandsReceiptsOutput.self, from: output) else { return }
            for rec in out.received {
                guard var item = self.outbox.get(rec.commandId) else { continue }
                item.status = rec.ok ? .sent : .failed
                item.error = rec.ok ? nil : (rec.error ?? ErrorInfo(code: "failed", message: "The server could not run this"))
                self.outbox.put(item)
            }
            for id in out.missing {
                guard var item = self.outbox.get(id) else { continue }
                item.status = .queued
                self.outbox.put(item)
            }
            self.ready = true
            self.changed()
            self.pump()
        }
    }

    private func pump() {
        guard let s = socket, ready else { return }
        let items = outbox.all(serverKey)
        var lanes: [String] = []
        for item in items where !lanes.contains(item.lane) { lanes.append(item.lane) }
        for lane in lanes {
            if inFlight[lane] != nil { continue }
            guard var next = items.first(where: { $0.lane == lane && ($0.status == .queued || $0.status == .sending) }),
                  next.status == .queued else { continue }
            guard let input = withAttachmentData(next.input) else {
                next.status = .failed
                next.error = ErrorInfo(code: "attachment_missing", message: "An attached file is no longer on this device")
                outbox.put(next)
                continue
            }
            inFlight[lane] = next.commandId
            next.status = .sending
            outbox.put(next)
            s.send(encode(.command(CommandMessage(commandId: next.commandId, op: next.op, input: input))))
        }
        changed()
    }

    /// Adds each attachment's bytes to the input. Nil when a file can't be read.
    private func withAttachmentData(_ input: JSONValue) -> JSONValue? {
        guard case .object(var obj) = input, case .array(let list)? = obj["attachments"] else { return input }
        var filled: [JSONValue] = []
        for a in list {
            guard case .object(var o) = a else { return nil }
            if o["data"] == nil {
                guard let id = o["id"]?.stringValue, let bytes = attachments.read(id) else { return nil }
                o["data"] = .string(bytes.base64EncodedString())
            }
            filled.append(.object(o))
        }
        obj["attachments"] = .array(filled)
        return .object(obj)
    }

    private func onResult(_ r: ResultMessage) {
        if let cb = requests.removeValue(forKey: r.commandId) {
            cb(r)
            return
        }
        guard var item = outbox.get(r.commandId) else { return }
        inFlight[item.lane] = nil
        item.status = r.ok ? .sent : .failed
        item.output = r.output
        item.error = r.error
        item.undo = r.undo
        outbox.put(item)
        // Show the new state at once instead of waiting for the next list refresh.
        if let s = r.output?["session"], let session = try? ProtocolJSON.decode(Session.self, from: s) {
            cache.putSession(serverKey, session)
        }
        if r.ok, let u = r.undo {
            if item.undoRequested {
                submit(Operations.undoRun, ["undoId": .string(u.undoId)])
            } else {
                for l in listeners { l.onUndoOffer(UndoOffer(commandId: item.commandId, entry: u)) }
            }
        }
        changed()
        pump()
    }

    // MARK: Reads and subscriptions

    /// A read that is not kept in the outbox. Fails at once when offline.
    public func request(_ op: String, _ input: JSONValue, _ callback: @escaping (ResultMessage) -> Void) {
        guard socket != nil, welcomed else {
            callback(offlineResult(""))
            return
        }
        sendRequest(op, input, callback)
    }

    private func sendRequest(_ op: String, _ input: JSONValue, _ callback: @escaping (ResultMessage) -> Void) {
        let id = "r-\(idFactory())"
        requests[id] = callback
        socket?.send(encode(.command(CommandMessage(commandId: id, op: op, input: input))))
    }

    private func offlineResult(_ id: String) -> ResultMessage {
        ResultMessage(commandId: id, op: "", ok: false, error: ErrorInfo(code: "offline", message: "Not connected"))
    }

    /// Refreshes the cached project and session lists.
    public func refresh() {
        guard welcomed else { return }
        sendRequest(Operations.projectsList, ["includeTrashed": true]) { [weak self] r in
            guard let self, r.ok, let output = r.output,
                  let out = try? ProtocolJSON.decode(ProjectsListOutput.self, from: output) else { return }
            self.cache.putProjects(self.serverKey, out.projects)
            self.changed()
        }
        var lists: [String: [Session]] = [:]
        let views = ["all", "trash"]
        for view in views {
            sendRequest(Operations.sessionsList, ["view": .string(view)]) { [weak self] r in
                guard let self, r.ok, let output = r.output,
                      let out = try? ProtocolJSON.decode(SessionsListOutput.self, from: output) else { return }
                lists[view] = out.sessions
                if lists.count == views.count {
                    self.cache.putSessions(self.serverKey, views.flatMap { lists[$0] ?? [] })
                    self.changed()
                }
            }
        }
    }

    /// Follow a session's events from this device's cursor.
    public func subscribe(_ sessionId: String) {
        guard !subscriptions.contains(sessionId) else { return }
        subscriptions.append(sessionId)
        if welcomed { sendSubscribe(sessionId) }
    }

    public func unsubscribe(_ sessionId: String) { subscriptions.removeAll { $0 == sessionId } }

    private func sendSubscribe(_ sessionId: String) {
        socket?.send(encode(.subscribe(SubscribeMessage(sessionId: sessionId, afterSequence: cache.cursor(serverKey, sessionId)))))
    }

    private func onEvent(_ m: SessionEventMessage) {
        let e = m.event
        let cursor = cache.cursor(serverKey, e.sessionId)
        if e.sequence <= cursor { return }
        if e.sequence == cursor + 1 {
            cache.appendEvent(serverKey, e)
            changed()
        } else {
            // A gap: ask again from the cursor.
            sendSubscribe(e.sessionId)
        }
    }

    /// Sends a raw message (terminal input).
    @discardableResult
    public func sendRaw(_ message: ClientMessage) -> Bool {
        guard let s = socket, welcomed else { return false }
        return s.send(encode(message))
    }

    public var isConnected: Bool { welcomed && socket != nil }

    private func encode(_ m: ClientMessage) -> String {
        // Generated types always encode; a failure here is a bug in the generator.
        // swiftlint:disable:next force_try
        try! ProtocolJSON.encodeClientMessage(m)
    }
}

/// Keeps the engine's transport callbacks off its public API.
private final class EngineTransportListener: TransportListener {
    private weak var engine: SyncEngine?

    init(_ engine: SyncEngine) { self.engine = engine }

    func onOpen(_ socket: Socket) { engine?.transportOpened(socket) }
    func onMessage(_ socket: Socket, _ text: String) { engine?.transportMessage(socket, text) }
    func onClosed(_ socket: Socket, _ reason: String?) { engine?.transportClosed(socket, reason) }
}
