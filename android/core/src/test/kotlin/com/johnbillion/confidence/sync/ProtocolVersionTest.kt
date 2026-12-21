package com.johnbillion.confidence.sync

import com.johnbillion.confidence.protocol.PROTOCOL_VERSION
import com.johnbillion.confidence.testing.FakeClock
import com.johnbillion.confidence.testing.FakeServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtocolVersionTest {
    private val clock = FakeClock()
    private val server = FakeServer(clock)
    private val engine = SyncEngine("s", "wss://fake", server, clock, InMemoryOutbox(), InMemoryCache())

    private fun connect() {
        engine.start(NetworkState.Online)
        clock.runDue()
        assertEquals(ConnectionStatus.Connected, engine.connection.status)
    }

    @Test
    fun `a server with the same major version is not newer`() {
        connect()
        assertFalse(engine.serverNewer)
    }

    @Test
    fun `a server with an older major version is not newer`() {
        server.protocol = PROTOCOL_VERSION - 1L
        connect()
        assertFalse(engine.serverNewer)
    }

    @Test
    fun `a server with a newer major version is newer, and the client still connects`() {
        server.protocol = PROTOCOL_VERSION + 1L
        connect()
        assertTrue(engine.serverNewer)
    }

    @Test
    fun `nothing is known before the first welcome`() {
        server.protocol = PROTOCOL_VERSION + 1L
        assertFalse(engine.serverNewer)
    }
}
