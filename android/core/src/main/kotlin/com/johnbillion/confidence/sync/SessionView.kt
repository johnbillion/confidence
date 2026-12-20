package com.johnbillion.confidence.sync

import com.johnbillion.confidence.protocol.AgentRunState
import com.johnbillion.confidence.protocol.AgentStateEvent
import com.johnbillion.confidence.protocol.ApprovalOption
import com.johnbillion.confidence.protocol.ApprovalRequestedEvent
import com.johnbillion.confidence.protocol.ApprovalResolvedEvent
import com.johnbillion.confidence.protocol.ConfigChangedEvent
import com.johnbillion.confidence.protocol.FileChange
import com.johnbillion.confidence.protocol.FileChangeEvent
import com.johnbillion.confidence.protocol.MessageEvent
import com.johnbillion.confidence.protocol.NoticeEvent
import com.johnbillion.confidence.protocol.NoticeLevel
import com.johnbillion.confidence.protocol.PlanEntry
import com.johnbillion.confidence.protocol.PlanEvent
import com.johnbillion.confidence.protocol.Question
import com.johnbillion.confidence.protocol.ReasoningDeltaEvent
import com.johnbillion.confidence.protocol.ReasoningEvent
import com.johnbillion.confidence.protocol.ReopenedEvent
import com.johnbillion.confidence.protocol.SettledEvent
import com.johnbillion.confidence.protocol.StoredEvent
import com.johnbillion.confidence.protocol.TextDeltaEvent
import com.johnbillion.confidence.protocol.TitleChangedEvent
import com.johnbillion.confidence.protocol.ToolCallEvent
import com.johnbillion.confidence.protocol.ToolResultEvent
import com.johnbillion.confidence.protocol.TurnEndedEvent
import com.johnbillion.confidence.protocol.TurnOutcome
import com.johnbillion.confidence.protocol.TurnStartedEvent
import com.johnbillion.confidence.protocol.UserMessageEvent

/** What the session screen shows, built from cached events plus queued outbox items. */
sealed interface ChatItem {
    val key: String
    /** The event sequence this item ends at; used to fork from it. Null for local, unsent items. */
    val sequence: Long?

    data class User(override val key: String, val text: String, val status: OutboxStatus, override val sequence: Long?, val delivery: String? = null) : ChatItem
    data class Assistant(override val key: String, val text: String, val streaming: Boolean, override val sequence: Long) : ChatItem
    data class Reasoning(override val key: String, val text: String, override val sequence: Long) : ChatItem
    data class Tool(override val key: String, val name: String, val title: String?, val output: String?, val isError: Boolean, val done: Boolean, override val sequence: Long) : ChatItem
    data class Files(override val key: String, val changes: List<FileChange>, override val sequence: Long) : ChatItem
    data class Plan(override val key: String, val entries: List<PlanEntry>, override val sequence: Long) : ChatItem
    data class Approval(
        override val key: String,
        val requestId: String,
        val title: String,
        val detail: String?,
        val options: List<ApprovalOption>,
        val questions: List<Question>,
        val resolvedWith: String?,
        override val sequence: Long,
    ) : ChatItem
    data class Notice(override val key: String, val text: String, val level: NoticeLevel, override val sequence: Long) : ChatItem
}

data class SessionView(
    val items: List<ChatItem>,
    val turnRunning: Boolean,
    val agentStopped: Boolean,
    val waitingForYou: Boolean,
    val settled: Boolean,
    val title: String?,
)

