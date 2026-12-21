package com.johnbillion.confidence.sync

import com.johnbillion.confidence.testing.FakeClock
import com.johnbillion.confidence.testing.FakeServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ForegroundTest {
    private val clock = FakeClock()
    private val server = FakeServer(clock)
    private var sockets = 0
    private val counting = object : Transport {
        override fun connect(url: String, listener: TransportListener): Socket {
            sockets++
            return server.connect(url, listener)
        }
    }
    private val engine = SyncEngine("s", "wss://fake", counting, clock, InMemoryOutbox(), InMemoryCache())

    @Test
    fun `a quick background and foreground while a probe is running opens no third socket`() {
        engine.start(NetworkState.Online)
        clock.runDue()
        assertEquals(ConnectionStatus.Connected, engine.connection.status)
        val before = sockets

        engine.onForeground(false)
        engine.onForeground(true)
        engine.onForeground(false)
        engine.onForeground(true)
        assertEquals(before + 1, sockets)

        clock.advance(2_000)
        assertTrue(engine.isConnected)
        assertEquals(1, server.connections.size)
    }
}
