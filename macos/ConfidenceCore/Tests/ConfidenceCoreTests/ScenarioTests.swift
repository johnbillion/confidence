import Foundation
import XCTest
import Yams
@testable import ConfidenceCore

/// Plays the shared scenarios in the repo's scenarios/ folder. See scenarios/README.md.
/// Set CONFIDENCE_SCENARIO_REPORT to a file path to write each scenario's result as JSON, for the parity check.
final class ScenarioTests: XCTestCase {
    static func loadScenarios() throws -> [[String: Any]] {
        let dir = ProtocolRoundTripTests.repoRoot.appendingPathComponent("scenarios")
        let files = try FileManager.default.contentsOfDirectory(atPath: dir.path).filter { $0.hasSuffix(".yaml") }.sorted()
        var all: [[String: Any]] = []
        for f in files {
            let text = try String(contentsOf: dir.appendingPathComponent(f), encoding: .utf8)
            let doc = try Yams.load(yaml: text) as? [String: Any]
            all += (doc?["scenarios"] as? [[String: Any]]) ?? []
        }
        return all
    }

    func testEveryScenario() throws {
        let all = try Self.loadScenarios()
        XCTAssertFalse(all.isEmpty, "No scenarios")
        let ids = all.compactMap { $0["id"] as? String }
        XCTAssertEqual(ids.count, Set(ids).count, "Duplicate scenario ids")
        var report: [String: String] = [:]
        for scenario in all {
            let id = scenario["id"] as? String ?? "?"
            let failures = ScenarioRun(id: id, scenario: scenario).run()
            report[id] = failures.isEmpty ? "passed" : "failed"
            for f in failures { XCTFail(f) }
        }
        if let path = ProcessInfo.processInfo.environment["CONFIDENCE_SCENARIO_REPORT"] {
            let data = try JSONSerialization.data(withJSONObject: report, options: [.sortedKeys, .prettyPrinted])
            try data.write(to: URL(fileURLWithPath: path))
        }
    }
}

/// Always returns its largest value, so backoff delays are exact.
final class MaxRandom: RandomSource {
    func nextDouble() -> Double { Double(1).nextDown }
}

private struct ScenarioError: Error {
    let message: String
}

private final class ScenarioRun: SyncListener {
    let id: String
    let scenario: [String: Any]
    let clock = FakeClock()
    let server: FakeServer
    let engine: SyncEngine
    var names: [String: String] = [:]
    var last: String?
    var undoOffered = 0
    var undoResult: UndoResult?
    var step = 0
    var failures: [String] = []

    init(id: String, scenario: [String: Any]) {
        self.id = id
        self.scenario = scenario
        server = FakeServer(clock: clock)
        var ids = 0
        engine = SyncEngine(
            serverKey: "s", url: "wss://fake", transport: server, clock: clock,
            outbox: InMemoryOutbox(), cache: InMemoryCache(), random: MaxRandom(),
            idFactory: {
                ids += 1
                return "id-\(ids)"
            }
        )
        engine.addListener(self)
    }

    func onUndoOffer(_ offer: UndoOffer) { undoOffered += 1 }

    static func network(_ name: String) throws -> NetworkState {
        switch name {
        case "online": return .online
        case "offline": return .offline
        case "noVpn": return .noVpn
        case "noDns": return NetworkState(hasNetwork: true, hasVpn: true, serverResolves: false)
        default: throw ScenarioError(message: "Unknown network \(name)")
        }
    }

    /// Runs the scenario and returns its failures. An error in the scenario itself stops it.
    func run() -> [String] {
        do {
            let given = map(scenario["given"])
            try setUpServer(map(given["server"]))
            if given["foreground"] as? Bool == false { engine.onForeground(false) }
            engine.start(try Self.network(given["network"] as? String ?? "online"))
            clock.runDue()
            for s in scenario["steps"] as? [[String: Any]] ?? [] {
                step += 1
                guard s.count == 1, let entry = s.first else { throw ScenarioError(message: "a step has exactly one key") }
                let arg = entry.value
                switch entry.key {
                case "user": try user(map(arg))
                case "network": engine.onNetworkChanged(try Self.network(arg as? String ?? ""))
                case "server": serverStep(map(arg))
                case "clock": clock.advance(map(arg)["advance"] as? Int ?? 0)
                case "expect": try expect(map(arg))
                default: throw ScenarioError(message: "unknown step \(entry.key)")
                }
                clock.runDue()
            }
        } catch let e as ScenarioError {
            failures.append("\(id) step \(step): \(e.message)")
        } catch {
            failures.append("\(id) step \(step): \(error)")
        }
        return failures
    }

    private func map(_ v: Any?) -> [String: Any] { v as? [String: Any] ?? [:] }

