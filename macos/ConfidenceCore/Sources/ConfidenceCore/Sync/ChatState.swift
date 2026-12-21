import Foundation

/// A file shown on a message. `size` is unknown for a message still in the outbox.
public struct AttachedFile: Hashable, Sendable {
    public var name: String
    public var mimeType: String
    public var size: Int?

    public init(name: String, mimeType: String, size: Int? = nil) {
        self.name = name
        self.mimeType = mimeType
        self.size = size
    }
}

/// What the session screen shows, built from cached events plus queued outbox items.
public enum ChatItem: Hashable, Sendable {
    public struct User: Hashable, Sendable {
        public var key: String
        public var text: String
        public var status: OutboxStatus
        public var sequence: Int?
        public var delivery: String?
        public var attachments: [AttachedFile] = []
        /// Why the server refused it, for a failed message.
        public var error: String?
    }

    public struct Assistant: Hashable, Sendable {
        public var key: String
        public var text: String
        public var streaming: Bool
        public var sequence: Int
    }

    public struct Reasoning: Hashable, Sendable {
        public var key: String
        public var text: String
        public var sequence: Int
    }

    public struct Tool: Hashable, Sendable {
        public var key: String
        public var name: String
        public var title: String?
        public var output: String?
        public var isError: Bool
        public var done: Bool
        public var sequence: Int
    }

    public struct Files: Hashable, Sendable {
        public var key: String
        public var changes: [FileChange]
        public var sequence: Int
    }

    public struct Plan: Hashable, Sendable {
        public var key: String
        public var entries: [PlanEntry]
        public var sequence: Int
    }

    public struct Approval: Hashable, Sendable {
        public var key: String
        public var requestId: String
        public var title: String
        public var detail: String?
        public var options: [ApprovalOption]
        public var questions: [Question]
        public var resolvedWith: String?
        public var sequence: Int
        public var answers: [String: String]?
    }

    public struct Notice: Hashable, Sendable {
        public var key: String
        public var text: String
        public var level: NoticeLevel
        public var sequence: Int
    }

    case user(User)
    case assistant(Assistant)
    case reasoning(Reasoning)
    case tool(Tool)
    case files(Files)
    case plan(Plan)
    case approval(Approval)
    case notice(Notice)

    public var key: String {
        switch self {
        case .user(let i): i.key
        case .assistant(let i): i.key
        case .reasoning(let i): i.key
        case .tool(let i): i.key
        case .files(let i): i.key
        case .plan(let i): i.key
        case .approval(let i): i.key
        case .notice(let i): i.key
        }
    }

    /// The event sequence this item ends at; used to fork from it. Nil for local, unsent items.
    public var sequence: Int? {
        switch self {
        case .user(let i): i.sequence
        case .assistant(let i): i.sequence
        case .reasoning(let i): i.sequence
        case .tool(let i): i.sequence
        case .files(let i): i.sequence
        case .plan(let i): i.sequence
        case .approval(let i): i.sequence
        case .notice(let i): i.sequence
        }
    }
}

/// What the session screen shows. Called `SessionView` on Android; the schema already has a `SessionView` enum.
public struct ChatState: Hashable, Sendable {
    public var items: [ChatItem]
    public var turnRunning: Bool
    public var agentStopped: Bool
    public var waitingForYou: Bool
    public var settled: Bool
    public var title: String?
}

