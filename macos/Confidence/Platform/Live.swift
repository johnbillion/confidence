import ConfidenceCore
import Foundation
import Network

/// Lets a main-thread-only value ride in a `@Sendable` closure. Everything here runs on the main queue.
nonisolated struct MainOnly<Value>: @unchecked Sendable {
    let value: Value
}

nonisolated func onMain(_ work: @escaping () -> Void) {
    let box = MainOnly(value: work)
    DispatchQueue.main.async { box.value() }
}

/// The real clock. Timers run on the main queue, where the sync engines live.
nonisolated final class LiveClock: Clock {
    func now() -> Int { Int(Date().timeIntervalSince1970 * 1000) }

    func schedule(_ delayMs: Int, _ task: @escaping () -> Void) -> Cancellable {
        let box = MainOnly(value: task)
        let item = DispatchWorkItem { box.value() }
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(max(0, delayMs)), execute: item)
        return Cancellable { item.cancel() }
    }
}

/// WebSocket connections with URLSession. Listener callbacks are delivered on the main queue.
nonisolated final class WebSocketTransport: Transport {
    private let session: URLSession

    init() {
        let config = URLSessionConfiguration.default
        config.waitsForConnectivity = false
        config.timeoutIntervalForRequest = 15
        session = URLSession(configuration: config)
    }

    func connect(url: String, listener: TransportListener) -> Socket {
        WebSocketConnection(session: session, url: url, listener: listener)
    }
}

nonisolated final class WebSocketConnection: NSObject, Socket, URLSessionWebSocketDelegate, @unchecked Sendable {
    /// Attachments go up to 10 MB before base64; leave room for that.
    static let maximumMessageSize = 32 * 1024 * 1024

    private let listener: TransportListener
    private var task: URLSessionWebSocketTask?
    private var open = false
    private var ended = false

    init(session: URLSession, url: String, listener: TransportListener) {
        self.listener = listener
        super.init()
        guard let u = URL(string: url) else {
            onMain { [self] in end("Bad server address") }
            return
        }
        let task = session.webSocketTask(with: u)
        task.maximumMessageSize = Self.maximumMessageSize
        task.delegate = self
        self.task = task
        task.resume()
        receive()
    }

    private enum Incoming {
        case text(String)
        case failed(String)
    }

    private let lock = NSLock()
    private var inbox: [Incoming] = []
    private var drainScheduled = false

    // Catching up on a session sends one message per stored event, often thousands. Receiving
    // runs ahead of the main queue and hands over everything waiting in one go, so the app
    // updates once per batch instead of once per event.
    private func receive() {
        task?.receive { [weak self] result in
            guard let self else { return }
            switch result {
            case .success(.string(let text)):
                self.enqueue(.text(text))
                self.receive()
            case .success(.data(let data)):
                self.enqueue(.text(String(decoding: data, as: UTF8.self)))
                self.receive()
            case .success:
                self.receive()
            case .failure(let error):
                self.enqueue(.failed(error.localizedDescription))
            }
        }
    }

    private func enqueue(_ item: Incoming) {
        lock.lock()
        inbox.append(item)
        let schedule = !drainScheduled
        drainScheduled = true
        lock.unlock()
        if schedule { onMain { [self] in drain() } }
    }

    private func drain() {
        lock.lock()
        let items = inbox
        inbox.removeAll()
        drainScheduled = false
        lock.unlock()
        for item in items {
            if ended { return }
            switch item {
            case .text(let text): listener.onMessage(self, text)
            case .failed(let reason): end(reason)
            }
        }
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        onMain { [self] in
            guard !ended else { return }
            open = true
            listener.onOpen(self)
        }
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        let text = reason.map { String(decoding: $0, as: UTF8.self) }
        onMain { [self] in end(text?.isEmpty == false ? text : "Closed") }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        let text = error?.localizedDescription ?? "Closed"
        onMain { [self] in end(text) }
    }

    @discardableResult
    func send(_ text: String) -> Bool {
        guard open, !ended, let task else { return false }
        task.send(.string(text)) { _ in }
        return true
    }

    func close() {
        guard !ended else { return }
        ended = true
        open = false
        task?.cancel(with: .normalClosure, reason: nil)
    }

    /// Reports the end once, unless the engine closed the socket itself.
    private func end(_ reason: String?) {
        guard !ended else { return }
        ended = true
        open = false
        task?.cancel()
        listener.onClosed(self, reason)
    }
}

/// Watches the network and whether this Mac is on the tailnet. Calls back on the main queue.
nonisolated final class NetworkMonitor: @unchecked Sendable {
    private let monitor = NWPathMonitor()
    private let queue = DispatchQueue(label: "confidence.network")
    var onChange: ((NetworkState) -> Void)?
    private(set) var state = NetworkState.offline
    /// In test mode the network is whatever the UI tests say, and names always resolve.
    let fake: Bool

    init(fake: NetworkState? = nil) {
        self.fake = fake != nil
        if let fake { state = fake }
    }

    /// Test mode only.
    func set(_ s: NetworkState) {
        state = s
        onChange?(s)
    }

    func start() {
        if fake { return }
        monitor.pathUpdateHandler = { [weak self] path in
            let s = NetworkState(hasNetwork: path.status == .satisfied, hasVpn: Self.onTailnet())
            onMain {
                guard let self else { return }
                self.state = s
                self.onChange?(s)
            }
        }
        monitor.start(queue: queue)
    }

    /// True when an interface has a Tailscale address (100.64.0.0/10 or fd7a:115c:a1e0::/48).
    static func onTailnet() -> Bool {
        var addrs: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&addrs) == 0, let first = addrs else { return false }
        defer { freeifaddrs(addrs) }
        var p: UnsafeMutablePointer<ifaddrs>? = first
        while let a = p {
            defer { p = a.pointee.ifa_next }
            guard let sa = a.pointee.ifa_addr, (a.pointee.ifa_flags & UInt32(IFF_UP)) != 0 else { continue }
            if sa.pointee.sa_family == UInt8(AF_INET) {
                let ip = sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { UInt32(bigEndian: $0.pointee.sin_addr.s_addr) }
                if ip & 0xFFC0_0000 == 0x6440_0000 { return true }
            } else if sa.pointee.sa_family == UInt8(AF_INET6) {
                let bytes = sa.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { s in
                    withUnsafeBytes(of: s.pointee.sin6_addr) { Array($0.prefix(6)) }
                }
                if bytes == [0xFD, 0x7A, 0x11, 0x5C, 0xA1, 0xE0] { return true }
            }
        }
        return false
    }

    /// Whether the server's name resolves. Runs off the main queue.
    static func resolves(_ host: String) async -> Bool {
        await withCheckedContinuation { c in
            DispatchQueue.global(qos: .utility).async {
                var result: UnsafeMutablePointer<addrinfo>?
                let ok = getaddrinfo(host, nil, nil, &result) == 0
                if let result { freeaddrinfo(result) }
                c.resume(returning: ok)
            }
        }
    }
}
