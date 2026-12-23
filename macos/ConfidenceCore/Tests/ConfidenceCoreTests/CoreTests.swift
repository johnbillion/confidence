import Foundation
import XCTest
@testable import ConfidenceCore

final class ScenarioCoverageTests: XCTestCase {
    private func missing(_ kind: OperationKind, _ name: (String, String) -> String) throws -> [String] {
        let ids = Set(try ScenarioTests.loadScenarios().compactMap { $0["id"] as? String })
        return Operations.all.values.filter { $0.kind == kind }.flatMap { op in
            ["online", "offline"].map { name(op.name, $0) }
        }.filter { !ids.contains($0) }.sorted()
    }

    func testEveryReversibleOperationHasUndoScenariosOnlineAndOffline() throws {
        XCTAssertEqual(try missing(.reversible) { "undo.\($0).\($1)" }, [])
    }

    func testEveryCreateOperationHasScenariosOnlineAndOffline() throws {
        XCTAssertEqual(try missing(.create) { "create.\($0).\($1)" }, [])
    }

    func testEveryPermanentOperationHasCancelScenariosOnlineAndOffline() throws {
        XCTAssertEqual(try missing(.permanent) { "permanent.\($0).cancel.\($1)" }, [])
    }
}

final class SeededRandom: RandomSource {
    private var state: UInt64
    init(_ seed: UInt64) { state = seed }
    func nextDouble() -> Double {
        // SplitMix64
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return Double((z ^ (z >> 31)) >> 11) / Double(1 << 53)
    }
}

final class BackoffTests: XCTestCase {
    private func engine(_ seed: UInt64) -> SyncEngine {
        let clock = FakeClock()
        return SyncEngine(serverKey: "s", url: "wss://fake", transport: FakeServer(clock: clock), clock: clock, outbox: InMemoryOutbox(), cache: InMemoryCache(), random: SeededRandom(seed))
    }

    func testJitterStaysBetweenHalfAndFullDelay() {
        let e = engine(1)
        for n in 1...12 {
            let full = min(30_000, 1_000 << (n - 1))
            let seen = (1...200).map { _ in e.backoffDelay(n) }
            XCTAssertTrue(seen.allSatisfy { (full / 2...full).contains($0) }, "attempt \(n): \(seen)")
            XCTAssertGreaterThan(Set(seen).count, 1, "attempt \(n) is not jittered")
        }
    }

    func testBackgroundCapIsFiveMinutes() {
        let e = engine(2)
        e.onForeground(false)
        XCTAssertTrue((1...200).map { _ in e.backoffDelay(30) }.allSatisfy { (150_000...300_000).contains($0) })
    }
}

final class ProtocolVersionTests: XCTestCase {
    private let clock = FakeClock()
    private lazy var server = FakeServer(clock: clock)
    private lazy var engine = SyncEngine(serverKey: "s", url: "wss://fake", transport: server, clock: clock, outbox: InMemoryOutbox(), cache: InMemoryCache())

    private func connect() {
        engine.start(.online)
        clock.runDue()
        XCTAssertEqual(engine.connection.status, .connected)
    }

    func testSameMajorVersionIsNotNewer() {
        connect()
        XCTAssertFalse(engine.serverNewer)
    }

    func testOlderMajorVersionIsNotNewer() {
        server.protocol = protocolVersion - 1
        connect()
        XCTAssertFalse(engine.serverNewer)
    }

    func testNewerMajorVersionIsNewerAndTheClientStillConnects() {
        server.protocol = protocolVersion + 1
        connect()
        XCTAssertTrue(engine.serverNewer)
    }

    func testNothingIsKnownBeforeTheFirstWelcome() {
        server.protocol = protocolVersion + 1
        XCTAssertFalse(engine.serverNewer)
    }
}

final class ChatStateTests: XCTestCase {
    private func event(_ seq: Int, _ at: Int, _ body: EventBody) -> StoredEvent { StoredEvent(sessionId: "s-1", sequence: seq, at: at, body: body) }

    private func send(_ messageId: String, _ status: OutboxStatus, createdAt: Int, order: Int) -> OutboxItem {
        OutboxItem(commandId: "c-\(messageId)", serverKey: "s", lane: "s-1", op: "sessions.send",
                   input: ["sessionId": "s-1", "messageId": .string(messageId), "text": .string(messageId)],
                   status: status, createdAt: createdAt, order: order)
    }

