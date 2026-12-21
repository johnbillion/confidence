import Foundation

/// A clock that only moves when told to. Tasks due at the same time run in the order scheduled.
public final class FakeClock: Clock {
    private struct Task {
        let at: Int
        let id: Int
        let run: () -> Void
    }

    public var time: Int
    private var tasks: [Task] = []
    private var nextId = 0

    public init(time: Int = 1_766_188_800_000) { self.time = time }

    public func now() -> Int { time }

    public func schedule(_ delayMs: Int, _ task: @escaping () -> Void) -> Cancellable {
        let t = Task(at: time + max(0, delayMs), id: nextId, run: task)
        nextId += 1
        tasks.append(t)
        return Cancellable { [weak self] in self?.tasks.removeAll { $0.id == t.id } }
    }

    /// Moves time forward, running every task that falls due on the way (including ones they schedule).
    public func advance(_ ms: Int) {
        let end = time + ms
        while let next = tasks.filter({ $0.at <= end }).min(by: { ($0.at, $0.id) < ($1.at, $1.id) }) {
            tasks.removeAll { $0.id == next.id }
            time = next.at
            next.run()
        }
        time = end
    }

    /// Runs everything due now.
    public func runDue() { advance(0) }

    public var pending: Int { tasks.count }
}
