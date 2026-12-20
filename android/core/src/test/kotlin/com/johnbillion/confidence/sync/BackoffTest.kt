package com.johnbillion.confidence.sync

import com.johnbillion.confidence.testing.FakeClock
import com.johnbillion.confidence.testing.FakeServer
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.random.Random

class BackoffTest {
    private fun engine(seed: Int): SyncEngine {
        val clock = FakeClock()
        return SyncEngine("s", "wss://fake", FakeServer(clock), clock, InMemoryOutbox(), InMemoryCache(), Random(seed))
    }

    @Test
    fun jitterStaysBetweenHalfAndFullDelay() {
        val e = engine(1)
        for (n in 1..12) {
            val full = minOf(30_000L, 1_000L shl (n - 1))
            val seen = (1..200).map { e.backoffDelay(n) }
            assertTrue("attempt $n: $seen", seen.all { it in full / 2..full })
            assertTrue("attempt $n is not jittered", seen.toSet().size > 1)
        }
    }

    @Test
    fun backgroundCapIsFiveMinutes() {
        val e = engine(2)
        e.onForeground(false)
        val seen = (1..200).map { e.backoffDelay(30) }
        assertTrue(seen.all { it in 150_000L..300_000L })
    }
}