public func buildChatState(events: [StoredEvent], outbox: [OutboxItem], sessionId: String) -> ChatState {
    var items: [ChatItem] = []
    var index: [String: Int] = [:]
    func upsert(_ item: ChatItem) {
        if let at = index[item.key] {
            items[at] = item
        } else {
            index[item.key] = items.count
            items.append(item)
        }
    }
    func existing(_ key: String) -> ChatItem? { index[key].map { items[$0] } }
    var running = false
    var stopped = false
    var settled = false
    var title: String?
    var pendingApprovals = Set<String>()
    var seenMessages = Set<String>()

    // (event time, item count after it): where a failed message goes back in the chat.
    var sizeAfter: [(at: Int, count: Int)] = []

    for e in events {
        let seq = e.sequence
        switch e.body {
        case .userMessage(let b):
            seenMessages.insert(b.messageId)
            let files = (b.attachments ?? []).map { AttachedFile(name: $0.name, mimeType: $0.mimeType, size: $0.size) }
            upsert(.user(.init(key: "u:\(b.messageId)", text: b.text, status: .sent, sequence: seq, delivery: b.delivery, attachments: files)))
            settled = false
        case .textDelta(let b):
            var prev = ""
            if case .assistant(let a)? = existing("a:\(b.itemId)") { prev = a.text }
            upsert(.assistant(.init(key: "a:\(b.itemId)", text: prev + b.delta, streaming: true, sequence: seq)))
        case .message(let b):
            upsert(.assistant(.init(key: "a:\(b.itemId)", text: b.text, streaming: false, sequence: seq)))
        case .reasoningDelta(let b):
            var prev = ""
            if case .reasoning(let r)? = existing("r:\(b.itemId)") { prev = r.text }
            upsert(.reasoning(.init(key: "r:\(b.itemId)", text: prev + b.delta, sequence: seq)))
        case .reasoning(let b):
            upsert(.reasoning(.init(key: "r:\(b.itemId)", text: b.text, sequence: seq)))
        case .toolCall(let b):
            upsert(.tool(.init(key: "t:\(b.itemId)", name: b.name, title: b.title, output: nil, isError: false, done: false, sequence: seq)))
        case .toolResult(let b):
            var prev: ChatItem.Tool?
            if case .tool(let t)? = existing("t:\(b.itemId)") { prev = t }
            upsert(.tool(.init(key: "t:\(b.itemId)", name: prev?.name ?? "tool", title: prev?.title, output: b.output, isError: b.isError == true, done: true, sequence: seq)))
        case .fileChange(let b):
            upsert(.files(.init(key: "f:\(b.itemId)", changes: b.changes, sequence: seq)))
        case .plan(let b):
            upsert(.plan(.init(key: "plan:\(seq)", entries: b.entries, sequence: seq)))
        case .approvalRequested(let b):
            pendingApprovals.insert(b.requestId)
            upsert(.approval(.init(key: "ap:\(b.requestId)", requestId: b.requestId, title: b.title, detail: b.detail, options: b.options, questions: b.questions ?? [], resolvedWith: nil, sequence: seq)))
        case .approvalResolved(let b):
            pendingApprovals.remove(b.requestId)
            if case .approval(var prev)? = existing("ap:\(b.requestId)") {
                prev.resolvedWith = b.optionId
                prev.answers = b.answers
                upsert(.approval(prev))
            }
        case .turnStarted:
            running = true
            stopped = false
        case .turnEnded(let b):
            running = false
            if b.outcome == .failed {
                upsert(.notice(.init(key: "n:\(seq)", text: "Turn failed" + (b.error.map { ": \($0)" } ?? ""), level: .error, sequence: seq)))
            }
            if b.outcome == .interrupted {
                upsert(.notice(.init(key: "n:\(seq)", text: "Stopped", level: .info, sequence: seq)))
            }
        case .agentState(let b):
            stopped = b.state == .stopped || b.state == .crashed
        case .notice(let b):
            upsert(.notice(.init(key: "n:\(seq)", text: b.text, level: b.level, sequence: seq)))
        case .settled:
            settled = true
            running = false
        case .reopened:
            settled = false
        case .titleChanged(let b):
            title = b.title
        case .configChanged(let b):
            if !b.pending {
                upsert(.notice(.init(key: "n:\(seq)", text: "Now using \(b.config.agent)" + (b.config.model.map { " · \($0)" } ?? ""), level: .info, sequence: seq)))
            }
        }
        sizeAfter.append((e.at, items.count))
    }

    // Messages the server has not confirmed yet, with their outbox status. Queued and sending ones
    // go at the end; a failed one stays where it was sent, so later replies show below it. Event
    // times are the server's clock, so a skewed device clock can move it a little.
    var failed: [(position: Int, item: ChatItem)] = []
    for o in outbox {
        let messageId: String?
        switch o.op {
        case Operations.sessionsSend: messageId = o.input["messageId"]?.stringValue
        // A scheduled start sends nothing yet.
        case Operations.sessionsCreate where o.input["schedule"] == nil: messageId = o.input["messageId"]?.stringValue ?? o.commandId
        default: messageId = nil
        }
        guard let messageId, o.lane == sessionId, !seenMessages.contains(messageId),
              let text = o.input[o.op == Operations.sessionsCreate ? "prompt" : "text"]?.stringValue else { continue }
        let files = (o.input["attachments"]?.arrayValue ?? []).compactMap { a -> AttachedFile? in
            guard let name = a["name"]?.stringValue else { return nil }
            return AttachedFile(name: name, mimeType: a["mimeType"]?.stringValue ?? "application/octet-stream")
        }
        let error = o.error?.message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false && o.status == .failed ? o.error?.message : nil
        let item = ChatItem.user(.init(key: "u:\(messageId)", text: text, status: o.status, sequence: nil, attachments: files, error: error))
        if o.status == .failed {
            failed.append((sizeAfter.last(where: { $0.at <= o.createdAt })?.count ?? 0, item))
        } else {
            items.append(item)
        }
    }
    // Inserted from the end so earlier positions stay valid; equal positions keep outbox order.
    for (_, p) in failed.enumerated().sorted(by: { ($0.element.position, $0.offset) > ($1.element.position, $1.offset) }) {
        items.insert(p.item, at: p.position)
    }

    return ChatState(items: items, turnRunning: running, agentStopped: stopped && !running, waitingForYou: !pendingApprovals.isEmpty, settled: settled, title: title)
}
