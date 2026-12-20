package com.johnbillion.confidence.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Text
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.johnbillion.confidence.ServerState
import com.johnbillion.confidence.protocol.Session
import com.johnbillion.confidence.protocol.SessionStatus
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * A [SessionRow] that settles the session when swiped from start to end. Swiping from end to start
 * has no action yet and springs back.
 */
@Composable
fun SwipeableSessionRow(s: Session, server: ServerState, nav: Nav, showProject: Boolean = true) {
    val actions = LocalActions.current
    val scope = rememberCoroutineScope()
    val state = rememberSwipeToDismissBoxState()
    var settling by remember { mutableStateOf(false) }
    val status by rememberUpdatedState(s.status)
    // Sessions the server doesn't know about yet can't be settled.
    val canSettle = s.status != SessionStatus.Settled && s.trashedAt == null &&
        s.id !in server.draftIds && s.id !in server.sessionDrafts
    // The row stays swiped away until the server says the session is settled: the Active list
    // then drops it, and lists that keep settled sessions get it back in place. If it doesn't
    // settle soon (offline, or refused), it slides back.
    LaunchedEffect(settling) {
        if (!settling) return@LaunchedEffect
        val settled = withTimeoutOrNull(5_000) { snapshotFlow { status }.first { it == SessionStatus.Settled } } != null
        if (settled) state.snapTo(SwipeToDismissBoxValue.Settled) else state.reset()
        settling = false
    }
    SwipeToDismissBox(
        state = state,
        modifier = Modifier.testTag("session-swipe"),
        enableDismissFromStartToEnd = canSettle || settling,
        enableDismissFromEndToStart = true,
        onDismiss = { value ->
            if (value == SwipeToDismissBoxValue.StartToEnd) {
                actions.run("sessions.settle", json("sessionId" to s.id), "Settled")
                settling = true
            } else {
                scope.launch { state.reset() }
            }
        },
        backgroundContent = {
            if (state.dismissDirection == SwipeToDismissBoxValue.StartToEnd) {
                Row(
                    Modifier.fillMaxSize().background(MaterialTheme.colorScheme.secondaryContainer).padding(horizontal = 24.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Icons.Default.Check, null, tint = MaterialTheme.colorScheme.onSecondaryContainer)
                    Text("Settle", color = MaterialTheme.colorScheme.onSecondaryContainer)
                }
            }
        },
    ) {
        SessionRow(s, server, nav, showProject)
    }
}
