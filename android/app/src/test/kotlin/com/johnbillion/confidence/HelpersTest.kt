package com.johnbillion.confidence

import com.johnbillion.confidence.ui.daysLeft
import com.johnbillion.confidence.ui.plainTerminalText
import org.junit.Assert.assertEquals
import org.junit.Test

class HelpersTest {
    private val day = 24L * 60 * 60 * 1000

    @Test
    fun serverUrlFromAddress() {
        assertEquals("wss://box.tail1234.ts.net/ws", Hub.serverUrl("box.tail1234.ts.net"))
        assertEquals("wss://box.tail1234.ts.net/ws", Hub.serverUrl("https://box.tail1234.ts.net/"))
        assertEquals("ws://10.0.2.2:7420/ws", Hub.serverUrl("http://10.0.2.2:7420"))
        assertEquals("wss://box/custom", Hub.serverUrl("wss://box/custom"))
    }

    @Test
    fun daysLeftRoundsUp() {
        assertEquals("", daysLeft(null, 0))
        assertEquals("30 days left", daysLeft(30 * day, 0))
        assertEquals("2 days left", daysLeft(day + 1, 0))
        assertEquals("1 day left", daysLeft(day, 0))
        assertEquals("Deleted today", daysLeft(0, 5))
    }

    @Test
    fun terminalTextDropsEscapeCodes() {
        assertEquals("ok\nnext", plainTerminalText("\u001B[32mok\u001B[0m\r\nnext"))
        assertEquals("title gone", plainTerminalText("\u001B]0;tab\u0007title gone"))
    }
}
