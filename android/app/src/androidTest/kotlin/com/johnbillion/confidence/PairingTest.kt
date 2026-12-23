package com.johnbillion.confidence

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.johnbillion.confidence.sync.NetworkState
import com.johnbillion.confidence.ui.QrScanner
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** A camera that "sees" [code] when the test taps it. */
class FakeScanner(var code: String) : QrScanner {
    override val needsCameraPermission = false

    @Composable
    override fun Camera(onText: (String) -> Unit, modifier: Modifier) {
        Button(onClick = { onText(code) }, modifier = modifier.testTag("fake-camera")) { Text("Fake camera") }
    }

    override suspend fun decodeImage(context: Context, uri: Uri): String? = code
}

@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class PairingTest {
    @get:Rule
    val compose = createEmptyComposeRule()

    private val link = "confidence://pair?v=1&url=https%3A%2F%2Fralph.tail1234.ts.net%3A7443&name=ralph&id=srv-test"

    private fun TestGraph.paired() = graph.hub.state.value.servers.map { Triple(it.key, it.url, it.name) }

    @Test
    fun firstRunAsksToPairNotForAnAddress() {
        val t = TestGraph(NetworkState.Online, addServer = false)
        t.launch().use {
            compose.waitUntilAtLeastOneExists(hasTestTag("scan"), 5_000)
            compose.onNodeWithTag("choose-image").assertExists()
            compose.onNodeWithTag("paste-link").assertExists()
            compose.onNodeWithTag("server-address").assertDoesNotExist()
            // Typing an address is still possible, from the menu.
            compose.onNodeWithTag("pair-menu").performClick()
            compose.onNodeWithTag("manual-entry").performClick()
            compose.onNodeWithTag("server-address").assertExists()
        }
    }

    @Test
    fun scanningAPairingCodePairs() {
        val scanner = FakeScanner("mailto:someone@example.com")
        val t = TestGraph(NetworkState.Online, addServer = false, scanner = scanner)
        t.launch().use {
            compose.waitUntilAtLeastOneExists(hasTestTag("scan"), 5_000)
            compose.onNodeWithTag("scan").performClick()
            compose.onNodeWithTag("fake-camera").performClick()
            compose.onNodeWithTag("pair-error").assertExists()
            assertEquals(emptyList<Any>(), t.paired())

            scanner.code = link
            compose.onNodeWithTag("fake-camera").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("new-session"), 5_000)
            // The name then comes from the server's welcome, so only the id and address are checked.
            assertEquals(listOf("srv-test" to "wss://ralph.tail1234.ts.net:7443/ws"), t.paired().map { it.first to it.second })
        }
    }

    @Test
    fun pastingABadLinkSaysWhyAndAGoodOnePairs() {
        val t = TestGraph(NetworkState.Online, addServer = false)
        t.launch().use {
            compose.waitUntilAtLeastOneExists(hasTestTag("paste-link"), 5_000)
            compose.onNodeWithTag("paste-link").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("link-input"), 5_000)
            compose.onNodeWithTag("link-input").performTextInput("ralph.tail1234.ts.net")
            compose.onNodeWithTag("pair").performClick()
            compose.onNodeWithText("isn't a Confidence pairing link", substring = true).assertExists()

            compose.onNodeWithTag("link-input").performTextReplacement(link)
            compose.onNodeWithTag("pair").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("new-session"), 5_000)
            assertEquals("srv-test", t.paired().single().first)
        }
    }

    @Test
    fun pastingAWebAppAddressPairsWithTheServersOwnId() {
        val t = TestGraph(NetworkState.Online, addServer = false)
        t.launch().use {
            compose.waitUntilAtLeastOneExists(hasTestTag("paste-link"), 5_000)
            compose.onNodeWithTag("paste-link").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("link-input"), 5_000)
            compose.onNodeWithTag("link-input").performTextInput("https://Ralph.tail1234.ts.net:7443/session/fake/s-1")
            compose.onNodeWithTag("pair").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("new-session"), 5_000)
            assertEquals(listOf("fake" to "wss://ralph.tail1234.ts.net:7443/ws"), t.paired().map { it.first to it.second })
        }
    }

    @Test
    fun openingALinkAsksFirstThenPairsWithoutDuplicates() {
        val t = TestGraph(NetworkState.Online)
        t.launch(Intent(Intent.ACTION_VIEW, Uri.parse(link))).use {
            compose.waitUntilAtLeastOneExists(hasTestTag("pair-yes"), 5_000)
            compose.onNodeWithText("Pair with ralph?").assertExists()
            compose.onNodeWithTag("pair-yes").performClick()
            t.waitFor("Not paired") { t.paired().size == 2 }
            assertEquals("srv-test", t.graph.hub.state.value.current?.key)

            // Opening the link again, after the server moved to 443, updates it instead of adding it twice.
            it.onActivity { a -> a.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link.replace("%3A7443", ""))).setClass(a, MainActivity::class.java)) }
            compose.waitUntilAtLeastOneExists(hasTestTag("pair-yes"), 5_000)
            compose.onNodeWithTag("pair-yes").performClick()
            t.waitFor("Not updated") { t.paired().any { p -> p.second == "wss://ralph.tail1234.ts.net/ws" } }
            assertEquals(2, t.paired().size)
        }
    }

    @Test
    fun cancellingALinkChangesNothing() {
        val t = TestGraph(NetworkState.Online)
        t.launch(Intent(Intent.ACTION_VIEW, Uri.parse(link))).use {
            compose.waitUntilAtLeastOneExists(hasTestTag("pair-no"), 5_000)
            compose.onNodeWithTag("pair-no").performClick()
            compose.waitUntilDoesNotExist(hasTestTag("pair-no"), 5_000)
            assertEquals(1, t.paired().size)
        }
    }
}
