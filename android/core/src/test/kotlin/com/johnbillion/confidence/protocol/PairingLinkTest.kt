package com.johnbillion.confidence.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PairingLinkTest {
    private fun ok(s: String) = (PairingLink.parse(s) as PairingLink.Result.Ok).link
    private fun bad(s: String?) = PairingLink.parse(s).also { assertTrue("expected bad: $s", it is PairingLink.Result.Bad) }

    @Test
    fun parsesALinkFromTheServer() {
        val link = ok("confidence://pair?v=1&url=https%3A%2F%2Fralph.taile91b83.ts.net%3A7443&name=ralph&id=srv-abc")
        assertEquals(PairingLink("https://ralph.taile91b83.ts.net:7443", "ralph", "srv-abc"), link)
    }

    @Test
    fun dropsTheDefaultPortAndTrailingSlashAndSpaces() {
        assertEquals("https://box.tail1.ts.net", ok("  confidence://pair?url=https://Box.tail1.ts.net:443/&id=srv-1&name=box \n").url)
    }

    @Test
    fun decodesNamesAndFallsBackToTheHost() {
        assertEquals("My box", ok("confidence://pair?url=https%3A%2F%2Fbox.t.ts.net&id=s&name=My+box").name)
        assertEquals("My box", ok("confidence://pair?url=https%3A%2F%2Fbox.t.ts.net&id=s&name=My%20box").name)
        assertEquals("box", ok("confidence://pair?url=https%3A%2F%2Fbox.t.ts.net&id=s").name)
    }

    @Test
    fun rejectsBadLinks() {
        bad(null)
        bad("")
        bad("https://box.t.ts.net")
        bad("box.t.ts.net")
        bad("confidence://other?url=https%3A%2F%2Fbox&id=s")
        bad("confidence://pair?id=s")
        bad("confidence://pair?url=http%3A%2F%2Fbox.t.ts.net&id=s")
        bad("confidence://pair?url=https%3A%2F%2Fbox.t.ts.net%2Fws&id=s")
        bad("confidence://pair?url=https%3A%2F%2Fuser%40box.t.ts.net&id=s")
        bad("confidence://pair?url=https%3A%2F%2Fbox.t.ts.net")
        bad("confidence://pair?url=%zz&id=s")
        bad("not a link at all")
    }

    @Test
    fun webAppUrlKeepsTheOriginOfAnHttpsAddress() {
        assertEquals("https://ralph.taile91b83.ts.net:7443", PairingLink.webAppUrl("https://ralph.taile91b83.ts.net:7443/"))
        assertEquals("https://box.t.ts.net", PairingLink.webAppUrl("  https://Box.t.ts.net:443/session/srv-1/s-1?x=1#y \n"))
        listOf(null, "", "box.t.ts.net", "http://box.t.ts.net", "https://user@box.t.ts.net", "https://", "confidence://pair?url=x&id=s", "not a url")
            .forEach { assertEquals("expected null: $it", null, PairingLink.webAppUrl(it)) }
    }

    @Test
    fun saysWhenTheLinkIsTooNew() {
        val r = bad("confidence://pair?v=2&url=https%3A%2F%2Fbox.t.ts.net&id=s") as PairingLink.Result.Bad
        assertTrue(r.reason.contains("Update the app"))
    }
}