    private func isNull(_ v: Any?) -> Bool { v == nil || v is NSNull }

    private func setUpServer(_ given: [String: Any]) throws {
        if let r = given["reachable"] as? Bool { server.reachable = r }
        for p in given["projects"] as? [Any] ?? [] {
            let m = map(p)
            guard let pid = m["id"] as? String else { continue }
            server.projects[pid] = Project(
                id: pid, name: m["name"] as? String ?? "", path: "/home/me/code/\(pid)", kind: .project, createdAt: 0,
                trashedAt: m["trashed"] as? Bool == true ? 0 : nil
            )
        }
        for x in given["sessions"] as? [Any] ?? [] {
            let m = map(x)
            guard let sid = m["id"] as? String else { continue }
            let status = try (m["status"] as? String).map { w in
                guard let s = SessionStatus(rawValue: w) else { throw ScenarioError(message: "Unknown status \(w)") }
                return s
            } ?? .idle
            server.sessions[sid] = Session(
                id: sid, projectId: m["projectId"] as? String, title: m["title"] as? String ?? "", status: status,
                config: AgentConfig(agent: "fake", permissions: .ask), createdAt: 0, lastActivityAt: 0, lastSequence: 0,
                trashedAt: m["trashed"] as? Bool == true ? 0 : nil
            )
        }
        for (k, v) in map(given["settings"]) { server.settings[k] = try toJSON(v) }
    }

    private func ref(_ name: Any?) throws -> String {
        if name as? String == "last" {
            guard let last else { throw ScenarioError(message: "no last command") }
            return last
        }
        guard let n = name as? String, let id = names[n] else { throw ScenarioError(message: "no command named \(name ?? "")") }
        return id
    }

    private func remember(_ commandId: String?, _ name: Any?) {
        guard let commandId else { return }
        last = commandId
        if let n = name as? String { names[n] = commandId }
    }

    private func user(_ a: [String: Any]) throws {
        if let op = a["op"] as? String {
            remember(engine.perform(op, try toJSON(a["input"] ?? [String: Any]())), a["as"])
        } else if a["undo"] != nil {
            undoResult = engine.undo(try ref(a["undo"]))
        } else if let yes = a["confirm"] as? Bool {
            remember(engine.confirm(yes), nil)
        } else if a["retry"] != nil {
            let old = try ref(a["retry"])
            guard let new = engine.retry(old) else { throw ScenarioError(message: "\(old) is not failed") }
            for (k, v) in names where v == old { names[k] = new }
            if last == old { last = new }
        } else if let f = a["foreground"] as? Bool {
            engine.onForeground(f)
        } else if let s = a["open"] as? String {
            engine.subscribe(s)
        } else {
            throw ScenarioError(message: "unknown user step \(a)")
        }
    }

    private func serverStep(_ a: [String: Any]) {
        if let v = a["reachable"] as? Bool { server.reachable = v }
        if let v = a["respond"] as? Bool { server.respond = v }
        if let v = a["dropResults"] as? Int { server.dropResults = v }
        if let v = a["dropIncoming"] as? Int { server.dropIncoming = v }
        if a["cut"] as? Bool == true { server.cutAll() }
        if a["silence"] as? Bool == true { server.silenceExisting() }
        if let e = a["emit"] as? [String: Any], let sid = e["sessionId"] as? String {
            server.emit(sid, .message(MessageEvent(itemId: "e-\(server.events[sid]?.count ?? 0)", text: e["text"] as? String ?? "")))
        }
    }

    private func check(_ ok: Bool, _ what: String, _ want: Any?, _ got: Any?) {
        if !ok { failures.append("\(id) step \(step): \(what): expected \(String(describing: want ?? "null")), got \(String(describing: got ?? "null"))") }
    }

    private func checkEqual<T: Equatable>(_ what: String, _ want: T, _ got: T) { check(want == got, what, want, got) }