    func testAFailedMessageStaysWhereItWasSentAndLaterMessagesShowBelowIt() {
        let events = [
            event(1, 100, .userMessage(UserMessageEvent(messageId: "first", text: "first"))),
            event(2, 110, .message(MessageEvent(itemId: "a1", text: "reply one"))),
            event(3, 300, .userMessage(UserMessageEvent(messageId: "later", text: "later"))),
            event(4, 310, .message(MessageEvent(itemId: "a2", text: "reply two"))),
        ]
        let outbox = [send("broken", .failed, createdAt: 200, order: 1), send("waiting", .queued, createdAt: 400, order: 2)]
        XCTAssertEqual(buildChatState(events: events, outbox: outbox, sessionId: "s-1").items.map(\.key),
                       ["u:first", "a:a1", "u:broken", "u:later", "a:a2", "u:waiting"])
    }

    func testAFailedMessageCarriesTheServersReason() {
        var failed = send("bad", .failed, createdAt: 1, order: 1)
        failed.error = ErrorInfo(code: "invalid_input", message: "The message is empty")
        guard case .user(let user)? = buildChatState(events: [], outbox: [failed], sessionId: "s-1").items.first else { return XCTFail("no user item") }
        XCTAssertEqual(user.error, "The message is empty")
    }

    func testAFailedMessageFromBeforeAnyEventGoesFirst() {
        let events = [event(1, 500, .message(MessageEvent(itemId: "a1", text: "hi")))]
        let outbox = [send("early", .failed, createdAt: 100, order: 1)]
        XCTAssertEqual(buildChatState(events: events, outbox: outbox, sessionId: "s-1").items.map(\.key), ["u:early", "a:a1"])
    }
}

final class AttachmentsTests: XCTestCase {
    private let clock = FakeClock()
    private lazy var server = FakeServer(clock: clock)
    private let outbox = InMemoryOutbox()
    private let files = InMemoryAttachments()
    private lazy var engine = SyncEngine(serverKey: "s", url: "wss://fake", transport: server, clock: clock, outbox: outbox, cache: InMemoryCache(), attachments: files)

    private func createInput(_ sessionId: String, _ ids: String...) -> JSONValue {
        ["sessionId": .string(sessionId), "prompt": "", "messageId": .string("m-\(sessionId)"),
         "attachments": .array(ids.map { ["id": .string($0), "name": .string("\($0).txt"), "mimeType": "text/plain"] })]
    }

    private func userItems(_ view: ChatState) -> [ChatItem.User] {
        view.items.compactMap { if case .user(let u) = $0 { u } else { nil } }
    }

    func testAFileQueuedOfflineIsReadAndSentWhenTheServerIsReachable() throws {
        engine.start(.offline)
        files.files["f-1"] = Data("hello".utf8)
        let id = engine.submit("sessions.create", createInput("s-1", "f-1"))
        // The outbox keeps only the reference, never the bytes.
        XCTAssertNil(outbox.get(id)?.input["attachments"]?.arrayValue?.first?["data"])
        let view = buildChatState(events: [], outbox: outbox.all("s"), sessionId: "s-1")
        XCTAssertEqual(userItems(view).first?.attachments, [AttachedFile(name: "f-1.txt", mimeType: "text/plain")])

        engine.onNetworkChanged(.online)
        clock.runDue()
        XCTAssertEqual(outbox.get(id)?.status, .sent)
        let sent = try XCTUnwrap(server.received.first { $0.op == "sessions.create" })
        let data = try XCTUnwrap(sent.input["attachments"]?.arrayValue?.first?["data"]?.stringValue)
        XCTAssertEqual(Data(base64Encoded: data), Data("hello".utf8))
    }

    func testAFileThatIsGoneFailsTheMessageInsteadOfSendingItWithoutTheFile() {
        engine.start(.online)
        clock.runDue()
        let id = engine.submit("sessions.create", createInput("s-2", "missing"))
        clock.runDue()
        XCTAssertEqual(outbox.get(id)?.status, .failed)
        XCTAssertEqual(outbox.get(id)?.error?.code, "attachment_missing")
        XCTAssertNil(server.received.first { $0.op == "sessions.create" })
    }

    func testSentFilesShowOnTheMessageFromTheServersEvent() {
        engine.start(.online)
        clock.runDue()
        files.files["f-3"] = Data(count: 42)
        engine.submit("sessions.create", createInput("s-3", "f-3"))
        engine.subscribe("s-3")
        clock.runDue()
        let view = buildChatState(events: engine.cache.events("s", "s-3"), outbox: outbox.all("s"), sessionId: "s-3")
        XCTAssertEqual(userItems(view).map(\.attachments), [[AttachedFile(name: "f-3.txt", mimeType: "text/plain", size: 42)]])
    }
}

