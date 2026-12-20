package com.johnbillion.confidence.sync

import com.johnbillion.confidence.testing.FakeClock
import com.johnbillion.confidence.testing.FakeServer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test
import java.util.Base64

class AttachmentsTest {
    private val clock = FakeClock()
    private val server = FakeServer(clock)
    private val outbox = InMemoryOutbox()
    private val files = InMemoryAttachments()
    private val engine = SyncEngine("s", "wss://fake", server, clock, outbox, InMemoryCache(), attachments = files)

    private fun createInput(sessionId: String, vararg ids: String) = buildJsonObject {
        put("sessionId", sessionId)
        put("prompt", "")
        put("messageId", "m-$sessionId")
        putJsonArray("attachments") {
            for (id in ids) add(buildJsonObject { put("id", id); put("name", "$id.txt"); put("mimeType", "text/plain") })
        }
    }

    @Test
    fun `a file queued offline is read and sent when the server is reachable`() {
        engine.start(NetworkState.Offline)
        files.files["f-1"] = "hello".toByteArray()
        val id = engine.submit("sessions.create", createInput("s-1", "f-1"))
        val queued = outbox.get(id)!!
        // The outbox keeps only the reference, never the bytes.
        assertFalse(((queued.input as JsonObject)["attachments"] as JsonArray)[0].let { (it as JsonObject).containsKey("data") })
        val view = buildSessionView(emptyList(), outbox.all("s"), "s-1")
        assertEquals(listOf(AttachedFile("f-1.txt", "text/plain")), (view.items.single() as ChatItem.User).attachments)

        engine.onNetworkChanged(NetworkState.Online)
        clock.runDue()
        assertEquals(OutboxStatus.Sent, outbox.get(id)!!.status)
        val sent = server.received.single { it.op == "sessions.create" }.input as JsonObject
        val data = ((sent["attachments"] as JsonArray)[0] as JsonObject)["data"] as JsonPrimitive
        assertEquals("hello", String(Base64.getDecoder().decode(data.content)))
    }

    @Test
    fun `a file that is gone fails the message instead of sending it without the file`() {
        engine.start(NetworkState.Online)
        clock.runDue()
        val id = engine.submit("sessions.create", createInput("s-2", "missing"))
        clock.runDue()
        val item = outbox.get(id)!!
        assertEquals(OutboxStatus.Failed, item.status)
        assertEquals("attachment_missing", item.error?.code)
        assertNull(server.received.firstOrNull { it.op == "sessions.create" })
    }

    @Test
    fun `sent files show on the message from the server's event`() {
        engine.start(NetworkState.Online)
        clock.runDue()
        files.files["f-3"] = ByteArray(42)
        engine.submit("sessions.create", createInput("s-3", "f-3"))
        engine.subscribe("s-3")
        clock.runDue()
        val view = buildSessionView(engine.cache.events("s", "s-3"), outbox.all("s"), "s-3")
        val user = view.items.filterIsInstance<ChatItem.User>().single()
        assertEquals(listOf(AttachedFile("f-3.txt", "text/plain", 42)), user.attachments)
    }
}
