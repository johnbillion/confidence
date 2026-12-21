import Foundation

/// Time and timers. The app uses the real clock; tests and scenarios use `FakeClock`.
public protocol Clock: AnyObject {
    func now() -> Int
    func schedule(_ delayMs: Int, _ task: @escaping () -> Void) -> Cancellable
}

public final class Cancellable {
    private var onCancel: (() -> Void)?

    public init(_ onCancel: @escaping () -> Void) { self.onCancel = onCancel }

    public func cancel() {
        let c = onCancel
        onCancel = nil
        c?()
    }
}

/// What the device knows about its network. `hasVpn` is true when the tailnet route is up.
/// `serverResolves` is false when the server's MagicDNS name does not resolve.
public struct NetworkState: Hashable, Sendable {
    public var hasNetwork: Bool
    public var hasVpn: Bool
    public var serverResolves: Bool

    public init(hasNetwork: Bool, hasVpn: Bool, serverResolves: Bool = true) {
        self.hasNetwork = hasNetwork
        self.hasVpn = hasVpn
        self.serverResolves = serverResolves
    }

    public var tailscaleDown: Bool { hasNetwork && (!hasVpn || !serverResolves) }

    public static let online = NetworkState(hasNetwork: true, hasVpn: true)
    public static let offline = NetworkState(hasNetwork: false, hasVpn: false)
    public static let noVpn = NetworkState(hasNetwork: true, hasVpn: false)
}

/// A WebSocket-like connection factory. URLSession in the app, `FakeServer` in tests.
public protocol Transport: AnyObject {
    func connect(url: String, listener: TransportListener) -> Socket
}

public protocol Socket: AnyObject {
    @discardableResult func send(_ text: String) -> Bool
    func close()
}

/// Callbacks arrive on the engine's thread (the app delivers them there).
public protocol TransportListener: AnyObject {
    func onOpen(_ socket: Socket)
    func onMessage(_ socket: Socket, _ text: String)
    func onClosed(_ socket: Socket, _ reason: String?)
}

/// A source of doubles in [0, 1), for backoff jitter.
public protocol RandomSource: AnyObject {
    func nextDouble() -> Double
}

public final class SystemRandom: RandomSource {
    public init() {}
    public func nextDouble() -> Double { Double.random(in: 0..<1) }
}
