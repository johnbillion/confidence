package com.johnbillion.confidence.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxDefaults
import androidx.compose.material3.SwipeToDismissBoxState
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Text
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.layout.layout
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.johnbillion.confidence.ServerState
import com.johnbillion.confidence.protocol.Session
import com.johnbillion.confidence.protocol.SessionStatus
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.math.roundToInt

private enum class Swipe(val label: String, val icon: ImageVector, val op: String, val done: String) {
    Settle("Settle", Icons.Default.Check, "sessions.settle", "Settled"),
    Unsettle("Unsettle", Icons.Default.Refresh, "sessions.reopen", "Unsettled"),
    Delete("Delete", Icons.Default.Delete, "sessions.delete", "Moved to the trash"),
    // The server keeps a session that hasn't started scheduled, so cancelling it is the same delete as the schedule card's Cancel.
    Cancel("Cancel", Icons.Default.Close, "sessions.delete", "Cancelled"),
}

private const val COLLAPSE_MS = 250

private fun Swipe.landed(s: Session): Boolean = when (this) {
    Swipe.Settle -> s.status == SessionStatus.Settled
    Swipe.Unsettle -> s.status != SessionStatus.Settled
    Swipe.Delete, Swipe.Cancel -> s.trashedAt != null
}

/**
 * A [SessionRow] with swipe actions. Start to end settles an active session, unsettles a settled
 * one, or cancels a scheduled one that hasn't started. End to start deletes a settled session, and
 * springs back on an active one.
 *
 * [keptOnStatusChange] is for lists that show a session whether it's settled or not. In the others,
 * a settle or unsettle swipe removes the row from the list.
 *
 * [playsRowMotion] is for the Active list, which plays the [RowMotion] the session menu leaves.
 */
