package com.johnbillion.confidence

import android.Manifest
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import com.johnbillion.confidence.ui.Actions
import com.johnbillion.confidence.ui.AddServerScreen
import com.johnbillion.confidence.ui.ConfidenceTheme
import com.johnbillion.confidence.ui.ConfirmationDialog
import com.johnbillion.confidence.ui.HomeScreen
import com.johnbillion.confidence.ui.LocalActions
import com.johnbillion.confidence.ui.LocalHub
import com.johnbillion.confidence.ui.NewProjectScreen
import com.johnbillion.confidence.ui.NewSessionScreen
import com.johnbillion.confidence.ui.Nav
import com.johnbillion.confidence.ui.ProjectScreen
import com.johnbillion.confidence.ui.Screen
import com.johnbillion.confidence.ui.SessionScreen
import com.johnbillion.confidence.ui.SettingsScreen
import com.johnbillion.confidence.ui.TerminalScreen
import com.johnbillion.confidence.ui.TrashScreen
import com.johnbillion.confidence.ui.UndoHistoryScreen
import com.johnbillion.confidence.ui.appState

class MainActivity : ComponentActivity() {
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        val app = application as ConfidenceApp
        app.graph.hub.state.value.servers.forEach { DeviceState.report(this, app.graph.hub, it.key) }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val hub = (application as ConfidenceApp).graph.hub
        if (savedInstanceState == null) notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        setContent {
            ConfidenceTheme {
                val snackbar = remember { SnackbarHostState() }
                val scope = rememberCoroutineScope()
                val actions = remember { Actions(hub, snackbar, scope) }
                CompositionLocalProvider(LocalHub provides hub, LocalActions provides actions) {
                    App(snackbar)
                }
            }
        }
    }
}

@androidx.compose.runtime.Composable
private fun App(snackbar: SnackbarHostState) {
    val state by appState()
    val stack = remember { mutableStateListOf<Screen>(Screen.Home) }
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
        }
    }
    if (!state.loaded) return
    if (state.servers.isEmpty()) {
        AddServerScreen(first = true, nav = nav)
        return
    }
    BackHandler(enabled = stack.size > 1) { nav.back() }
    ConfirmationDialog(state.current)
    when (val s = stack.last()) {
        Screen.Home -> HomeScreen(nav, snackbar)
        is Screen.NewSession -> NewSessionScreen(s.projectId, nav, snackbar)
        is Screen.Session -> SessionScreen(s.sessionId, nav, snackbar)
        is Screen.Project -> ProjectScreen(s.projectId, nav, snackbar)
        Screen.NewProject -> NewProjectScreen(nav, snackbar)
        Screen.Trash -> TrashScreen(nav, snackbar)
        Screen.Settings -> SettingsScreen(nav, snackbar)
        Screen.UndoHistory -> UndoHistoryScreen(nav, snackbar)
        is Screen.Terminal -> TerminalScreen(s.sessionId, nav)
        Screen.AddServer -> AddServerScreen(first = false, nav = nav)
    }
}
