package com.johnbillion.confidence

import com.johnbillion.confidence.ui.autolinks
import org.junit.Assert.assertEquals
import org.junit.Test

class AutolinkTest {
    @Test
    fun linksBareUrlsAndLeavesTheRest() {
        assertEquals(
            listOf("See " to null, "https://example.com/a?b=1" to "https://example.com/a?b=1", " now" to null),
            autolinks("See https://example.com/a?b=1 now"),
        )
    }

    @Test
    fun wwwUrlsGetHttps() {
        assertEquals(listOf("www.example.com" to "https://www.example.com"), autolinks("www.example.com"))
    }

    @Test
    fun trailingPunctuationIsNotPartOfTheUrl() {
        assertEquals(
            listOf("Go to " to null, "http://x.io/path" to "http://x.io/path", "." to null),
            autolinks("Go to http://x.io/path."),
        )
        assertEquals(
            listOf("(" to null, "https://x.io/a" to "https://x.io/a", ")," to null),
            autolinks("(https://x.io/a),"),
        )
        assertEquals(
            listOf("https://en.wikipedia.org/wiki/A_(b)" to "https://en.wikipedia.org/wiki/A_(b)"),
            autolinks("https://en.wikipedia.org/wiki/A_(b)"),
        )
    }

    @Test
    fun textWithoutUrlsIsOnePlainRun() {
        assertEquals(listOf("no links: http:// or www." to null), autolinks("no links: http:// or www."))
    }
}
