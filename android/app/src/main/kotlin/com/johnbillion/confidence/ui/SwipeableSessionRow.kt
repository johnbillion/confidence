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
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.johnbillion.confidence.ServerState
import com.johnbillion.confidence.protocol.Session
import com.johnbillion.confidence.protocol.SessionStatus
import kotlinx.coroutines.launch

/**
 * A [SessionRow] that settles the session when swiped from start to end. Swiping from end to start
 * has no action yet and springs back.
 */
@Composable
fun SwipeableSessionRow(s: Session, server: ServerState, nav: Nav, showProject: Boolean = true) {
    val actions = LocalActions.current
    val scope = rememberCoroutineScope()
    val state = rememberSwipeToDismissBoxState()
    // Sessions the server doesn't know about yet can't be settled.
    val canSettle = s.status != SessionStatus.Settled && s.trashedAt == null &&
        s.id !in server.draftIds && s.id !in server.sessionDrafts
    SwipeToDismissBox(
        state = state,
        modifier = Modifier.testTag("session-swipe"),
        enableDismissFromStartToEnd = canSettle,
        enableDismissFromEndToStart = true,
        onDismiss = { value ->
            if (value == SwipeToDismissBoxValue.StartToEnd) actions.run("sessions.settle", json("sessionId" to s.id), "Settled")
            // The row stays in lists that show settled sessions, so put it back in place.
            scope.launch { state.reset() }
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
