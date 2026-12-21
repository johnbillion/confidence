import Foundation
import XCTest
@testable import ConfidenceCore

/// Every example in schema/examples decodes into the generated Swift types and re-encodes unchanged.
final class ProtocolRoundTripTests: XCTestCase {
    static let repoRoot: URL = {
        var url = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { url.deleteLastPathComponent() }
        return url
    }()

    private func examples() throws -> [(type: String, example: JSONValue)] {
        let dir = Self.repoRoot.appendingPathComponent("schema/examples")
        let files = try FileManager.default.contentsOfDirectory(atPath: dir.path).filter { $0.hasSuffix(".json") }.sorted()
        var all: [(String, JSONValue)] = []
        for file in files {
            let data = try Data(contentsOf: dir.appendingPathComponent(file))
            guard case .object(let types) = try JSONDecoder().decode(JSONValue.self, from: data) else {
                XCTFail("\(file) is not an object")
                continue
            }
            for (type, list) in types.sorted(by: { $0.key < $1.key }) {
                guard case .array(let items) = list else { XCTFail("\(file): \(type) is not a list"); continue }
                all += items.map { (type, $0) }
            }
        }
        return all
    }

    func testEveryExampleRoundTrips() throws {
        let all = try examples()
        XCTAssertGreaterThan(Set(all.map(\.type)).count, 50)
        XCTAssertGreaterThan(all.count, 100)
        let encoder = ProtocolJSON.encoder()
        let decoder = ProtocolJSON.decoder()
        for (type, example) in all {
            let input = try JSONEncoder().encode(example)
            guard let output = try reencodeNamedType(type, input, decoder: decoder, encoder: encoder) else {
                XCTFail("No Swift type for \(type)")
                continue
            }
            let back = try JSONDecoder().decode(JSONValue.self, from: output)
            XCTAssertTrue(sameJSON(example, back), "\(type) round trip:\n\(String(decoding: input, as: UTF8.self))\n\(String(decoding: output, as: UTF8.self))")
        }
    }

    func testOperationsCarryUndoAndConfirmation() {
        XCTAssertFalse(Operations.all.isEmpty)
        for op in Operations.all.values {
            if op.kind == .reversible { XCTAssertNotNil(op.undo.flatMap { Operations.all[$0] }, op.name) }
            if op.kind == .permanent { XCTAssertFalse((op.confirm ?? "").trimmingCharacters(in: .whitespaces).isEmpty, op.name) }
            if op.kind == .create { XCTAssertNotNil(op.removedBy.flatMap { Operations.all[$0] }, op.name) }
        }
    }

    func testUnknownFieldsFromNewerServersAreIgnored() throws {
        let message = try ProtocolJSON.decodeServerMessage(#"{"type":"pong","nonce":"1","later":true}"#)
        XCTAssertEqual(message, .pong(PongMessage(nonce: "1")))
        let command = try ProtocolJSON.encodeClientMessage(.command(CommandMessage(commandId: "c", op: Operations.serverInfo, input: .emptyObject)))
        let decoded = try JSONDecoder().decode(JSONValue.self, from: Data(command.utf8))
        XCTAssertEqual(decoded, .object(["type": .string("command"), "commandId": .string("c"), "op": .string("server.info"), "input": .object([:])]))
    }

    func testUnknownUnionTypeFails() {
        XCTAssertThrowsError(try ProtocolJSON.decodeServerMessage(#"{"type":"later"}"#))
    }

    /// Equal JSON, treating 2 and 2.0 as the same number.
    private func sameJSON(_ a: JSONValue, _ b: JSONValue) -> Bool {
        switch (a, b) {
        case (.integer(let x), .number(let y)), (.number(let y), .integer(let x)): return Double(x) == y
        case (.array(let x), .array(let y)): return x.count == y.count && zip(x, y).allSatisfy { sameJSON($0, $1) }
        case (.object(let x), .object(let y)): return x.keys.sorted() == y.keys.sorted() && x.allSatisfy { k, v in sameJSON(v, y[k]!) }
        default: return a == b
        }
    }
}
