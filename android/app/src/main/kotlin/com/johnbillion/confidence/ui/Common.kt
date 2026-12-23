package com.johnbillion.confidence.ui

import android.os.SystemClock
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarData
import androidx.compose.material3.SnackbarDefaults
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.SnackbarVisuals
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.johnbillion.confidence.DeviceState
import com.johnbillion.confidence.Hub
import com.johnbillion.confidence.ServerState
import com.johnbillion.confidence.protocol.OperationKind
import com.johnbillion.confidence.protocol.Operations
import com.johnbillion.confidence.protocol.SessionStatus
import com.johnbillion.confidence.sync.ConnectionStatus
import com.johnbillion.confidence.sync.OutboxStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

val LocalHub = staticCompositionLocalOf<Hub> { error("No hub") }
val LocalActions = staticCompositionLocalOf<Actions> { error("No actions") }

/** Builds a JSON object, leaving out null values. */
fun json(vararg pairs: Pair<String, Any?>): JsonObject = JsonObject(
    pairs.mapNotNull { (k, v) ->
        val e: JsonElement = when (v) {
            null -> return@mapNotNull null
            is JsonElement -> v
            is String -> JsonPrimitive(v)
            is Boolean -> JsonPrimitive(v)
            is Number -> JsonPrimitive(v)
            else -> error("Unsupported JSON value $v")
        }
        k to e
    }.toMap(),
)

/** User actions that go through the outbox, with the short-lived Undo button for reversible ones. */
class Actions(private val hub: Hub, private val snackbar: SnackbarHostState, private val scope: CoroutineScope) {
    /** Runs an operation. Only reversible ones get an Undo snackbar, with [done] as its text. */
    fun run(op: String, input: JsonObject, done: String? = null): String {
        dismiss()
        val id = hub.perform(op, input)
        val spec = Operations.all[op]
        if (spec?.kind == OperationKind.Reversible) {
            show {
                val r = snackbar.showSnackbar(UndoSnackbarVisuals(done ?: "Done"))
                if (r == SnackbarResult.ActionPerformed) hub.undo(id)
            }
        }
        return id
    }

    // SnackbarHostState queues calls to showSnackbar; cancelling the caller removes its snackbar instead.
    private var shown: Job? = null

    private fun show(block: suspend () -> Unit) {
        shown?.cancel()
        shown = scope.launch { block() }
    }

    fun dismiss() {
        shown?.cancel()
        shown = null
    }

    /** Session rows the Active list animates the next time it shows them, keyed by session id. */
    val rowMotions = mutableStateMapOf<String, RowMotion>()

    private val afterCollapse = mutableMapOf<String, () -> Unit>()

    /**
     * Runs [op] once the session's row has collapsed out of the Active list. Sending it first would
     * re-sort the row (a status change bumps its last activity) while it collapses. If no row plays
     * the collapse, it runs anyway after two seconds.
     */
    fun runAfterCollapse(sessionId: String, op: String, input: JsonObject, done: String) {
        dismiss()
        rowMotions[sessionId] = RowMotion.Collapse
        afterCollapse[sessionId] = { run(op, input, done) }
        scope.launch {
            delay(2_000)
            if (afterCollapse.containsKey(sessionId)) {
                collapsed(sessionId)
                rowMotions.remove(sessionId, RowMotion.Collapse)
            }
        }
    }

    fun collapsed(sessionId: String) {
        afterCollapse.remove(sessionId)?.invoke()
    }

    fun tell(message: String) {
        show { snackbar.showSnackbar(message) }
    }
}

/** Set by the session menu: Settle collapses the row out of the Active list, Unsettle grows it in. */
enum class RowMotion { Collapse, Expand }

const val UNDO_SNACKBAR_MS = 3_000

/** Indefinite because [AppSnackbarHost] times it out itself, in step with the countdown ring. */
class UndoSnackbarVisuals(override val message: String) : SnackbarVisuals {
    override val actionLabel = "Undo"
    override val withDismissAction = false
    override val duration = SnackbarDuration.Indefinite

    /** Kept here because each screen has its own host, so the snackbar is recomposed from scratch on navigation. */
    var shownAt: Long? = null
}

@Composable
fun AppSnackbarHost(state: SnackbarHostState) {
    SnackbarHost(state) { data ->
        if (data.visuals is UndoSnackbarVisuals) UndoSnackbar(data) else Snackbar(data)
    }
}

@Composable
private fun UndoSnackbar(data: SnackbarData) {
    val remaining = remember(data) {
        val visuals = data.visuals as UndoSnackbarVisuals
        val now = SystemClock.uptimeMillis()
        val shownAt = visuals.shownAt ?: now.also { visuals.shownAt = it }
        (UNDO_SNACKBAR_MS - (now - shownAt)).coerceIn(0, UNDO_SNACKBAR_MS.toLong()).toInt()
    }
    val progress = remember(data) { Animatable(remaining.toFloat() / UNDO_SNACKBAR_MS) }
    LaunchedEffect(data) {
        launch { progress.animateTo(0f, tween(remaining, easing = LinearEasing)) }
        // Timed separately from the ring, which finishes at once when system animations are off.
        delay(remaining.toLong())
        data.dismiss()
    }
    val actionColor = SnackbarDefaults.actionColor
    Snackbar(
        modifier = Modifier.padding(12.dp),
        action = {
            Box(
                Modifier.padding(end = 4.dp).size(44.dp).clip(CircleShape).clickable(role = Role.Button) { data.performAction() },
                contentAlignment = Alignment.Center,
            ) {
                CircularProgressIndicator(
                    progress = { progress.value },
                    modifier = Modifier.fillMaxSize(),
                    color = actionColor,
                    strokeWidth = 2.dp,
                    trackColor = Color.Transparent,
                    gapSize = 0.dp,
                )
                Text(data.visuals.actionLabel ?: "Undo", color = actionColor, style = MaterialTheme.typography.labelLarge)
            }
        },
    ) { Text(data.visuals.message) }
}

