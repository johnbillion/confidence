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
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

/** What the session screen shows, built from cached events plus queued outbox items. */
sealed interface ChatItem {
    val key: String
    /** The event sequence this item ends at; used to fork from it. Null for local, unsent items. */
    val sequence: Long?

    data class User(
        override val key: String,
        val text: String,
        val status: OutboxStatus,
        override val sequence: Long?,
        val delivery: String? = null,
        val attachments: List<AttachedFile> = emptyList(),
        /** Why the server refused it, for a failed message. */
        val error: String? = null,
    ) : ChatItem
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
        val answers: Map<String, String>? = null,
    ) : ChatItem
    data class Notice(override val key: String, val text: String, val level: NoticeLevel, override val sequence: Long) : ChatItem
}

/** A file shown on a message. [size] is unknown for a message still in the outbox. */
data class AttachedFile(val name: String, val mimeType: String, val size: Long? = null)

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

    // (event time, item count after it): where a failed message goes back in the chat.
    val sizeAfter = mutableListOf<Pair<Long, Int>>()

    for (e in events) {
        val seq = e.sequence
        when (val b = e.body) {
            is UserMessageEvent -> {
                seenMessages += b.messageId
                val files = b.attachments.orEmpty().map { AttachedFile(it.name, it.mimeType, it.size) }
                upsert("u:${b.messageId}", ChatItem.User("u:${b.messageId}", b.text, OutboxStatus.Sent, seq, b.delivery, files))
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
                if (prev != null) upsert(prev.key, prev.copy(resolvedWith = b.optionId, answers = b.answers))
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
        sizeAfter += e.at to items.size
    }

    // Messages the server has not confirmed yet, with their outbox status. Queued and sending ones
    // go at the end; a failed one stays where it was sent, so later replies show below it. Event
    // times are the server's clock, so a skewed phone clock can move it a little.
    val failed = mutableListOf<Pair<Int, ChatItem>>()
    for (o in outbox) {
        val messageId = when (o.op) {
            "sessions.send" -> o.input.stringField("messageId")
            // A scheduled start sends nothing yet; the session's schedule card shows the prompt.
            "sessions.create" -> if ((o.input as? JsonObject)?.containsKey("schedule") == true) null else o.input.stringField("messageId") ?: o.commandId
            else -> null
        } ?: continue
        if (o.lane != sessionId || messageId in seenMessages) continue
        val text = o.input.stringField(if (o.op == "sessions.create") "prompt" else "text") ?: continue
        val files = ((o.input as? JsonObject)?.get("attachments") as? JsonArray).orEmpty().mapNotNull { a ->
            val name = a.stringField("name") ?: return@mapNotNull null
            AttachedFile(name, a.stringField("mimeType") ?: "application/octet-stream")
        }
        val error = o.error?.message?.takeIf { o.status == OutboxStatus.Failed && it.isNotBlank() }
        val item = ChatItem.User("u:$messageId", text, o.status, null, attachments = files, error = error)
        if (o.status == OutboxStatus.Failed) {
            failed += (sizeAfter.lastOrNull { it.first <= o.createdAt }?.second ?: 0) to item
        } else {
            items += item
        }
    }
    // Inserted from the end so earlier positions stay valid; equal positions keep outbox order.
    failed.withIndex().sortedWith(compareByDescending<IndexedValue<Pair<Int, ChatItem>>> { it.value.first }.thenByDescending { it.index })
        .forEach { (_, p) -> items.add(p.first, p.second) }

    return SessionView(items, running, stopped && !running, pendingApprovals.isNotEmpty(), settled, title)
}

/** The text of the latest message the user sent, queued ones included, for the Up key in an empty message box. */
fun SessionView.previousMessage(): String? = items.filterIsInstance<ChatItem.User>().lastOrNull { it.text.isNotEmpty() }?.text
