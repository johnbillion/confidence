package com.johnbillion.confidence

import android.graphics.Bitmap
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.johnbillion.confidence.protocol.PlanEntry
import com.johnbillion.confidence.protocol.PlanEvent
import com.johnbillion.confidence.protocol.PlanStatus
import com.johnbillion.confidence.protocol.ToolCallEvent
import com.johnbillion.confidence.protocol.ToolResultEvent
import com.johnbillion.confidence.sync.NetworkState
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * Saves screenshots of the main screens to the app's external files folder (screenshots/).
 * Not a check: run it on its own with
 * `./gradlew :app:connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.class=com.johnbillion.confidence.Screenshots`.
 */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class Screenshots {
    @get:Rule
    val compose = createEmptyComposeRule()

    private fun shot(name: String) {
        compose.waitForIdle()
        Thread.sleep(600)
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val bitmap = instrumentation.uiAutomation.takeScreenshot() ?: return
        val dir = File(instrumentation.targetContext.getExternalFilesDir(null), "screenshots").apply { mkdirs() }
        File(dir, "$name.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    private fun pressBack() {
        InstrumentationRegistry.getInstrumentation().uiAutomation.performGlobalAction(android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_BACK)
        compose.waitForIdle()
        Thread.sleep(400)
    }

    private fun startSession(prompt: String) {
        compose.waitUntilAtLeastOneExists(hasTestTag("new-session"), 10_000)
        compose.onNodeWithTag("new-session").performClick()
        compose.onNodeWithTag("message-input").performTextInput(prompt)
        compose.onNodeWithTag("send").performClick()
    }

    @Test
    fun takeScreenshots() {
        val t = TestGraph(NetworkState.Online)
        t.launch().use {
            startSession("Add a health check endpoint")
            compose.waitUntilAtLeastOneExists(hasText("You said: Add a health check endpoint"), 10_000)
            t.onServer {
                val id = sessions.keys.single()
                emit(id, PlanEvent(listOf(PlanEntry("Read the router", PlanStatus.Completed), PlanEntry("Add GET /health", PlanStatus.InProgress), PlanEntry("Write a test", PlanStatus.Pending))))
                emit(id, ToolCallEvent(itemId = "t1", name = "Bash", title = "npm test"))
                emit(id, ToolResultEvent(itemId = "t1", output = "42 passing"))
            }
            compose.onNodeWithTag("message-input").performTextInput("approve: git push origin main")
            compose.onNodeWithTag("send").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("option-allow"), 10_000)
            pressBack() // hides the keyboard
            shot("1-session-approval")

            compose.onNodeWithTag("agent-menu").performClick()
            shot("2-agent-menu")
            pressBack()
            compose.onNodeWithContentDescription("Back").performClick()
            compose.waitUntilAtLeastOneExists(hasTestTag("session-row"), 5_000)
            shot("3-home")

            t.network.state.value = NetworkState.NoVpn
            compose.waitUntilAtLeastOneExists(hasText("Open Tailscale"), 5_000)
            shot("4-tailscale-off")
        }
    }
}
