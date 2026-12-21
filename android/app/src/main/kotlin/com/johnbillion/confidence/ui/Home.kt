package com.johnbillion.confidence.ui

import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.keyframes
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Error
import androidx.compose.material.icons.filled.HourglassTop
import androidx.compose.material.icons.filled.NotificationsActive
import androidx.compose.material.icons.filled.PlayCircle
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.outlined.CloudUpload
import androidx.compose.material.icons.outlined.EditNote
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.johnbillion.confidence.ServerState
import com.johnbillion.confidence.protocol.Operations
import com.johnbillion.confidence.protocol.ProjectKind
import com.johnbillion.confidence.protocol.Session
import com.johnbillion.confidence.protocol.SessionStatus
import com.johnbillion.confidence.sync.OutboxStatus

sealed interface Screen {
    data object Home : Screen
    /** [draftId] reopens an unsent new session. */
    data class NewSession(val projectId: String?, val draftId: String? = null) : Screen
    data class Session(val sessionId: String) : Screen
    data class Project(val projectId: String) : Screen
    data object NewProject : Screen
    data object Trash : Screen
    data object Settled : Screen
    data object Settings : Screen
    data object UndoHistory : Screen
    data class Terminal(val sessionId: String) : Screen
    data object AddServer : Screen
}

interface Nav {
    fun go(screen: Screen)
    fun replace(screen: Screen)
    fun back()
    fun home()
}

/** Sessions that need attention: running, waiting for you and unsettled, newest activity first. */
fun activeSessions(server: ServerState): List<Session> =
    server.sessions.filter { it.trashedAt == null && it.status != SessionStatus.Settled }.sortedByDescending { it.lastActivityAt }

fun settledSessions(server: ServerState): List<Session> =
    server.sessions.filter { it.trashedAt == null && it.status == SessionStatus.Settled }.sortedByDescending { it.lastActivityAt }

/** Short labels, because they sit under the icon in the narrow status column. */
fun sessionStatusLabel(s: Session, draft: Boolean, unsent: Boolean = false) = when {
    unsent -> "Draft"
    draft -> "Not sent"
    else -> when (s.status) {
        SessionStatus.Idle -> "Unsettled"
        SessionStatus.Running -> "Running"
        SessionStatus.Waiting -> "Waiting"
        SessionStatus.Background -> "Background"
        SessionStatus.Settled -> "Settled"
        SessionStatus.Error -> "Error"
        SessionStatus.Scheduled -> "Scheduled"
    }
}

fun sessionStatusIcon(s: Session, draft: Boolean, unsent: Boolean = false): ImageVector = when {
    unsent -> Icons.Outlined.EditNote
    draft -> Icons.Outlined.CloudUpload
    else -> when (s.status) {
        SessionStatus.Idle -> Icons.Outlined.CheckCircle
        SessionStatus.Running -> Icons.Filled.PlayCircle
        SessionStatus.Waiting -> Icons.Filled.NotificationsActive
        SessionStatus.Background -> Icons.Filled.HourglassTop
        SessionStatus.Settled -> Icons.Filled.CheckCircle
        SessionStatus.Error -> Icons.Filled.Error
        SessionStatus.Scheduled -> Icons.Outlined.Schedule
    }
}