final class LinkTests: XCTestCase {
    func testParsesASessionLinkFromTheServer() {
        XCTAssertEqual(SessionLink.parse("confidence://session?server=srv-abc&id=s-1"), SessionLink(serverId: "srv-abc", sessionId: "s-1"))
    }

    func testSessionLinksRoundTripIdsThatNeedEncoding() {
        let link = SessionLink(serverId: "srv-a b", sessionId: "s/1&x=2")
        XCTAssertEqual(SessionLink.parse(link.description), link)
    }

    func testRejectsOtherSessionLinks() {
        XCTAssertNil(SessionLink.parse("confidence://pair?url=https%3A%2F%2Fbox&id=srv"))
        XCTAssertNil(SessionLink.parse("confidence://session?server=srv-abc"))
        XCTAssertNil(SessionLink.parse("https://session?server=a&id=b"))
        XCTAssertNil(SessionLink.parse("not a link"))
        XCTAssertNil(SessionLink.parse(nil))
    }

    private func ok(_ s: String) -> PairingLink? {
        if case .ok(let link) = PairingLink.parse(s) { return link }
        XCTFail("expected ok: \(s)")
        return nil
    }

    private func bad(_ s: String?) -> String? {
        if case .bad(let reason) = PairingLink.parse(s) { return reason }
        XCTFail("expected bad: \(s ?? "nil")")
        return nil
    }

    func testParsesAPairingLinkFromTheServer() {
        XCTAssertEqual(ok("confidence://pair?v=1&url=https%3A%2F%2Fralph.taile91b83.ts.net%3A7443&name=ralph&id=srv-abc"),
                       PairingLink(url: "https://ralph.taile91b83.ts.net:7443", name: "ralph", serverId: "srv-abc"))
    }

    func testDropsTheDefaultPortAndTrailingSlashAndSpaces() {
        XCTAssertEqual(ok("  confidence://pair?url=https://Box.tail1.ts.net:443/&id=srv-1&name=box \n")?.url, "https://box.tail1.ts.net")
    }

    func testDecodesNamesAndFallsBackToTheHost() {
        XCTAssertEqual(ok("confidence://pair?url=https%3A%2F%2Fbox.t.ts.net&id=s&name=My+box")?.name, "My box")
        XCTAssertEqual(ok("confidence://pair?url=https%3A%2F%2Fbox.t.ts.net&id=s&name=My%20box")?.name, "My box")
        XCTAssertEqual(ok("confidence://pair?url=https%3A%2F%2Fbox.t.ts.net&id=s")?.name, "box")
    }

    func testRejectsBadPairingLinks() {
        for s in [
            nil, "", "https://box.t.ts.net", "box.t.ts.net",
            "confidence://other?url=https%3A%2F%2Fbox&id=s",
            "confidence://pair?id=s",
            "confidence://pair?url=http%3A%2F%2Fbox.t.ts.net&id=s",
            "confidence://pair?url=https%3A%2F%2Fbox.t.ts.net%2Fws&id=s",
            "confidence://pair?url=https%3A%2F%2Fuser%40box.t.ts.net&id=s",
            "confidence://pair?url=https%3A%2F%2Fbox.t.ts.net",
            "confidence://pair?url=%zz&id=s",
            "not a link at all",
        ] { _ = bad(s) }
    }

    func testWebAppURLKeepsTheOriginOfAnHttpsAddress() {
        XCTAssertEqual(PairingLink.webAppURL("https://ralph.taile91b83.ts.net:7443/"), "https://ralph.taile91b83.ts.net:7443")
        XCTAssertEqual(PairingLink.webAppURL("  https://Box.t.ts.net:443/session/srv-1/s-1?x=1#y \n"), "https://box.t.ts.net")
        for s in [nil, "", "box.t.ts.net", "http://box.t.ts.net", "https://user@box.t.ts.net", "https://", "confidence://pair?url=x&id=s", "not a url"] {
            XCTAssertNil(PairingLink.webAppURL(s), "expected nil: \(s ?? "nil")")
        }
    }

    func testSaysWhenThePairingLinkIsTooNew() {
        XCTAssertTrue(bad("confidence://pair?v=2&url=https%3A%2F%2Fbox.t.ts.net&id=s")?.contains("Update the app") == true)
    }
}
