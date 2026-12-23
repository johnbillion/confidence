package com.johnbillion.confidence

import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
import androidx.test.platform.app.InstrumentationRegistry
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performFirstLinkClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.test.swipeLeft
import androidx.compose.ui.test.swipeRight
import androidx.compose.ui.test.swipeUp
import com.johnbillion.confidence.protocol.ApprovalKind
import com.johnbillion.confidence.protocol.ApprovalOption
import com.johnbillion.confidence.protocol.ApprovalOptionKind
import com.johnbillion.confidence.protocol.ApprovalRequestedEvent
import com.johnbillion.confidence.protocol.EventBody
import com.johnbillion.confidence.protocol.Question
import com.johnbillion.confidence.protocol.MessageEvent
import com.johnbillion.confidence.protocol.Project
import com.johnbillion.confidence.protocol.ProjectIconInfo
import com.johnbillion.confidence.protocol.ProjectKind
import com.johnbillion.confidence.protocol.ToolCallEvent
import com.johnbillion.confidence.protocol.TurnEndedEvent
import com.johnbillion.confidence.protocol.TurnOutcome
import com.johnbillion.confidence.protocol.TurnStartedEvent
import com.johnbillion.confidence.protocol.UserMessageEvent
import androidx.compose.ui.test.getBoundsInRoot
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.johnbillion.confidence.protocol.OperationKind
import com.johnbillion.confidence.protocol.Operations
import com.johnbillion.confidence.protocol.PROTOCOL_VERSION
import com.johnbillion.confidence.protocol.SessionStatus
import com.johnbillion.confidence.sync.NetworkState
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.Base64