@Composable
fun SessionStatusColumn(s: Session, draft: Boolean, unsent: Boolean) {
    val colors = MaterialTheme.colorScheme
    val tint = when {
        unsent || draft -> colors.onSurfaceVariant
        s.status == SessionStatus.Running || s.status == SessionStatus.Background -> colors.primary
        s.status == SessionStatus.Waiting -> colors.tertiary
        s.status == SessionStatus.Error -> colors.error
        s.status == SessionStatus.Idle -> Color(0xFF43A047)
        else -> colors.onSurfaceVariant
    }
    Column(Modifier.width(64.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        val shake = if (!unsent && !draft && s.status == SessionStatus.Waiting) Modifier.shake() else Modifier
        Icon(sessionStatusIcon(s, draft, unsent), null, shake, tint = tint)
        Text(sessionStatusLabel(s, draft, unsent), style = MaterialTheme.typography.labelSmall, color = tint, maxLines = 1)
    }
}

/** A short bell-style wobble every few seconds. */
@Composable
private fun Modifier.shake(): Modifier {
    val angle by rememberInfiniteTransition(label = "shake").animateFloat(
        initialValue = 0f,
        targetValue = 0f,
        animationSpec = infiniteRepeatable(
            keyframes {
                durationMillis = 6000
                0f at 0
                -15f at 60
                15f at 160
                -12f at 260
                10f at 360
                -6f at 460
                0f at 560
            },
        ),
        label = "shake-angle",
    )
    return graphicsLayer {
        rotationZ = angle
        // Swing from the top, like a bell.
        transformOrigin = TransformOrigin(0.5f, 0.1f)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BackBar(title: String, nav: Nav, icon: (@Composable () -> Unit)? = null, actions: @Composable () -> Unit = {}) {
    TopAppBar(
        title = {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                icon?.invoke()
                Text(title, maxLines = 1)
            }
        },
        navigationIcon = { IconButton(onClick = { nav.back() }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") } },
        actions = { actions() },
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HomeScreen(nav: Nav, snackbar: SnackbarHostState) {
    val state by appState()
    val hub = LocalHub.current
    val server = state.current ?: return
    var serverMenu by remember { mutableStateOf(false) }
    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    // Only with more than one server does the UI mention servers at all.
                    if (state.servers.size > 1) {
                        Box {
                            TextButton(onClick = { serverMenu = true }) { Text(server.name, style = MaterialTheme.typography.titleLarge) }
                            DropdownMenu(serverMenu, { serverMenu = false }) {
                                state.servers.forEach { s ->
                                    DropdownMenuItem(text = { Text(s.name) }, onClick = { hub.setCurrentServer(s.key); serverMenu = false })
                                }
                            }
                        }
                    } else {
                        Text("Confidence")
                    }
                },
                actions = {
                    IconButton(onClick = { nav.go(Screen.Trash) }, modifier = Modifier.testTag("open-trash")) { Icon(Icons.Default.Delete, "Trash") }
                    IconButton(onClick = { nav.go(Screen.Settings) }) { Icon(Icons.Default.Settings, "Settings") }
                },
            )
        },
        snackbarHost = { AppSnackbarHost(snackbar) },
        floatingActionButton = {
            ExtendedFloatingActionButton(
                onClick = { nav.go(Screen.NewSession(null)) },
                icon = { Icon(Icons.Default.Add, null) },
                text = { Text("New session") },
                modifier = Modifier.testTag("new-session"),
            )
        },
    ) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            ConnectionBanner(server)
            FailedActions(server)
            val active = activeSessions(server)
            val projects = server.projects.filter { it.trashedAt == null }.sortedWith(compareBy({ it.kind != ProjectKind.Home }, { it.name.lowercase() }))
            LazyColumn(Modifier.fillMaxSize()) {
                item { SectionTitle("Active") }
                if (active.isEmpty()) item { Text("Nothing running or waiting.", Modifier.padding(horizontal = 16.dp, vertical = 8.dp), style = MaterialTheme.typography.bodyMedium) }
                items(active, key = { "s:" + it.id }) { s -> SwipeableSessionRow(s, server, nav, playsRowMotion = true) }
                item {
                    ListItem(
                        trailingContent = { Text("${settledSessions(server).size}") },
                        modifier = Modifier.clickable { nav.go(Screen.Settled) }.testTag("open-settled"),
                    ) { Text("Settled sessions") }
                }
                item {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        SectionTitle("Projects")
                        TextButton(onClick = { nav.go(Screen.NewProject) }, modifier = Modifier.padding(end = 8.dp).testTag("add-project")) { Text("Add project") }
                    }
                }
                items(projects, key = { "p:" + it.id }) { p ->
                    val count = server.sessions.count { s -> s.trashedAt == null && (s.projectId == p.id || (p.kind == ProjectKind.Home && s.projectId == null)) }
                    ListItem(
                        leadingContent = { ProjectIcon(p, 32.dp) },
                        supportingContent = { Text(if (p.kind == ProjectKind.Home) "Sessions without a project" else p.path) },
                        trailingContent = { Text("$count") },
                        modifier = Modifier.clickable { nav.go(Screen.Project(p.id)) },
                    ) { Text(p.name) }
                }
                item { Box(Modifier.padding(40.dp)) }
            }
        }
    }
}

