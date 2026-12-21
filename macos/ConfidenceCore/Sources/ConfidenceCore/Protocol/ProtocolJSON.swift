import Foundation

/// JSON settings that match the wire format: no nulls, `type` discriminates unions, unknown keys are ignored.
public enum ProtocolJSON {
    public static func encoder() -> JSONEncoder {
        let e = JSONEncoder()
        e.outputFormatting = [.withoutEscapingSlashes]
        return e
    }

    public static func decoder() -> JSONDecoder { JSONDecoder() }

    public static func encodeClientMessage(_ message: ClientMessage) throws -> String {
        String(decoding: try encoder().encode(message), as: UTF8.self)
    }

    public static func decodeServerMessage(_ text: String) throws -> ServerMessage {
        try decoder().decode(ServerMessage.self, from: Data(text.utf8))
    }

    /// Converts a generated type to free-form JSON, for a command's `input`.
    public static func toJSONValue<T: Encodable>(_ value: T) throws -> JSONValue {
        try decoder().decode(JSONValue.self, from: encoder().encode(value))
    }

    /// Reads free-form JSON, such as a result's `output`, as a generated type.
    public static func decode<T: Decodable>(_ type: T.Type, from value: JSONValue) throws -> T {
        try decoder().decode(type, from: encoder().encode(value))
    }
}