/** The permanent-operation prompt ("Are you sure?"). */
@Composable
fun ConfirmationDialog(server: ServerState?) {
    val hub = LocalHub.current
    val c = server?.confirmation ?: return
    AlertDialog(
        onDismissRequest = { hub.confirm(false, server.key) },
        title = { Text("Are you sure?") },
        text = { Text(c.text) },
        confirmButton = { TextButton(onClick = { hub.confirm(true, server.key) }, modifier = Modifier.testTag("confirm-yes")) { Text("Delete") } },
        dismissButton = { TextButton(onClick = { hub.confirm(false, server.key) }, modifier = Modifier.testTag("confirm-no")) { Text("Cancel") } },
    )
}

/** Why settling a session would cut its agent off, or null when the agent isn't mid-turn. */
fun settleWarning(status: SessionStatus): String? = when (status) {
    SessionStatus.Running, SessionStatus.Background -> "The agent is still working. Settling the session stops it."
    SessionStatus.Waiting -> "The agent is waiting for your answer. Settling the session stops it."
    else -> null
}

/** Asks before settling a session whose agent is still working. */
@Composable
fun SettleConfirmDialog(text: String, onSettle: () -> Unit, onCancel: () -> Unit) {
    AlertDialog(
        onDismissRequest = onCancel,
        title = { Text("Are you sure?") },
        text = { Text(text) },
        confirmButton = { TextButton(onClick = onSettle, modifier = Modifier.testTag("settle-confirm-yes")) { Text("Settle") } },
        dismissButton = { TextButton(onClick = onCancel, modifier = Modifier.testTag("settle-confirm-no")) { Text("Cancel") } },
        modifier = Modifier.testTag("settle-confirm"),
    )
}

/** How long the connection can be down before the banner shows, so start-up and quick reconnects don't push the screen down. */
const val CONNECTION_BANNER_DELAY_MS = 2_000L

/** Whether the current server has been disconnected for longer than [CONNECTION_BANNER_DELAY_MS]. Set once at app level so changing screens doesn't restart the wait. */
val LocalConnectionBannerDue = compositionLocalOf { true }

@Composable
fun rememberConnectionBannerDue(server: ServerState?): Boolean {
    val connected = server == null || server.connection.status == ConnectionStatus.Connected
    var due by remember { mutableStateOf(false) }
    LaunchedEffect(connected, server?.key) {
        due = false
        if (!connected) {
            delay(CONNECTION_BANNER_DELAY_MS)
            due = true
        }
    }
    return due && !connected
}

/** Says plainly why the app can't reach the server. Shows nothing when connected or only briefly disconnected. */
@Composable
fun ConnectionBanner(server: ServerState?) {
    if (server?.serverNewer == true) {
        Text(
            "This server runs a newer version of Confidence than this app, so some things may not work. Update the app.",
            Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.errorContainer).padding(horizontal = 16.dp, vertical = 8.dp).testTag("version-banner"),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onErrorContainer,
        )
    }
    val context = LocalContext.current
    val c = server?.connection
    val content: Pair<String, Boolean>? = when (c?.status) {
        null, ConnectionStatus.Connected -> null
        ConnectionStatus.NoNetwork -> "No network. Changes are saved and sent when you're back online." to false
        ConnectionStatus.TailscaleDown -> "You're online but Tailscale is off, so the server can't be reached." to true
        ConnectionStatus.Connecting -> "Connecting…" to false
        ConnectionStatus.ServerUnreachable -> "Can't reach the server. It may be down or not running. Trying again." to false
    }
    // Keeps the last text while the banner animates out.
    val last = remember { arrayOfNulls<Pair<String, Boolean>>(1) }
    if (content != null) last[0] = content
    AnimatedVisibility(content != null && LocalConnectionBannerDue.current, enter = expandVertically(), exit = shrinkVertically()) {
        val (text, tailscale) = last[0] ?: return@AnimatedVisibility
        Row(
            Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.secondaryContainer).padding(horizontal = 16.dp, vertical = 8.dp).testTag("connection-banner"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(text, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSecondaryContainer)
            if (tailscale) TextButton(onClick = { DeviceState.openTailscale(context) }) { Text("Open Tailscale") }
        }
    }
}

fun statusLabel(s: OutboxStatus) = when (s) {
    OutboxStatus.Queued -> "Queued"
    OutboxStatus.Sending -> "Sending…"
    OutboxStatus.Sent -> "Sent"
    OutboxStatus.Failed -> "Failed"
}

fun ago(at: Long, now: Long = System.currentTimeMillis()): String {
    val m = (now - at) / 60_000
    return when {
        m < 1 -> "just now"
        m < 60 -> "${m}m ago"
        m < 60 * 24 -> "${m / 60}h ago"
        else -> "${m / (60 * 24)}d ago"
    }
}

fun JsonElement?.display(): String = when (this) {
    null, JsonNull -> "Not set"
    is JsonPrimitive -> content.ifEmpty { "Not set" }
    else -> toString()
}

@Composable
fun appState() = LocalHub.current.state.collectAsState()