    private func expect(_ e: [String: Any]) throws {
        for (key, want) in e.sorted(by: { $0.key < $1.key }) {
            switch key {
            case "connection":
                checkEqual(key, (want as? String)?.lowercased(), engine.connection.status.rawValue.lowercased())
            case "retryDelayWithin":
                let r = want as? [Int] ?? []
                let d = engine.lastRetryDelay
                check(r.count == 2 && d != nil && (r[0]...r[1]).contains(d!), key, r, d)
            case "connectAttempts":
                checkEqual(key, want as? Int, engine.connectAttempts)
            case "serverConnections":
                checkEqual(key, want as? Int, server.connections.count)
            case "outbox":
                let wanted: [[String: Any]] = (want as? [Any] ?? []).map { self.map($0) }
                // An item's error message is compared only where the scenario names one.
                let w = wanted.map { m in "\(m["op"] ?? ""):\(m["status"] ?? "")" + (m["error"].map { ":\($0)" } ?? "") }
                let namesError = wanted.map { $0["error"] != nil }
                let got = engine.outbox.all("s").enumerated().map { (i: Int, o: OutboxItem) -> String in
                    let withError = i < namesError.count && namesError[i]
                    return "\(o.op):\(o.status.rawValue)" + (withError ? ":\(o.error?.message ?? "null")" : "")
                }
                checkEqual(key, w, got)
            case "confirmation":
                checkEqual(key, isNull(want) ? nil : want as? String, engine.pendingConfirmation?.text)
            case "undoOffered":
                checkEqual(key, want as? Int, undoOffered)
            case "undoResult":
                checkEqual(key, want as? String, undoResult?.rawValue)
            case "serverRan":
                try expectRan(want as? [Any] ?? [])
            case "serverReceived":
                for (op, n) in map(want) { checkEqual("\(key) \(op)", n as? Int, server.received.filter { $0.op == op }.count) }
            case "server":
                try expectServer(map(want))
            case "cache":
                for (sid, c) in map(want) {
                    let m = map(c)
                    if let n = m["cursor"] as? Int { checkEqual("cache \(sid) cursor", n, engine.cache.cursor("s", sid)) }
                    if let n = m["events"] as? Int { checkEqual("cache \(sid) events", n, engine.cache.events("s", sid).count) }
                }
            default:
                throw ScenarioError(message: "unknown expectation \(key)")
            }
        }
    }

    private func expectRan(_ want: [Any]) throws {
        let ran = server.ran.filter { Operations.all[$0.op]?.kind != .read }
        checkEqual("serverRan ops", want.map { ($0 as? String) ?? (map($0)["op"] as? String ?? "") }, ran.map(\.op))
        for (i, w) in want.enumerated() {
            guard let m = w as? [String: Any], i < ran.count else { continue }
            for (k, v) in m where k != "op" {
                checkEqual("serverRan[\(i)].\(k)", try toJSON(v), ran[i].input[k])
            }
        }
    }

    private func expectServer(_ want: [String: Any]) throws {
        for (key, v) in want {
            switch key {
            case "projects":
                for (pid, fields) in map(v) {
                    guard let p = server.projects[pid] else { throw ScenarioError(message: "no project \(pid)") }
                    for (f, fv) in map(fields) {
                        switch f {
                        case "name": checkEqual("project \(pid) name", fv as? String, p.name)
                        case "trashed": checkEqual("project \(pid) trashed", fv as? Bool, p.trashedAt != nil)
                        default: throw ScenarioError(message: "unknown project field \(f)")
                        }
                    }
                }
            case "activeProjects":
                checkEqual(key, v as? [String], server.projects.values.filter { $0.trashedAt == nil }.map(\.name))
            case "sessions":
                for (sid, fields) in map(v) {
                    guard let s = server.sessions[sid] else { throw ScenarioError(message: "no session \(sid)") }
                    for (f, fv) in map(fields) {
                        let want = isNull(fv) ? nil : fv as? String
                        switch f {
                        case "title": checkEqual("session \(sid) title", want, s.title)
                        case "trashed": checkEqual("session \(sid) trashed", fv as? Bool, s.trashedAt != nil)
                        case "status": checkEqual("session \(sid) status", want, s.status.rawValue)
                        case "model": checkEqual("session \(sid) model", want, s.config.model)
                        case "nextModel": checkEqual("session \(sid) nextModel", want, s.nextConfig?.model)
                        case "runAt": checkEqual("session \(sid) runAt", isNull(fv) ? nil : fv as? Int, s.schedule?.runAt)
                        default: throw ScenarioError(message: "unknown session field \(f)")
                        }
                    }
                }
            case "activeSessions":
                checkEqual(key, v as? [String], server.sessions.values.filter { $0.trashedAt == nil }.map(\.id))
            case "settings":
                for (k, sv) in map(v) { checkEqual("setting \(k)", try toJSON(sv), server.settings[k] ?? .null) }
            default:
                throw ScenarioError(message: "unknown server expectation \(key)")
            }
        }
    }

    private func toJSON(_ v: Any?) throws -> JSONValue {
        switch v {
        case nil, is NSNull: return .null
        case let b as Bool: return .bool(b)
        case let i as Int: return .integer(i)
        case let d as Double: return .number(d)
        case let s as String: return .string(s)
        case let m as [String: Any]: return .object(try m.mapValues { try toJSON($0) })
        case let l as [Any]: return .array(try l.map { try toJSON($0) })
        default: throw ScenarioError(message: "Cannot convert \(String(describing: v))")
        }
    }
}
