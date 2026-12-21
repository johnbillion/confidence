package com.johnbillion.confidence

import android.Manifest
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.view.ViewTreeObserver
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import com.johnbillion.confidence.protocol.SessionLink
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import com.johnbillion.confidence.ui.Actions
import com.johnbillion.confidence.ui.ConfidenceTheme
import com.johnbillion.confidence.ui.ConfirmationDialog
import com.johnbillion.confidence.ui.HomeScreen
import com.johnbillion.confidence.ui.LocalActions
import com.johnbillion.confidence.ui.LocalConnectionBannerDue
import com.johnbillion.confidence.ui.LocalHub
import com.johnbillion.confidence.ui.LocalQrScanner
import com.johnbillion.confidence.ui.NewProjectScreen
import com.johnbillion.confidence.ui.NewSessionScreen
import com.johnbillion.confidence.ui.Nav
import com.johnbillion.confidence.ui.PairLinkDialog
import com.johnbillion.confidence.ui.PairScreen
import com.johnbillion.confidence.ui.ProjectScreen
import com.johnbillion.confidence.ui.Screen
import com.johnbillion.confidence.ui.SessionScreen
import com.johnbillion.confidence.ui.SettingsScreen
import com.johnbillion.confidence.ui.SettledScreen
import com.johnbillion.confidence.ui.TerminalScreen
import com.johnbillion.confidence.ui.TrashScreen
import com.johnbillion.confidence.ui.UndoHistoryScreen
import com.johnbillion.confidence.ui.appState
import com.johnbillion.confidence.ui.rememberConnectionBannerDue

class MainActivity : ComponentActivity() {
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        val app = application as ConfidenceApp
        app.graph.hub.state.value.servers.forEach { DeviceState.report(this, app.graph.hub, it.key) }
    }

    /** A confidence://pair link this activity was opened with, waiting for the user to confirm. */
    private var pairLink by mutableStateOf<String?>(null)

    /** A confidence://session link this activity was opened with, waiting to be opened. */
    private var sessionLink by mutableStateOf<SessionLink?>(null)

    /** Opened from the New session launcher shortcut, waiting to show the screen. */
    private var newSession by mutableStateOf(false)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val graph = (application as ConfidenceApp).graph
        val hub = graph.hub
        if (savedInstanceState == null) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
            open(intent)
        }
        setContent {
            ConfidenceTheme {
                val snackbar = remember { SnackbarHostState() }
                val scope = rememberCoroutineScope()
                val actions = remember { Actions(hub, snackbar, scope) }
                CompositionLocalProvider(LocalHub provides hub, LocalActions provides actions, LocalQrScanner provides graph.scanner) {
                    App(snackbar, sessionLink, { sessionLink = null }, newSession) { newSession = false }
                    pairLink?.let { PairLinkDialog(it) { pairLink = null } }
                }
            }
        }
        // Keep the system splash up until local data is loaded, so the first frame is the real screen and not a blank one.
        val content = findViewById<View>(android.R.id.content)
        content.viewTreeObserver.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
            override fun onPreDraw(): Boolean {
                if (!hub.state.value.loaded) return false
                content.viewTreeObserver.removeOnPreDrawListener(this)
                return true
            }
        })
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        open(intent)
    }

    private fun open(intent: Intent?) {
        if (intent?.action == ACTION_NEW_SESSION) {
            newSession = true
            return
        }
        val link = intent?.takeIf { it.action == Intent.ACTION_VIEW }?.dataString ?: return
        val session = SessionLink.parse(link)
        if (session != null) sessionLink = session else pairLink = link
    }
}

@androidx.compose.runtime.Composable
private fun App(
    snackbar: SnackbarHostState,
    sessionLink: SessionLink?,
    onSessionLinkOpened: () -> Unit,
    newSession: Boolean,
    onNewSessionOpened: () -> Unit,
) {
    val state by appState()
    val hub = LocalHub.current
    val actions = LocalActions.current
    val stack = remember { mutableStateListOf<Screen>(Screen.Home) }
    LaunchedEffect(sessionLink, state.loaded) {
        val link = sessionLink ?: return@LaunchedEffect
        if (!state.loaded) return@LaunchedEffect
        // A server added by address may have a key that isn't its id, so a lone server takes any link.
        val server = state.servers.firstOrNull { it.key == link.serverId } ?: state.servers.singleOrNull()
        if (server == null) {
            actions.tell("That session is on a server this phone isn't paired with.")
        } else {
            hub.setCurrentServer(server.key)
            stack.removeRange(1, stack.size)
            stack += Screen.Session(link.sessionId)
        }
        onSessionLinkOpened()
    }
    LaunchedEffect(newSession, state.loaded) {
        if (!newSession || !state.loaded) return@LaunchedEffect
        if (state.servers.isNotEmpty()) {
            stack.removeRange(1, stack.size)
            stack += Screen.NewSession(null)
        }
        onNewSessionOpened()
    }
    val nav = remember {
        object : Nav {
            override fun go(screen: Screen) {
                stack += screen
            }
            override fun replace(screen: Screen) {
                stack.removeAt(stack.lastIndex)
                stack += screen
            }
            override fun back() {
                if (stack.size > 1) stack.removeAt(stack.lastIndex)
            }
            override fun home() {
                stack.removeRange(1, stack.size)
            }
        }
    }
    if (!state.loaded) return
    if (state.servers.isEmpty()) {
        PairScreen(first = true, nav = nav)
        return
    }
    BackHandler(enabled = stack.size > 1) { nav.back() }
    ConfirmationDialog(state.current)
    CompositionLocalProvider(LocalConnectionBannerDue provides rememberConnectionBannerDue(state.current)) {
        Screens(stack.last(), nav, snackbar)
    }
}

@androidx.compose.runtime.Composable
private fun Screens(screen: Screen, nav: Nav, snackbar: SnackbarHostState) {
    when (val s = screen) {
        Screen.Home -> HomeScreen(nav, snackbar)
        is Screen.NewSession -> NewSessionScreen(s.projectId, s.draftId, nav, snackbar)
        is Screen.Session -> SessionScreen(s.sessionId, nav, snackbar)
        is Screen.Project -> ProjectScreen(s.projectId, nav, snackbar)
        Screen.NewProject -> NewProjectScreen(nav, snackbar)
        Screen.Trash -> TrashScreen(nav, snackbar)
        Screen.Settled -> SettledScreen(nav, snackbar)
        Screen.Settings -> SettingsScreen(nav, snackbar)
        Screen.UndoHistory -> UndoHistoryScreen(nav, snackbar)
        is Screen.Terminal -> TerminalScreen(s.sessionId, nav)
        Screen.AddServer -> PairScreen(first = false, nav = nav)
    }
}