/** Settled sessions across projects, newest activity first. */
@Composable
fun SettledScreen(nav: Nav, snackbar: SnackbarHostState) {
    val state by appState()
    val server = state.current ?: return
    val settled = settledSessions(server)
    Scaffold(topBar = { BackBar("Settled", nav) }, snackbarHost = { AppSnackbarHost(snackbar) }) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            ConnectionBanner(server)
            LazyColumn(Modifier.fillMaxSize()) {
                if (settled.isEmpty()) item { Text("No settled sessions.", Modifier.padding(16.dp), style = MaterialTheme.typography.bodyMedium) }
                items(settled, key = { it.id }) { s -> SwipeableSessionRow(s, server, nav) }
            }
        }
    }
}

@Composable
fun SectionTitle(text: String) {
    Text(text, Modifier.padding(start = 16.dp, top = 16.dp, bottom = 4.dp), style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.primary)
}

@Composable
fun SessionRow(s: Session, server: ServerState, nav: Nav, showProject: Boolean = true, trailing: @Composable (() -> Unit)? = null) {
    val p = server.projects.firstOrNull { it.id == s.projectId }
    val project = p?.name ?: "No project"
    val draft = s.id in server.draftIds
    val unsent = server.sessionDrafts[s.id]
    ListItem(
        leadingContent = { SessionStatusColumn(s, draft, unsent != null) },
        supportingContent = {
            if (showProject) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    ProjectIcon(p, 14.dp, fallback = false)
                    Text("$project · ${ago(s.lastActivityAt)}")
                }
            } else {
                Text(ago(s.lastActivityAt))
            }
        },
        trailingContent = trailing,
        modifier = Modifier.clickable {
            nav.go(if (unsent != null) Screen.NewSession(unsent.projectId, unsent.id) else Screen.Session(s.id))
        }.testTag("session-row"),
    ) { Text(s.title, maxLines = 1) }
}

/** Actions the server refused (for example adding a folder that is already a project), with Retry and Dismiss. */
@Composable
fun FailedActions(server: ServerState) {
    val hub = LocalHub.current
    val failed = server.outbox.filter { it.status == OutboxStatus.Failed && it.op != Operations.SESSIONS_SEND }
    for (f in failed) {
        Card(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp), colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer)) {
            Column(Modifier.padding(12.dp)) {
                Text("${opLabel(f.op)} failed: ${f.error?.message ?: "unknown error"}", style = MaterialTheme.typography.bodyMedium)
                Row {
                    TextButton(onClick = { hub.retry(f.commandId, server.key) }) { Text("Retry") }
                    TextButton(onClick = { hub.dismiss(f.commandId, server.key) }) { Text("Dismiss") }
                }
            }
        }
    }
    if (failed.isNotEmpty()) HorizontalDivider()
}

fun opLabel(op: String) = when (op) {
    "projects.create" -> "Creating the project"
    "projects.clone" -> "Cloning"
    "projects.add" -> "Adding the folder"
    "projects.rename" -> "Renaming the project"
    "projects.remove" -> "Removing the project"
    "projects.restore" -> "Restoring the project"
    "sessions.create" -> "Starting the session"
    "sessions.send" -> "Sending"
    "sessions.configure" -> "Changing agent settings"
    "sessions.rename" -> "Renaming"
    "sessions.schedule" -> "Changing the schedule"
    "sessions.settle" -> "Settling"
    "sessions.reopen" -> "Reopening"
    "sessions.delete" -> "Deleting"
    "sessions.restore" -> "Restoring"
    "sessions.purge" -> "Deleting for good"
    "sessions.fork" -> "Forking"
    "sessions.stop" -> "Stopping"
    "approvals.answer" -> "Answering"
    "settings.set" -> "Changing the setting"
    "undo.run" -> "Undo"
    else -> op
}
