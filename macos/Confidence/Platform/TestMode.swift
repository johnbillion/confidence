import ConfidenceCore
import Foundation

/// Set by the UI tests: the app runs against an in-process `FakeServer` and a network the tests control
/// through `confidence://test/…` links. Use with `CONFIDENCE_PROFILE` so the real data is never touched.
nonisolated enum TestMode {
    private static let env = ProcessInfo.processInfo.environment

    static let enabled = env["CONFIDENCE_FAKE_SERVER"] == "1" && env["CONFIDENCE_PROFILE"] != nil

    /// Starts already paired with the fake server.
    static let paired = env["CONFIDENCE_FAKE_PAIRED"] != "0"

    static var network: NetworkState {
        switch env["CONFIDENCE_FAKE_NETWORK"] {
        case "offline": .offline
        case "noVpn": .noVpn
        default: .online
        }
    }
}