/** End-to-end flows on the emulator: real UI, Room and sync engine against the fake server. */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class FlowsTest {
    @get:Rule
    val compose = createEmptyComposeRule()

    private fun startSession(prompt: String) {
        compose.waitUntilAtLeastOneExists(hasTestTag("new-session"), 10_000)
        compose.onNodeWithTag("new-session").performClick()
        compose.onNodeWithTag("message-input").performTextInput(prompt)
        compose.onNodeWithTag("send").performClick()
    }

    @Test
    fun startASessionOfflineThenReconnect() {
        val t = TestGraph(NetworkState.Offline)
        t.launch().use {
            startSession("hello from the train")
            compose.waitUntilAtLeastOneExists(hasText("hello from the train"), 5_000)
            compose.onNodeWithTag("message-status").assertExists()
            compose.onNodeWithText("Queued").assertExists()
            compose.waitUntilAtLeastOneExists(hasText("No network", substring = true), 5_000)
            // Starting a session is a create: it can be deleted later, so there is no Undo.
            compose.onNodeWithText("Undo").assertDoesNotExist()
            assertTrue(t.onServer { received.isEmpty() })

            t.network.state.value = NetworkState.Online
            compose.waitUntilAtLeastOneExists(hasText("You said: hello from the train"), 10_000)
            compose.waitUntilDoesNotExist(hasTestTag("message-status"), 5_000)
            val changes = t.onServer { ran.map { it.op }.filter { it.startsWith("sessions.") && Operations.all[it]?.kind != OperationKind.Read } }
            assertEquals(listOf("sessions.create"), changes)
        }
    }

    @Test
    fun anUnsentNewSessionIsKeptAsADraft() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            compose.waitUntilAtLeastOneExists(hasTestTag("new-session"), 10_000)
            compose.onNodeWithTag("new-session").performClick()
            compose.onNodeWithTag("message-input").performTextInput("half a thought")
            compose.onNodeWithContentDescription("Back").performClick()
            compose.waitUntilAtLeastOneExists(hasText("Draft", substring = true), 5_000)
            compose.onNodeWithText("half a thought").performClick()
            compose.onNodeWithTag("message-input").assertTextEquals("half a thought")
            compose.onNodeWithTag("send").performClick()
            compose.waitUntilAtLeastOneExists(hasText("You said: half a thought"), 10_000)
            compose.onNodeWithContentDescription("Back").performClick()
            compose.waitUntilAtLeastOneExists(hasText("Unsettled", substring = true), 5_000)
            compose.onNodeWithText("Draft", substring = true).assertDoesNotExist()
            assertEquals(1, t.onServer { sessions.size })
        }
    }

    @Test
    fun anUnsentMessageIsPutBack() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("first")
            compose.waitUntilAtLeastOneExists(hasText("You said: first"), 10_000)
            compose.onNodeWithTag("message-input").performTextInput("second, not sent")
            compose.onNodeWithContentDescription("Back").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("session-row"), 5_000)
            compose.onNodeWithTag("session-row").performClick()
            compose.waitUntilAtLeastOneExists(hasText("You said: first"), 10_000)
            compose.onNodeWithTag("message-input").assertTextEquals("second, not sent")
        }
    }

    @Test
    fun anAttachedFileIsKeptInTheDraftAndSentWithTheMessage() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("first")
            compose.waitUntilAtLeastOneExists(hasText("You said: first"), 10_000)
            compose.onNodeWithContentDescription("Back").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("session-row"), 5_000)

            // The picker and paste both end in an import; the draft then holds the file.
            val source = File(t.app.cacheDir, "notes.txt").apply { writeText("hello") }
            val file = t.graph.hub.attachments.import(t.app.contentResolver, Uri.fromFile(source))
            val server = t.graph.hub.state.value.current!!
            val sessionId = server.sessions.first().id
            t.graph.hub.saveMessageDraft(server.key, sessionId, "", listOf(file))
            t.waitFor("The draft was not saved") { t.graph.hub.state.value.prefs.containsKey(Hub.messageDraftFilesKey(server.key, sessionId)) }

            compose.onNodeWithTag("session-row").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("draft-attachment"), 5_000)
            compose.onNodeWithTag("send").assertIsEnabled().performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("message-attachment"), 10_000)
            compose.onNodeWithTag("draft-attachment").assertDoesNotExist()
            val sent = t.onServer { received.last { it.op == "sessions.send" }.input.jsonObject }
            val data = sent["attachments"]!!.jsonArray[0].jsonObject["data"]!!.jsonPrimitive.content
            assertEquals("hello", String(Base64.getDecoder().decode(data)))
        }
    }

    @Test
    fun tailscaleDownSaysSoAndOffersTheTailscaleApp() {
        val t = TestGraph(NetworkState.NoVpn)
        t.launch().use {
            compose.waitUntilAtLeastOneExists(hasText("Tailscale is off", substring = true), 5_000)
            compose.onNodeWithText("Open Tailscale").assertExists()
        }
    }

    @Test
    fun aServerWithANewerApiVersionShowsAWarning() {
        val t = TestGraph(NetworkState.Offline)
        t.onServer { protocol = PROTOCOL_VERSION + 1L }
        t.launch().use {
            compose.waitUntilAtLeastOneExists(hasTestTag("new-session"), 10_000)
            compose.onNodeWithTag("version-banner").assertDoesNotExist()
            t.network.state.value = NetworkState.Online
            compose.waitUntilAtLeastOneExists(hasTestTag("version-banner"), 10_000)
        }
    }

    @Test
    fun aServerWithTheSameApiVersionShowsNoWarning() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            t.waitFor("Did not connect") { t.graph.hub.state.value.current?.connected == true }
            compose.waitUntilAtLeastOneExists(hasTestTag("new-session"), 10_000)
            compose.onNodeWithTag("version-banner").assertDoesNotExist()
        }
    }

    @Test
    fun answerAnApproval() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("approve: rm -rf build")
            compose.waitUntilAtLeastOneExists(hasTestTag("option-allow"), 10_000)
            compose.onNodeWithText("rm -rf build").assertExists()
            compose.onNodeWithTag("option-allow").performClick()
            compose.waitUntilAtLeastOneExists(hasText("Approved"), 10_000)
            compose.waitUntilAtLeastOneExists(hasText("Answered: Allow"), 5_000)
            assertTrue(t.onServer { ran.any { it.op == "approvals.answer" && it.input.toString().contains("\"allow\"") } })
        }
    }

    @Test
    fun severalQuestionsAreShownOneAtATimeAndOneTakesMoreThanOneChoice() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("hi")
            compose.waitUntilAtLeastOneExists(hasText("You said: hi"), 10_000)
            val sessionId = t.onServer { sessions.keys.single() }
            agentSends(
                t,
                sessionId,
                ApprovalRequestedEvent(
                    requestId = "q-1",
                    kind = ApprovalKind.Question,
                    title = "The agent has some questions",
                    options = listOf(ApprovalOption("answer", "Send", ApprovalOptionKind.Allow), ApprovalOption("skip", "Skip", ApprovalOptionKind.Deny)),
                    questions = listOf(
                        Question(id = "db", prompt = "Which database?", header = "Database", choices = listOf("SQLite", "Postgres")),
                        Question(id = "features", prompt = "Which features?", header = "Features", choices = listOf("Search", "Export", "Sync"), multiSelect = true),
                    ),
                ),
            )
            compose.onNodeWithText("1 of 2").assertExists()
            compose.onNodeWithText("Which database?").assertIsDisplayed()
            compose.onNodeWithTag("choice-db-SQLite").performClick()
            // Picking the only choice moves on to the next question.
            compose.waitUntil(5_000) { shown("2 of 2") && shown("Which features?") }
            // Send stays off until every question has an answer.
            compose.onNodeWithTag("option-answer").assertIsNotEnabled()
            compose.onNodeWithTag("choice-features-Sync").performClick()
            compose.onNodeWithTag("choice-features-Search").performClick()
            compose.onNodeWithTag("option-answer").performClick()
            compose.waitUntil(10_000) {
                t.onServer { ran.any { it.op == "approvals.answer" } }
            }
            val answers = t.onServer { ran.single { it.op == "approvals.answer" }.input.jsonObject["answers"]!!.jsonObject }
            assertEquals("SQLite", answers["db"]!!.jsonPrimitive.content)
            assertEquals("Search, Sync", answers["features"]!!.jsonPrimitive.content)
        }
    }

    @Test
    fun settleASession() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("tidy up")
            compose.waitUntilAtLeastOneExists(hasText("You said: tidy up"), 10_000)
            compose.onNodeWithTag("session-menu").performClick()
            compose.onNodeWithTag("settle").performClick()
            compose.waitUntil(10_000) { t.onServer { sessions.values.single().status } == SessionStatus.Settled }
            compose.waitUntilAtLeastOneExists(hasTestTag("new-session"), 5_000)
            compose.onNodeWithTag("session-menu").assertDoesNotExist()
        }
    }

    /** Starts a session whose agent stops to ask for approval, so it is still mid-turn. */
    private fun workingSession(t: TestGraph, prompt: String) {
        startSession("approve: $prompt")
        compose.waitUntilAtLeastOneExists(hasTestTag("option-allow"), 10_000)
        compose.waitUntil(10_000) { t.onServer { sessions.values.single().status } == SessionStatus.Waiting }
        t.onServer { announceChanged("sessions") }
        compose.waitUntilAtLeastOneExists(hasText("Waiting for you", substring = true), 10_000)
    }

    @Test
    fun settlingAWorkingSessionFromItsMenuAsksFirst() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            workingSession(t, "ls")
            compose.onNodeWithTag("session-menu").performClick()
            compose.onNodeWithTag("settle").performClick()
            compose.waitUntilAtLeastOneExists(hasText("The agent is waiting for your answer. Settling the session stops it."), 5_000)
            compose.onNodeWithTag("settle-confirm-no").performClick()
            compose.waitUntilDoesNotExist(hasTestTag("settle-confirm-no"), 5_000)
            assertTrue(t.onServer { ran.none { it.op == "sessions.settle" } })
            compose.onNodeWithTag("session-menu").assertExists()

            compose.onNodeWithTag("session-menu").performClick()
            compose.onNodeWithTag("settle").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("settle-confirm-yes"), 5_000)
            compose.onNodeWithTag("settle-confirm-yes").performClick()
            compose.waitUntil(10_000) { t.onServer { sessions.values.single().status } == SessionStatus.Settled }
        }
    }

    @Test
    fun swipingAWorkingSessionToSettleItAsksFirst() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            workingSession(t, "ls")
            compose.onNodeWithContentDescription("Back").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("session-swipe"), 5_000)

            compose.onNodeWithTag("session-swipe").performTouchInput { swipeRight() }
            compose.waitUntilAtLeastOneExists(hasTestTag("settle-confirm-no"), 5_000)
            compose.onNodeWithTag("settle-confirm-no").performClick()
            compose.waitUntilDoesNotExist(hasTestTag("settle-confirm-no"), 5_000)
            assertTrue(t.onServer { ran.none { it.op == "sessions.settle" } })
            compose.onNodeWithTag("session-swipe").assertIsDisplayed()

            compose.onNodeWithTag("session-swipe").performTouchInput { swipeRight() }
            compose.waitUntilAtLeastOneExists(hasTestTag("settle-confirm-yes"), 5_000)
            compose.onNodeWithTag("settle-confirm-yes").performClick()
            compose.waitUntilDoesNotExist(hasTestTag("session-swipe"), 10_000)
            assertEquals(SessionStatus.Settled, t.onServer { sessions.values.single().status })
        }
    }

    @Test
    fun newSessionFromASessionsMenuKeepsItsProject() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("first one")
            compose.waitUntilAtLeastOneExists(hasText("You said: first one"), 10_000)
            compose.onNodeWithTag("session-menu").performClick()
            compose.onNodeWithTag("new-session-here").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("project-picker"), 5_000)
            compose.onNodeWithTag("project-picker").assertTextEquals("No project")
            compose.onNodeWithTag("message-input").assertTextEquals("")
        }
    }

    /** Sends [body] from the server and waits until the app has it and has settled. */
    private fun agentSends(t: TestGraph, sessionId: String, body: EventBody) {
        t.onServer { emit(sessionId, body) }
        compose.waitUntil(10_000) { t.graph.hub.state.value.current!!.events[sessionId].orEmpty().any { it.body == body } }
        compose.waitForIdle()
    }

    private fun longMessage(name: String) = MessageEvent(itemId = name, text = (1..80).joinToString("\n") { "$name line $it" })

    private fun tool(title: String) = ToolCallEvent(itemId = title, name = "Bash", title = title)

    /** Lazy rows off screen don't exist at all, so "not shown" covers both. */
    private fun shown(text: String): Boolean =
        compose.onAllNodes(hasText(text, substring = true)).fetchSemanticsNodes().isNotEmpty() &&
            runCatching { compose.onNodeWithText(text, substring = true).assertIsDisplayed() }.isSuccess

    @Test
    fun whileATurnRunsTheChatFollowsTheBottom() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("do lots")
            compose.waitUntilAtLeastOneExists(hasText("You said: do lots"), 10_000)
            val id = t.graph.hub.state.value.current!!.sessions.single().id
            agentSends(t, id, TurnStartedEvent(turnId = "t2"))
            agentSends(t, id, MessageEvent(itemId = "short", text = "On it"))
            repeat(30) { agentSends(t, id, tool("tool $it")) }
            assertTrue(shown("tool 29"))
            agentSends(t, id, longMessage("middle"))
            assertTrue(shown("middle line 80"))
            agentSends(t, id, tool("tool after the long message"))
            assertTrue(shown("tool after the long message"))
            compose.onNodeWithTag("jump-to-bottom").assertDoesNotExist()
        }
    }

    @Test
    fun aLongFinalMessageIsShownFromItsTopWhenTheTurnEnds() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("tell me a lot")
            compose.waitUntilAtLeastOneExists(hasText("You said: tell me a lot"), 10_000)
            val id = t.graph.hub.state.value.current!!.sessions.single().id
            agentSends(t, id, TurnStartedEvent(turnId = "t2"))
            agentSends(t, id, longMessage("reply"))
            assertTrue(shown("reply line 80"))
            compose.onNodeWithTag("jump-to-bottom").assertDoesNotExist()

            agentSends(t, id, TurnEndedEvent(turnId = "t2", outcome = TurnOutcome.Completed))
            val top = compose.onNodeWithText("reply line 1", substring = true).getBoundsInRoot().top
            // The row's own padding sits above the text.
            assertEquals(compose.onNodeWithTag("chat").getBoundsInRoot().top.value + 4f, top.value, 1f)
            compose.onNodeWithTag("jump-to-bottom").assertIsDisplayed()
        }
    }

    @Test
    fun aShortMessageFollowedByManyToolCallsKeepsFollowing() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("do lots")
            compose.waitUntilAtLeastOneExists(hasText("You said: do lots"), 10_000)
            val id = t.graph.hub.state.value.current!!.sessions.single().id
            agentSends(t, id, MessageEvent(itemId = "short", text = "On it"))
            repeat(30) { agentSends(t, id, tool("tool $it")) }
            assertTrue(shown("tool 29"))
            compose.onNodeWithTag("jump-to-bottom").assertDoesNotExist()
        }
    }

    @Test
    fun scrollingUpPausesFollowingUntilBackAtTheBottom() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("first")
            compose.waitUntilAtLeastOneExists(hasText("You said: first"), 10_000)
            val id = t.graph.hub.state.value.current!!.sessions.single().id
            compose.onNodeWithTag("jump-to-bottom").assertDoesNotExist()
            agentSends(t, id, longMessage("one"))
            assertTrue(shown("one line 80"))
            compose.onNodeWithTag("jump-to-bottom").assertDoesNotExist()

            // At the bottom, new content is followed.
            agentSends(t, id, tool("tool a"))
            assertTrue(shown("tool a"))

            // Scrolled up, it is not, even when the agent starts a new message.
            compose.onNodeWithTag("chat").performTouchInput { swipeDown() }
            compose.waitForIdle()
            agentSends(t, id, MessageEvent(itemId = "b", text = "message b"))
            agentSends(t, id, tool("tool c"))
            assertFalse(shown("tool c"))
            compose.onNodeWithTag("jump-to-bottom").assertIsDisplayed()

            // Back at the bottom, it follows again.
            compose.onNodeWithTag("chat").performTouchInput { repeat(8) { swipeUp() } }
            compose.waitUntilDoesNotExist(hasTestTag("jump-to-bottom"), 5_000)
            agentSends(t, id, tool("tool d"))
            assertTrue(shown("tool d"))
        }
    }

    @Test
    fun repliesAreRenderedAsMarkdown() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("format it")
            compose.waitUntilAtLeastOneExists(hasText("You said: format it"), 10_000)
            val id = t.graph.hub.state.value.current!!.sessions.single().id
            t.onServer { emit(id, MessageEvent(itemId = "md", text = "# Title\n\nSome **bold** and `code`.\n\n- first\n- second\n\n```\nval x = 1\n```")) }
            compose.waitUntilAtLeastOneExists(hasText("Some bold and code."), 10_000)
            compose.onNodeWithText("Title").assertExists()
            compose.onNodeWithText("first").assertExists()
            compose.onNodeWithText("val x = 1").assertExists()
            compose.onNodeWithText("**", substring = true).assertDoesNotExist()
        }
    }

    @Test
    fun aMessagesCopyButtonCopiesItsText() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use { scenario ->
            startSession("copy me")
            compose.waitUntilAtLeastOneExists(hasText("You said: copy me"), 10_000)
            compose.onAllNodes(hasTestTag("copy-message"))[1].performClick()
            var copied: String? = null
            // The system's copy overlay takes focus, and an app without focus may not read the clipboard.
            val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
            automation.adoptShellPermissionIdentity("android.permission.READ_CLIPBOARD_IN_BACKGROUND")
            try {
                compose.waitUntil(5_000) {
                    scenario.onActivity { a -> copied = a.getSystemService(ClipboardManager::class.java).primaryClip?.getItemAt(0)?.text?.toString() }
                    copied != null
                }
            } finally {
                automation.dropShellPermissionIdentity()
            }
            assertEquals("You said: copy me", copied)
        }
    }

    @Test
    fun aSessionLinkOpensTheSession() {
        val t = TestGraph(NetworkState.Online)
        var link: String? = null
        t.launch().use { scenario ->
            startSession("link to me")
            compose.waitUntilAtLeastOneExists(hasText("You said: link to me"), 10_000)
            compose.onNodeWithTag("session-menu").performClick()
            compose.onNodeWithTag("copy-link").performClick()
            val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
            automation.adoptShellPermissionIdentity("android.permission.READ_CLIPBOARD_IN_BACKGROUND")
            try {
                compose.waitUntil(5_000) {
                    scenario.onActivity { a -> link = a.getSystemService(ClipboardManager::class.java).primaryClip?.getItemAt(0)?.text?.toString() }
                    link?.startsWith("confidence://session?") == true
                }
            } finally {
                automation.dropShellPermissionIdentity()
            }
        }
        val id = t.graph.hub.state.value.current!!.sessions.single().id
        assertTrue(link!!.endsWith("&id=$id"))

        t.launch(Intent(Intent.ACTION_VIEW, Uri.parse(link))).use {
            compose.waitUntilAtLeastOneExists(hasText("You said: link to me"), 10_000)
            compose.onNodeWithTag("message-input").assertExists()
        }
    }

    @Test
    fun aProjectsIconShowsNextToItsName() {
        // Offline until the project is on the server, so the first project list has it.
        val t = TestGraph(NetworkState.Offline)
        File(t.app.filesDir, "project-icons").deleteRecursively()
        // A 1×1 PNG.
        val png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="
        t.onServer {
            projects["p-icon"] = Project(id = "p-icon", name = "Iconic", path = "/code/iconic", kind = ProjectKind.Project, createdAt = 1, icon = ProjectIconInfo(hash = "h1", mimeType = "image/png"))
            iconData["p-icon"] = png
        }
        t.network.state.value = NetworkState.Online
        t.launch().use {
            compose.waitUntilAtLeastOneExists(hasText("Iconic"), 10_000)
            compose.waitUntil(10_000) { t.onServer { ran.any { it.op == "projects.icon" } } }
            assertEquals("h1", t.graph.hub.state.value.current!!.projects.first { it.id == "p-icon" }.icon?.hash)
            // The row merges its children's semantics.
            compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("project-icon"), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() }
            assertEquals(1, t.onServer { ran.count { it.op == "projects.icon" } })
        }
    }

    @Test
    fun swipeASessionToSettleIt() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("swipe me")
            compose.waitUntilAtLeastOneExists(hasText("You said: swipe me"), 10_000)
            compose.onNodeWithContentDescription("Back").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("session-swipe"), 5_000)

            compose.onNodeWithTag("session-swipe").performTouchInput { swipeLeft() }
            compose.waitForIdle()
            assertTrue(t.onServer { ran.none { it.op == "sessions.settle" } })

            compose.onNodeWithTag("session-swipe").performTouchInput { swipeRight() }
            compose.waitUntilDoesNotExist(hasTestTag("session-swipe"), 10_000)
            assertEquals(SessionStatus.Settled, t.onServer { sessions.values.single().status })
        }
    }

    @Test
    fun undoASwipedSettleBringsTheRowBackWithoutSettlingAgain() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("swipe and undo")
            compose.waitUntilAtLeastOneExists(hasText("You said: swipe and undo"), 10_000)
            compose.onNodeWithContentDescription("Back").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("session-swipe"), 5_000)

            compose.onNodeWithTag("session-swipe").performTouchInput { swipeRight() }
            compose.waitUntilDoesNotExist(hasTestTag("session-swipe"), 10_000)
            // What the toast's Undo button calls. The toast itself times out on the test clock before it can be tapped.
            t.graph.hub.undo(t.onServer { ran.single { it.op == "sessions.settle" }.commandId })
            compose.waitUntil(10_000) { t.onServer { sessions.values.single().status } != SessionStatus.Settled }
            t.onServer { announceChanged("sessions") }
            compose.waitUntilAtLeastOneExists(hasText("swipe and undo"), 10_000)
            compose.onNodeWithText("swipe and undo").assertIsDisplayed()
            // A restored swipe state would settle it again a moment later.
            Thread.sleep(1_000)
            compose.waitForIdle()
            assertEquals(1, t.onServer { ran.count { it.op == "sessions.settle" } })
            compose.onNodeWithText("Settled").assertDoesNotExist()
        }
    }

    @Test
    fun unsettleASettledSessionFromItsMenu() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            settleOne("menu unsettle")
            compose.onNodeWithTag("open-settled").performClick()
            compose.onNodeWithText("menu unsettle").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("session-menu"), 5_000)
            compose.onNodeWithTag("session-menu").performClick()
            compose.onNodeWithTag("settle").assertDoesNotExist()
            compose.onNodeWithTag("unsettle").performClick()
            compose.waitUntil(10_000) { t.onServer { sessions.values.single().status } != SessionStatus.Settled }
            compose.onNodeWithTag("session-menu").assertIsDisplayed()
        }
    }

    @Test
    fun swipeASettledSessionToUnsettleIt() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            settleOne("swipe unsettle")
            compose.onNodeWithTag("open-settled").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("session-swipe"), 5_000)
            compose.onNodeWithTag("session-swipe").performTouchInput { swipeRight() }
            compose.waitUntilDoesNotExist(hasTestTag("session-swipe"), 10_000)
            assertTrue(t.onServer { sessions.values.single().status != SessionStatus.Settled })
        }
    }

    @Test
    fun swipeASettledSessionToDeleteIt() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            settleOne("swipe delete")
            compose.onNodeWithTag("open-settled").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("session-swipe"), 5_000)
            compose.onNodeWithTag("session-swipe").performTouchInput { swipeLeft() }
            compose.waitUntilDoesNotExist(hasTestTag("session-swipe"), 10_000)
            assertTrue(t.onServer { sessions.values.single().trashedAt != null })
        }
    }

    @Test
    fun longPressSendToSendTheMessageInAFork() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("before the fork")
            compose.waitUntilAtLeastOneExists(hasText("You said: before the fork"), 10_000)
            compose.onNodeWithTag("fork").assertDoesNotExist()
            compose.onNodeWithTag("message-input").performTextInput("after the fork")
            compose.onNodeWithTag("send").performTouchInput { longClick() }
            compose.onNodeWithTag("send-queue").assertIsNotEnabled()
            compose.onNodeWithTag("send-fork").performClick()
            compose.waitUntilAtLeastOneExists(hasText("You said: after the fork"), 10_000)
            val fork = t.onServer { received.last { it.op == "sessions.fork" }.input.jsonObject }
            assertEquals("after the fork", fork["text"]!!.jsonPrimitive.content)
            assertEquals(2, t.onServer { sessions.size })
        }
    }

    @Test
    fun scheduleANewSessionToStartWhenAnotherIsSettled() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("first")
            compose.waitUntilAtLeastOneExists(hasText("You said: first"), 10_000)
            val first = t.onServer { sessions.keys.single() }
            compose.onNodeWithTag("session-menu").performClick()
            compose.onNodeWithTag("new-session-here").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("message-input"), 5_000)
            compose.onNodeWithTag("message-input").performTextInput("review it")
            compose.onNodeWithTag("schedule-picker").performClick()
            compose.onNodeWithTag("schedule-after-settled").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("schedule-after-$first"), 5_000)
            compose.onNodeWithTag("repeat-once").assertDoesNotExist()
            compose.onNodeWithTag("schedule-save").assertIsNotEnabled()
            compose.onNodeWithTag("schedule-after-$first").performClick()
            compose.onNodeWithTag("schedule-save").assertIsEnabled().performClick()
            compose.onNodeWithTag("schedule-picker").assertTextEquals("When \"first\" is settled")

            compose.onNodeWithTag("send").performClick()
            compose.waitUntil(10_000) { t.onServer { sessions.values.any { it.schedule?.afterSettled == first } } }
            val waiting = t.onServer { sessions.values.single { it.id != first }.id }
            compose.waitUntilAtLeastOneExists(hasTestTag("schedule-summary") and hasText("Starts when first is settled"), 10_000)
            compose.onNodeWithTag("message-input").assertDoesNotExist()

            compose.onNodeWithTag("schedule-summary").performFirstLinkClick()
            compose.waitUntilAtLeastOneExists(hasText("You said: first"), 10_000)
            compose.onNodeWithTag("session-menu").performClick()
            compose.onNodeWithTag("settle").performClick()
            compose.waitUntil(10_000) { t.onServer { sessions[waiting]?.schedule == null } }
            assertTrue(t.onServer { events[waiting].orEmpty().any { (it.body as? UserMessageEvent)?.text == "review it" } })
        }
    }

    /** Starts a session, settles it from its menu and waits on the home screen until it has left the Active list. */
    private fun settleOne(prompt: String) {
        startSession(prompt)
        compose.waitUntilAtLeastOneExists(hasText("You said: $prompt"), 10_000)
        compose.onNodeWithTag("session-menu").performClick()
        compose.onNodeWithTag("settle").performClick()
        compose.waitUntilAtLeastOneExists(hasTestTag("open-settled"), 10_000)
        // The settle is only sent once the row has collapsed.
        compose.waitUntilDoesNotExist(hasTestTag("session-swipe"), 10_000)
    }

    @Test
    fun aSessionSwipedToSettleInAProjectListComesBackSettled() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("swipe me here")
            compose.waitUntilAtLeastOneExists(hasText("You said: swipe me here"), 10_000)
            compose.onNodeWithContentDescription("Back").performClick()
            compose.waitUntilAtLeastOneExists(hasText("Unsettled"), 10_000)
            compose.onNodeWithText("No project").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("session-swipe"), 5_000)

            compose.onNodeWithTag("session-swipe").performTouchInput { swipeRight() }
            compose.waitUntilAtLeastOneExists(hasText("Settled"), 10_000)
            compose.onNodeWithText("swipe me here").assertIsDisplayed()
        }
    }

    @Test
    fun sessionListsShowStatusAndHideTheProjectInsideAProject() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("status please")
            compose.waitUntilAtLeastOneExists(hasText("You said: status please"), 10_000)
            compose.onNodeWithContentDescription("Back").performClick()
            compose.waitUntilAtLeastOneExists(hasText("Unsettled"), 10_000)
            compose.onNodeWithText("No project · ", substring = true).assertExists()

            compose.onNodeWithText("No project").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("session-row"), 5_000)
            compose.onNodeWithText("Unsettled").assertExists()
            compose.onNodeWithText("No project · ", substring = true).assertDoesNotExist()
        }
    }

    @Test
    fun permanentDeleteAsksFirstAndCancelChangesNothing() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("short lived")
            compose.waitUntilAtLeastOneExists(hasText("You said: short lived"), 10_000)
            compose.onNodeWithTag("session-menu").performClick()
            compose.onNodeWithText("Delete").performClick()
            compose.onNodeWithTag("open-trash").performClick()
            compose.waitUntilAtLeastOneExists(hasText("30 days left"), 10_000)
            compose.onNodeWithTag("purge").performClick()
            compose.waitUntilAtLeastOneExists(hasText("Are you sure?", substring = true), 5_000)
            compose.onNodeWithTag("confirm-no").performClick()
            compose.waitUntilDoesNotExist(hasTestTag("confirm-no"), 5_000)
            assertTrue(t.onServer { ran.none { it.op == "sessions.purge" } && sessions.size == 1 })
        }
    }
}
