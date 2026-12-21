import Foundation

public enum OutboxStatus: String, Codable, Hashable, Sendable {
    case queued, sending, sent, failed
}

/// One action the user took, written locally before it is sent. Keyed by server.
public struct OutboxItem: Codable, Hashable, Sendable {
    public var commandId: String
    public var serverKey: String
    /// Commands in the same lane are sent one at a time, in order. The lane is the session id, or "global".
    public var lane: String
    public var op: String
    public var input: JSONValue
    public var status: OutboxStatus
    public var createdAt: Int
    public var order: Int
    public var error: ErrorInfo?
    public var output: JSONValue?
    public var undo: UndoEntry?
    /// Undo was tapped while the command was in flight; undo it as soon as its result arrives.
    public var undoRequested: Bool

    public init(commandId: String, serverKey: String, lane: String, op: String, input: JSONValue, status: OutboxStatus, createdAt: Int, order: Int, error: ErrorInfo? = nil, output: JSONValue? = nil, undo: UndoEntry? = nil, undoRequested: Bool = false) {
        self.commandId = commandId
        self.serverKey = serverKey
        self.lane = lane
        self.op = op
        self.input = input
        self.status = status
        self.createdAt = createdAt
        self.order = order
        self.error = error
        self.output = output
        self.undo = undo
        self.undoRequested = undoRequested
    }
}

/// Files attached to messages, kept on the device until they are sent. Outbox items hold only each
/// file's id, name and type; the bytes are read and added when the command goes out, so large
/// files never sit in the outbox database.
public protocol AttachmentSource: AnyObject {
    func read(_ id: String) -> Data?
}

public final class NoAttachments: AttachmentSource {
    public init() {}
    public func read(_ id: String) -> Data? { nil }
}

public final class InMemoryAttachments: AttachmentSource {
    public var files: [String: Data] = [:]
    public init() {}
    public func read(_ id: String) -> Data? { files[id] }
}

public protocol OutboxStore: AnyObject {
    func all(_ serverKey: String) -> [OutboxItem]
    func get(_ commandId: String) -> OutboxItem?
    func put(_ item: OutboxItem)
    func remove(_ commandId: String)
    func nextOrder() -> Int
}

/// Local copy of server state so the app reads offline. Everything is keyed by server.
public protocol CacheStore: AnyObject {
    func projects(_ serverKey: String) -> [Project]
    func putProjects(_ serverKey: String, _ projects: [Project])
    func sessions(_ serverKey: String) -> [Session]
    /// Replaces the whole list, so sessions gone from the server (purged) are dropped.
    func putSessions(_ serverKey: String, _ sessions: [Session])
    func putSession(_ serverKey: String, _ session: Session)
    func events(_ serverKey: String, _ sessionId: String) -> [StoredEvent]
    func appendEvent(_ serverKey: String, _ event: StoredEvent)
    func replaceEvents(_ serverKey: String, _ sessionId: String, _ events: [StoredEvent], upToSequence: Int)
    /// The last sequence number this device has for the session.
    func cursor(_ serverKey: String, _ sessionId: String) -> Int
}

public final class InMemoryOutbox: OutboxStore {
    private var items: [String: OutboxItem] = [:]
    private var order = 0

    public init() {}

    public func all(_ serverKey: String) -> [OutboxItem] {
        items.values.filter { $0.serverKey == serverKey }.sorted { $0.order < $1.order }
    }
    public func get(_ commandId: String) -> OutboxItem? { items[commandId] }
    public func put(_ item: OutboxItem) { items[item.commandId] = item }
    public func remove(_ commandId: String) { items[commandId] = nil }
    public func nextOrder() -> Int {
        order += 1
        return order
    }
}

public final class InMemoryCache: CacheStore {
    private struct Key: Hashable {
        let server: String
        let session: String
    }

    private var projectLists: [String: [Project]] = [:]
    private var sessionMaps: [String: [String: Session]] = [:]
    private var eventLists: [Key: [StoredEvent]] = [:]
    private var cursors: [Key: Int] = [:]

    public init() {}

    public func projects(_ serverKey: String) -> [Project] { projectLists[serverKey] ?? [] }
    public func putProjects(_ serverKey: String, _ projects: [Project]) { projectLists[serverKey] = projects }
    public func sessions(_ serverKey: String) -> [Session] {
        (sessionMaps[serverKey].map { Array($0.values) } ?? []).sorted { $0.lastActivityAt > $1.lastActivityAt }
    }
    public func putSessions(_ serverKey: String, _ sessions: [Session]) {
        sessionMaps[serverKey] = Dictionary(sessions.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
    }
    public func putSession(_ serverKey: String, _ session: Session) { sessionMaps[serverKey, default: [:]][session.id] = session }
    public func events(_ serverKey: String, _ sessionId: String) -> [StoredEvent] { eventLists[Key(server: serverKey, session: sessionId)] ?? [] }
    public func appendEvent(_ serverKey: String, _ event: StoredEvent) {
        let k = Key(server: serverKey, session: event.sessionId)
        eventLists[k, default: []].append(event)
        cursors[k] = event.sequence
    }
    public func replaceEvents(_ serverKey: String, _ sessionId: String, _ events: [StoredEvent], upToSequence: Int) {
        let k = Key(server: serverKey, session: sessionId)
        eventLists[k] = events
        cursors[k] = upToSequence
    }
    public func cursor(_ serverKey: String, _ sessionId: String) -> Int { cursors[Key(server: serverKey, session: sessionId)] ?? 0 }
}
