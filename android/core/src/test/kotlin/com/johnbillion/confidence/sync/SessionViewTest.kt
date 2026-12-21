package com.johnbillion.confidence.sync

import com.johnbillion.confidence.protocol.ErrorInfo
import com.johnbillion.confidence.protocol.MessageEvent
import com.johnbillion.confidence.protocol.StoredEvent
import com.johnbillion.confidence.protocol.UserMessageEvent
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Test

class SessionViewTest {
    private fun event(seq: Long, at: Long, body: com.johnbillion.confidence.protocol.EventBody) = StoredEvent("s-1", seq, at, body)

    private fun send(messageId: String, status: OutboxStatus, createdAt: Long, order: Long) = OutboxItem(
        commandId = "c-$messageId",
        serverKey = "s",
        lane = "s-1",
        op = "sessions.send",
        input = buildJsonObject {
            put("sessionId", "s-1")
            put("messageId", messageId)
            put("text", messageId)
        },
        status = status,
        createdAt = createdAt,
        order = order,
    )

    @Test
    fun `a failed message stays where it was sent and later messages show below it`() {
        val events = listOf(
            event(1, 100, UserMessageEvent(messageId = "first", text = "first")),
            event(2, 110, MessageEvent(itemId = "a1", text = "reply one")),
            event(3, 300, UserMessageEvent(messageId = "later", text = "later")),
            event(4, 310, MessageEvent(itemId = "a2", text = "reply two")),
        )
        val outbox = listOf(
            send("broken", OutboxStatus.Failed, createdAt = 200, order = 1),
            send("waiting", OutboxStatus.Queued, createdAt = 400, order = 2),
        )
        val keys = buildSessionView(events, outbox, "s-1").items.map { it.key }
        assertEquals(listOf("u:first", "a:a1", "u:broken", "u:later", "a:a2", "u:waiting"), keys)
    }

    @Test
    fun `a failed message carries the server's reason`() {
        val failed = send("bad", OutboxStatus.Failed, createdAt = 1, order = 1).copy(error = ErrorInfo("invalid_input", "The message is empty"))
        val user = buildSessionView(emptyList(), listOf(failed), "s-1").items.single() as ChatItem.User
        assertEquals("The message is empty", user.error)
    }

    @Test
    fun `the previous message is the latest one sent, queued ones included`() {
        val events = listOf(
            event(1, 100, UserMessageEvent(messageId = "first", text = "first")),
            event(2, 110, MessageEvent(itemId = "a1", text = "reply one")),
        )
        assertEquals("first", buildSessionView(events, emptyList(), "s-1").previousMessage())
        val queued = listOf(send("waiting", OutboxStatus.Queued, createdAt = 400, order = 1))
        assertEquals("waiting", buildSessionView(events, queued, "s-1").previousMessage())
        val filesOnly = events + event(3, 200, UserMessageEvent(messageId = "files", text = ""))
        assertEquals("first", buildSessionView(filesOnly, emptyList(), "s-1").previousMessage())
        assertEquals(null, buildSessionView(listOf(events[1]), emptyList(), "s-1").previousMessage())
    }

    @Test
    fun `a failed message from before any event goes first`() {
        val events = listOf(event(1, 500, MessageEvent(itemId = "a1", text = "hi")))
        val outbox = listOf(send("early", OutboxStatus.Failed, createdAt = 100, order = 1))
        assertEquals(listOf("u:early", "a:a1"), buildSessionView(events, outbox, "s-1").items.map { it.key })
    }
}
