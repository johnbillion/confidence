package com.johnbillion.confidence.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SessionLinkTest {
    @Test
    fun parsesALinkFromTheServer() {
        assertEquals(SessionLink("srv-abc", "s-1"), SessionLink.parse("confidence://session?server=srv-abc&id=s-1"))
    }

    @Test
    fun roundTripsIdsThatNeedEncoding() {
        val link = SessionLink("srv-a b", "s/1&x=2")
        assertEquals(link, SessionLink.parse(link.toString()))
    }

    @Test
    fun rejectsOtherLinks() {
        assertNull(SessionLink.parse("confidence://pair?url=https%3A%2F%2Fbox&id=srv"))
        assertNull(SessionLink.parse("confidence://session?server=srv-abc"))
        assertNull(SessionLink.parse("https://session?server=a&id=b"))
        assertNull(SessionLink.parse("not a link"))
        assertNull(SessionLink.parse(null))
    }
}