fun buildSessionView(events: List<StoredEvent>, outbox: List<OutboxItem>, sessionId: String): SessionView {
    val items = mutableListOf<ChatItem>()
    val index = mutableMapOf<String, Int>()
    fun upsert(key: String, item: ChatItem) {
        val at = index[key]
        if (at == null) {
            index[key] = items.size
            items += item
        } else {
            items[at] = item
        }
    }
    var running = false
    var stopped = false
    var settled = false
    var title: String? = null
    val pendingApprovals = mutableSetOf<String>()
    val seenMessages = mutableSetOf<String>()

    for (e in events) {
        val seq = e.sequence
        when (val b = e.body) {
            is UserMessageEvent -> {
                seenMessages += b.messageId
                upsert("u:${b.messageId}", ChatItem.User("u:${b.messageId}", b.text, OutboxStatus.Sent, seq, b.delivery))
                settled = false
            }
            is TextDeltaEvent -> {
                val prev = (items.getOrNull(index["a:${b.itemId}"] ?: -1) as? ChatItem.Assistant)?.text ?: ""
                upsert("a:${b.itemId}", ChatItem.Assistant("a:${b.itemId}", prev + b.delta, true, seq))
            }
            is MessageEvent -> upsert("a:${b.itemId}", ChatItem.Assistant("a:${b.itemId}", b.text, false, seq))
            is ReasoningDeltaEvent -> {
                val prev = (items.getOrNull(index["r:${b.itemId}"] ?: -1) as? ChatItem.Reasoning)?.text ?: ""
                upsert("r:${b.itemId}", ChatItem.Reasoning("r:${b.itemId}", prev + b.delta, seq))
            }
            is ReasoningEvent -> upsert("r:${b.itemId}", ChatItem.Reasoning("r:${b.itemId}", b.text, seq))
            is ToolCallEvent -> upsert("t:${b.itemId}", ChatItem.Tool("t:${b.itemId}", b.name, b.title, null, false, false, seq))
            is ToolResultEvent -> {
                val prev = items.getOrNull(index["t:${b.itemId}"] ?: -1) as? ChatItem.Tool
                upsert("t:${b.itemId}", ChatItem.Tool("t:${b.itemId}", prev?.name ?: "tool", prev?.title, b.output, b.isError == true, true, seq))
            }
            is FileChangeEvent -> upsert("f:${b.itemId}", ChatItem.Files("f:${b.itemId}", b.changes, seq))
            is PlanEvent -> upsert("plan:$seq", ChatItem.Plan("plan:$seq", b.entries, seq))
            is ApprovalRequestedEvent -> {
                pendingApprovals += b.requestId
                upsert("ap:${b.requestId}", ChatItem.Approval("ap:${b.requestId}", b.requestId, b.title, b.detail, b.options, b.questions.orEmpty(), null, seq))
            }
            is ApprovalResolvedEvent -> {
                pendingApprovals -= b.requestId
                val prev = items.getOrNull(index["ap:${b.requestId}"] ?: -1) as? ChatItem.Approval
                if (prev != null) upsert(prev.key, prev.copy(resolvedWith = b.optionId))
            }
            is TurnStartedEvent -> {
                running = true
                stopped = false
            }
            is TurnEndedEvent -> {
                running = false
                if (b.outcome == TurnOutcome.Failed) upsert("n:$seq", ChatItem.Notice("n:$seq", "Turn failed${b.error?.let { ": $it" } ?: ""}", NoticeLevel.Error, seq))
                if (b.outcome == TurnOutcome.Interrupted) upsert("n:$seq", ChatItem.Notice("n:$seq", "Stopped", NoticeLevel.Info, seq))
            }
            is AgentStateEvent -> stopped = b.state == AgentRunState.Stopped || b.state == AgentRunState.Crashed
            is NoticeEvent -> upsert("n:$seq", ChatItem.Notice("n:$seq", b.text, b.level, seq))
            is SettledEvent -> {
                settled = true
                running = false
            }
            is ReopenedEvent -> settled = false
            is TitleChangedEvent -> title = b.title
            is ConfigChangedEvent -> if (!b.pending) upsert("n:$seq", ChatItem.Notice("n:$seq", "Now using ${b.config.agent}${b.config.model?.let { " · $it" } ?: ""}", NoticeLevel.Info, seq))
        }
    }

    // Messages the server has not confirmed yet, with their outbox status.
    for (o in outbox) {
        val messageId = when (o.op) {
            "sessions.send" -> o.input.stringField("messageId")
            "sessions.create" -> o.input.stringField("messageId") ?: o.commandId
            else -> null
        } ?: continue
        if (o.lane != sessionId || messageId in seenMessages) continue
        val text = o.input.stringField(if (o.op == "sessions.create") "prompt" else "text") ?: continue
        items += ChatItem.User("u:$messageId", text, o.status, null)
    }

    return SessionView(items, running, stopped && !running, pendingApprovals.isNotEmpty(), settled, title)
}
