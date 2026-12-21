import ConfidenceCore
import Foundation

/// Where the app keeps its data: the sandbox container's Application Support folder.
nonisolated enum Storage {
    static let root: URL = {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        // CONFIDENCE_PROFILE gives a test instance its own data, next to the real app's.
        let env = ProcessInfo.processInfo.environment
        let profile = env["CONFIDENCE_PROFILE"].map { "Confidence-\($0)" } ?? "Confidence"
        let dir = base.appendingPathComponent(profile, isDirectory: true)
        // UI tests start from nothing. Only ever a test profile, never the real data.
        if env["CONFIDENCE_PROFILE"] != nil, env["CONFIDENCE_RESET"] == "1" { try? FileManager.default.removeItem(at: dir) }
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    static func read<T: Decodable>(_ type: T.Type, _ url: URL) -> T? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    static func write<T: Encodable>(_ value: T, _ url: URL) {
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        guard let data = try? JSONEncoder().encode(value) else { return }
        try? data.write(to: url, options: .atomic)
    }
}

/// The outbox, written to disk on every change: an action is saved before it is sent.
nonisolated final class FileOutbox: OutboxStore {
    private let url = Storage.root.appendingPathComponent("outbox.json")
    private var items: [String: OutboxItem]

    init() {
        let saved = Storage.read([OutboxItem].self, url) ?? []
        items = Dictionary(saved.map { ($0.commandId, $0) }, uniquingKeysWith: { _, last in last })
    }

    func all(_ serverKey: String) -> [OutboxItem] {
        items.values.filter { $0.serverKey == serverKey }.sorted { $0.order < $1.order }
    }

    func get(_ commandId: String) -> OutboxItem? { items[commandId] }

    func put(_ item: OutboxItem) {
        items[item.commandId] = item
        save()
    }

    func remove(_ commandId: String) {
        guard items.removeValue(forKey: commandId) != nil else { return }
        save()
    }

    func nextOrder() -> Int { (items.values.map(\.order).max() ?? 0) + 1 }

    private func save() { Storage.write(items.values.sorted { $0.order < $1.order }, url) }
}

/// The local copy of server state, so the app reads offline. Saved a moment after it changes, and when the app quits.
nonisolated final class FileCache: CacheStore {
    private struct Lists: Codable {
        var projects: [Project] = []
        var sessions: [Session] = []
    }

    private struct Events: Codable {
        var events: [StoredEvent] = []
        var cursor = 0
    }

    private struct Key: Hashable {
        let server: String
        let session: String
    }

    private var lists: [String: Lists] = [:]
    private var events: [Key: Events] = [:]
    private var dirtyLists = Set<String>()
    private var dirtyEvents = Set<Key>()
    private var saveScheduled = false

    private func dir(_ server: String) -> URL {
        Storage.root.appendingPathComponent("cache", isDirectory: true).appendingPathComponent(safe(server), isDirectory: true)
    }

    private func safe(_ s: String) -> String {
        s.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_"))) ?? s
    }

    private func loadLists(_ server: String) -> Lists {
        if let l = lists[server] { return l }
        let l = Storage.read(Lists.self, dir(server).appendingPathComponent("lists.json")) ?? Lists()
        lists[server] = l
        return l
    }

    private func loadEvents(_ k: Key) -> Events {
        if let e = events[k] { return e }
        let e = Storage.read(Events.self, dir(k.server).appendingPathComponent("events").appendingPathComponent(safe(k.session) + ".json")) ?? Events()
        events[k] = e
        return e
    }

    func projects(_ serverKey: String) -> [Project] { loadLists(serverKey).projects }

    func putProjects(_ serverKey: String, _ projects: [Project]) {
        var l = loadLists(serverKey)
        l.projects = projects
        lists[serverKey] = l
        markLists(serverKey)
    }

    func sessions(_ serverKey: String) -> [Session] { loadLists(serverKey).sessions.sorted { $0.lastActivityAt > $1.lastActivityAt } }

    func putSessions(_ serverKey: String, _ sessions: [Session]) {
        var l = loadLists(serverKey)
        var seen = Set<String>()
        l.sessions = sessions.filter { seen.insert($0.id).inserted }
        lists[serverKey] = l
        markLists(serverKey)
    }

    func putSession(_ serverKey: String, _ session: Session) {
        var l = loadLists(serverKey)
        if let i = l.sessions.firstIndex(where: { $0.id == session.id }) { l.sessions[i] = session } else { l.sessions.append(session) }
        lists[serverKey] = l
        markLists(serverKey)
    }

    func events(_ serverKey: String, _ sessionId: String) -> [StoredEvent] { loadEvents(Key(server: serverKey, session: sessionId)).events }

    func appendEvent(_ serverKey: String, _ event: StoredEvent) {
        let k = Key(server: serverKey, session: event.sessionId)
        var e = loadEvents(k)
        e.events.append(event)
        e.cursor = event.sequence
        events[k] = e
        markEvents(k)
    }

    func replaceEvents(_ serverKey: String, _ sessionId: String, _ list: [StoredEvent], upToSequence: Int) {
        let k = Key(server: serverKey, session: sessionId)
        events[k] = Events(events: list, cursor: upToSequence)
        markEvents(k)
    }

    func cursor(_ serverKey: String, _ sessionId: String) -> Int { loadEvents(Key(server: serverKey, session: sessionId)).cursor }

    private func markLists(_ server: String) {
        dirtyLists.insert(server)
        scheduleSave()
    }

    private func markEvents(_ k: Key) {
        dirtyEvents.insert(k)
        scheduleSave()
    }

    // Streamed text arrives as many small events, so writes are batched.
    private func scheduleSave() {
        guard !saveScheduled else { return }
        saveScheduled = true
        let box = MainOnly(value: self)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { box.value.flush() }
    }

    func flush() {
        saveScheduled = false
        for s in dirtyLists { if let l = lists[s] { Storage.write(l, dir(s).appendingPathComponent("lists.json")) } }
        for k in dirtyEvents {
            if let e = events[k] { Storage.write(e, dir(k.server).appendingPathComponent("events").appendingPathComponent(safe(k.session) + ".json")) }
        }
        dirtyLists.removeAll()
        dirtyEvents.removeAll()
    }
}

/// A paired server.
nonisolated struct ServerRow: Codable, Hashable, Sendable {
    /// The server's id from its pairing link, so pairing again updates it.
    var key: String
    /// `wss://host[:port]/ws`.
    var url: String
    var name: String
}

/// Small device-only values: paired servers, the current server, drafts, cached settings and agents.
nonisolated final class Prefs {
    private let url = Storage.root.appendingPathComponent("prefs.json")
    private let serversURL = Storage.root.appendingPathComponent("servers.json")
    private(set) var values: [String: String]
    private(set) var servers: [ServerRow]

    init() {
        values = Storage.read([String: String].self, url) ?? [:]
        servers = Storage.read([ServerRow].self, serversURL) ?? []
    }

    subscript(key: String) -> String? { values[key] }

    /// Returns true if something changed.
    @discardableResult
    func set(_ key: String, _ value: String?) -> Bool {
        guard values[key] != value else { return false }
        values[key] = value
        Storage.write(values, url)
        return true
    }

    func putServer(_ row: ServerRow) {
        if let i = servers.firstIndex(where: { $0.key == row.key }) { servers[i] = row } else { servers.append(row) }
        Storage.write(servers, serversURL)
    }
}