@Composable
fun SwipeableSessionRow(
    s: Session,
    server: ServerState,
    nav: Nav,
    showProject: Boolean = true,
    keptOnStatusChange: Boolean = false,
    playsRowMotion: Boolean = false,
) {
    val actions = LocalActions.current
    val scope = rememberCoroutineScope()
    // Not rememberSwipeToDismissBoxState, which is saveable: the list restores it when an Undo brings
    // the session back, so the row returned swiped away and SwipeToDismissBox ran onDismiss again.
    val threshold = SwipeToDismissBoxDefaults.positionalThreshold
    val state = remember { SwipeToDismissBoxState(SwipeToDismissBoxValue.Settled, threshold) }
    var pending by remember { mutableStateOf<Swipe?>(null) }
    val motion = if (playsRowMotion) actions.rowMotions[s.id] else null
    val height = remember { Animatable(if (motion == RowMotion.Expand) 0f else 1f) }
    val latest by rememberUpdatedState(s)
    // Sessions the server doesn't know about yet have no swipe actions.
    val known = s.trashedAt == null && s.id !in server.draftIds && s.id !in server.sessionDrafts
    val settled = s.status == SessionStatus.Settled
    val startToEnd = when {
        settled -> Swipe.Unsettle
        s.status == SessionStatus.Scheduled -> Swipe.Cancel
        else -> Swipe.Settle
    }
    val endToStart = if (settled) Swipe.Delete else null
    // The row stays swiped away until the server confirms the change: lists the session no longer
    // belongs in then drop it, and the others get it back in place. If the change doesn't land soon
    // (offline, or refused), it slides back.
    LaunchedEffect(pending) {
        val p = pending ?: return@LaunchedEffect
        val landed = withTimeoutOrNull(5_000) { snapshotFlow { p.landed(latest) }.first { it } } != null
        if (landed) {
            state.snapTo(SwipeToDismissBoxValue.Settled)
        } else {
            height.animateTo(1f, tween(COLLAPSE_MS))
            state.reset()
        }
        pending = null
    }
    // A collapse sends the settle once the row is flat, and the row stays flat until the settle
    // lands and the list drops it. If the settle doesn't land soon, the row grows back.
    LaunchedEffect(motion) {
        val m = motion ?: return@LaunchedEffect
        try {
            when (m) {
                RowMotion.Expand -> height.animateTo(1f, tween(COLLAPSE_MS))
                RowMotion.Collapse -> {
                    try {
                        // Lets the row show on the home screen before it goes.
                        delay(200)
                        height.animateTo(0f, tween(COLLAPSE_MS))
                    } finally {
                        actions.collapsed(s.id)
                    }
                    val landed = withTimeoutOrNull(5_000) { snapshotFlow { latest.status == SessionStatus.Settled }.first { it } } != null
                    if (!landed) height.animateTo(1f, tween(COLLAPSE_MS))
                }
            }
        } finally {
            actions.rowMotions.remove(s.id, m)
        }
    }
    fun run(swipe: Swipe) {
        pending = swipe
        val leaves = swipe.op == "sessions.delete" || !keptOnStatusChange
        // The list drops the row as soon as the change lands, so the row collapses before
        // the change is sent. The finally block still sends it if the row leaves mid-collapse.
        scope.launch {
            try {
                if (leaves) height.animateTo(0f, tween(COLLAPSE_MS))
            } finally {
                actions.run(swipe.op, json("sessionId" to s.id), swipe.done)
            }
        }
    }
    var askSettle by remember { mutableStateOf<String?>(null) }
    askSettle?.let { warning ->
        SettleConfirmDialog(
            warning,
            onSettle = {
                askSettle = null
                run(Swipe.Settle)
            },
            onCancel = { askSettle = null },
        )
    }
    // The margins sit inside the collapse, so they collapse with the card, but outside the swipe
    // area, so a swipe starts on the card.
    Box(
        Modifier
            .clipToBounds()
            .layout { measurable, constraints ->
                val p = measurable.measure(constraints)
                layout(p.width, (p.height * height.value).roundToInt()) { p.place(0, 0) }
            }
            .padding(horizontal = 14.dp, vertical = 5.dp),
    ) {
        SwipeToDismissBox(
            state = state,
            modifier = Modifier.testTag("session-swipe").clip(MaterialTheme.shapes.large),
            enableDismissFromStartToEnd = known || pending != null,
            enableDismissFromEndToStart = true,
            onDismiss = { value ->
                // It can fire again while the row is held open. By then the session may have flipped
                // (settled to unsettled), which would run the opposite action.
                if (pending != null) return@SwipeToDismissBox
                val swipe = if (value == SwipeToDismissBoxValue.StartToEnd) startToEnd else endToStart
                val warning = if (swipe == Swipe.Settle) settleWarning(s.status) else null
                if (swipe != null && known && warning != null) {
                    // The row springs back while the prompt is open.
                    scope.launch { state.reset() }
                    askSettle = warning
                } else if (swipe != null && known) {
                    run(swipe)
                } else {
                    scope.launch { state.reset() }
                }
            },
            backgroundContent = {
                val swipe = when (state.dismissDirection) {
                    SwipeToDismissBoxValue.StartToEnd -> pending ?: startToEnd
                    SwipeToDismissBoxValue.EndToStart -> pending ?: endToStart
                    else -> null
                }
                if (swipe != null) {
                    val delete = swipe == Swipe.Delete
                    val colors = LocalStatusColors.current
                    val tone = when (swipe) {
                        Swipe.Settle -> colors.unsettled
                        Swipe.Unsettle -> colors.running
                        Swipe.Delete -> colors.error
                        Swipe.Cancel -> colors.neutral
                    }
                    Row(
                        Modifier.fillMaxSize().background(tone.accent).padding(horizontal = 24.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp, if (delete) Alignment.End else Alignment.Start),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(swipe.icon, null, tint = tone.onAccent)
                        Text(swipe.label, color = tone.onAccent)
                    }
                }
            },
        ) {
            SessionRow(s, server, nav, showProject)
        }
    }
}
