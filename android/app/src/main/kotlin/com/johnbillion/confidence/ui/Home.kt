package com.johnbillion.confidence.ui

import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.keyframes
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.outlined.Home
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.LargeTopAppBar
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.ProvideTextStyle
import androidx.compose.material3.Surface
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.ui.draw.clip
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import com.johnbillion.confidence.protocol.Project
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

/** The status icon in its status shape, filled with the status accent. */
@Composable
fun StatusBlob(s: Session, draft: Boolean, unsent: Boolean, size: Dp = 44.dp) {
    val tone = statusTone(s, draft, unsent)
    Box(Modifier.size(size).clip(statusShape(s, draft, unsent)).background(tone.accent), contentAlignment = Alignment.Center) {
        val shake = if (!unsent && !draft && s.status == SessionStatus.Waiting) Modifier.shake() else Modifier
        Icon(sessionStatusIcon(s, draft, unsent), null, shake.size(size / 2), tint = tone.onAccent)
    }
}

/** A small pill on a tinted card, with the status in words. */
@Composable
fun StatusTag(text: String, color: Color, modifier: Modifier = Modifier) {
    Text(
        text,
        modifier.clip(MaterialTheme.shapes.small).background(MaterialTheme.colorScheme.surface.copy(alpha = 0.7f)).padding(horizontal = 9.dp, vertical = 4.dp),
        style = MaterialTheme.typography.labelMedium,
        fontWeight = FontWeight.SemiBold,
        color = color,
        maxLines = 1,
    )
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

/** Longer than [sessionStatusLabel], for the session screen's subtitle. */
fun sessionStatusPhrase(s: Session, draft: Boolean) = when {
    draft -> "Not sent yet"
    else -> when (s.status) {
        SessionStatus.Idle -> "Done, not settled"
        SessionStatus.Running -> "Running"
        SessionStatus.Waiting -> "Waiting for you"
        SessionStatus.Background -> "Waiting on background work"
        SessionStatus.Settled -> "Settled"
        SessionStatus.Error -> "Error"
        SessionStatus.Scheduled -> "Scheduled to start"
    }
}

/** A small tonal pill for session options and context. Not clickable when [onClick] is null. */
@Composable
fun Pill(modifier: Modifier = Modifier, onClick: (() -> Unit)? = null, content: @Composable RowScope.() -> Unit) {
    val colors = MaterialTheme.colorScheme
    val inner = @Composable {
        ProvideTextStyle(MaterialTheme.typography.labelLarge) {
            Row(
                Modifier.heightIn(min = 32.dp).padding(horizontal = 12.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
                content = content,
            )
        }
    }
    if (onClick != null) {
        Surface(onClick = onClick, modifier = modifier, shape = MaterialTheme.shapes.small, color = colors.surfaceContainerHigh, contentColor = colors.onSurfaceVariant) { inner() }
    } else {
        Surface(modifier = modifier, shape = MaterialTheme.shapes.small, color = colors.surfaceContainerHigh, contentColor = colors.onSurfaceVariant) { inner() }
    }
}

/** A round tonal icon button, used for every icon action in a top bar. */
@Composable
fun BarIconButton(icon: ImageVector, description: String, modifier: Modifier = Modifier, onClick: () -> Unit) {
    FilledTonalIconButton(
        onClick = onClick,
        modifier = modifier,
        colors = IconButtonDefaults.filledTonalIconButtonColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
    ) { Icon(icon, description) }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BackBar(
    title: String,
    nav: Nav,
    icon: (@Composable () -> Unit)? = null,
    subtitle: (@Composable () -> Unit)? = null,
    actions: @Composable () -> Unit = {},
) {
    TopAppBar(
        title = {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                icon?.invoke()
                Column {
                    Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                    if (subtitle != null) ProvideTextStyle(MaterialTheme.typography.labelMedium) { subtitle() }
                }
            }
        },
        navigationIcon = { BarIconButton(Icons.AutoMirrored.Filled.ArrowBack, "Back", Modifier.padding(start = 8.dp)) { nav.back() } },
        actions = {
            Row(Modifier.padding(end = 8.dp), horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) { actions() }
        },
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HomeScreen(nav: Nav, snackbar: SnackbarHostState) {
    val state by appState()
    val hub = LocalHub.current
    val server = state.current ?: return
    var serverMenu by remember { mutableStateOf(false) }
    val scroll = TopAppBarDefaults.exitUntilCollapsedScrollBehavior()
    Scaffold(
        modifier = Modifier.nestedScroll(scroll.nestedScrollConnection),
        topBar = {
            LargeTopAppBar(
                title = {
                    // Only with more than one server does the UI mention servers at all.
                    if (state.servers.size > 1) {
                        val titleStyle = LocalTextStyle.current
                        Box {
                            TextButton(onClick = { serverMenu = true }) {
                                Text(server.name, style = titleStyle, fontWeight = FontWeight.SemiBold)
                                Icon(Icons.Default.ArrowDropDown, null)
                            }
                            DropdownMenu(serverMenu, { serverMenu = false }) {
                                state.servers.forEach { s ->
                                    DropdownMenuItem(text = { Text(s.name) }, onClick = { hub.setCurrentServer(s.key); serverMenu = false })
                                }
                            }
                        }
                    } else {
                        Text("Confidence", fontWeight = FontWeight.SemiBold)
                    }
                },
                actions = {
                    Row(Modifier.padding(end = 8.dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        BarIconButton(Icons.Default.Delete, "Trash", Modifier.testTag("open-trash")) { nav.go(Screen.Trash) }
                        BarIconButton(Icons.Default.Settings, "Settings") { nav.go(Screen.Settings) }
                    }
                },
                scrollBehavior = scroll,
            )
        },
        snackbarHost = { AppSnackbarHost(snackbar) },
        floatingActionButton = {
            ExtendedFloatingActionButton(
                onClick = { nav.go(Screen.NewSession(null)) },
                icon = { Icon(Icons.Default.Add, null) },
                text = { Text("New session", fontWeight = FontWeight.SemiBold) },
                shape = RoundedCornerShape(20.dp),
                containerColor = MaterialTheme.colorScheme.primary,
                contentColor = MaterialTheme.colorScheme.onPrimary,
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
                item {
                    Row(Modifier.padding(start = 16.dp, end = 16.dp, bottom = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        FilterChip(selected = true, onClick = {}, label = { Text("Active · ${active.size}") })
                        FilterChip(
                            selected = false,
                            onClick = { nav.go(Screen.Settled) },
                            label = { Text("Settled · ${settledSessions(server).size}") },
                            modifier = Modifier.testTag("open-settled"),
                        )
                    }
                }
                if (active.isEmpty()) item { EmptyCard("Nothing running or waiting.") }
                items(active, key = { "s:" + it.id }) { s -> SwipeableSessionRow(s, server, nav, playsRowMotion = true) }
                item {
                    Row(Modifier.fillMaxWidth().padding(top = 12.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                        SectionTitle("Projects")
                        TextButton(onClick = { nav.go(Screen.NewProject) }, modifier = Modifier.padding(end = 8.dp).testTag("add-project")) { Text("Add project") }
                    }
                }
                item {
                    LazyRow(contentPadding = PaddingValues(horizontal = 14.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        items(projects, key = { "p:" + it.id }) { p ->
                            val count = server.sessions.count { s -> s.trashedAt == null && (s.projectId == p.id || (p.kind == ProjectKind.Home && s.projectId == null)) }
                            ProjectTile(p, count) { nav.go(Screen.Project(p.id)) }
                        }
                    }
                }
                // Room for the floating button.
                item { Spacer(Modifier.height(96.dp)) }
            }
        }
    }
}

@Composable
fun ProjectTile(p: Project, sessionCount: Int, onClick: () -> Unit) {
    Surface(
        onClick = onClick,
        modifier = Modifier.width(136.dp),
        shape = MaterialTheme.shapes.large,
        color = MaterialTheme.colorScheme.surfaceContainerLowest,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(14.dp)) {
            ProjectBadge(p, 34.dp)
            Spacer(Modifier.height(10.dp))
            Text(p.name, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(
                if (sessionCount == 1) "1 session" else "$sessionCount sessions",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

private val badgeColors = listOf(Color(0xFF6B4FA8), Color(0xFF2271B1), Color(0xFFD63638), Color(0xFF00796B), Color(0xFFB26A00), Color(0xFF5E6C84))

/** The project's own icon, or its first letter on a colour picked from its name until the icon loads or when it has none. */
@Composable
fun ProjectBadge(p: Project, size: Dp) {
    val shape = RoundedCornerShape(size * 0.32f)
    if (p.kind == ProjectKind.Home) {
        Box(Modifier.size(size).clip(shape).background(MaterialTheme.colorScheme.secondaryContainer), contentAlignment = Alignment.Center) {
            Icon(Icons.Outlined.Home, null, Modifier.size(size * 0.6f), tint = MaterialTheme.colorScheme.onSecondaryContainer)
        }
        return
    }
    val bg = badgeColors[Math.floorMod(p.name.hashCode(), badgeColors.size)]
    val letter = @Composable {
        Box(Modifier.size(size).clip(shape).background(bg), contentAlignment = Alignment.Center) {
            Text(p.name.take(1).uppercase(), color = Color.White, fontWeight = FontWeight.Bold, style = MaterialTheme.typography.titleSmall)
        }
    }
    if (p.icon == null) {
        letter()
        return
    }
    Box(Modifier.size(size).clip(shape)) {
        ProjectIcon(p, size, placeholder = letter)
    }
}

@Composable
fun EmptyCard(text: String) {
    Text(
        text,
        Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 4.dp)
            .border(1.dp, MaterialTheme.colorScheme.outlineVariant, MaterialTheme.shapes.large)
            .padding(horizontal = 18.dp, vertical = 16.dp),
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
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
            LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(vertical = 8.dp)) {
                if (settled.isEmpty()) item { EmptyCard("No settled sessions.") }
                items(settled, key = { it.id }) { s -> SwipeableSessionRow(s, server, nav) }
            }
        }
    }
}

@Composable
fun SectionTitle(text: String) {
    Text(text, Modifier.padding(start = 22.dp, top = 16.dp, bottom = 8.dp), style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.primary)
}

/** A session as a card tinted by its status. The caller gives it its margins and rounded shape. */
@Composable
fun SessionRow(s: Session, server: ServerState, nav: Nav, showProject: Boolean = true, trailing: @Composable (() -> Unit)? = null) {
    val p = server.projects.firstOrNull { it.id == s.projectId }
    val project = p?.name ?: "No project"
    val draft = s.id in server.draftIds
    val unsent = server.sessionDrafts[s.id]
    val tone = statusTone(s, draft, unsent != null)
    Row(
        Modifier.fillMaxWidth()
            .background(tone.container)
            .clickable { nav.go(if (unsent != null) Screen.NewSession(unsent.projectId, unsent.id) else Screen.Session(s.id)) }
            .padding(horizontal = 14.dp, vertical = 12.dp)
            .testTag("session-row"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        StatusBlob(s, draft, unsent != null)
        Column(Modifier.weight(1f)) {
            Text(s.title, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, color = tone.onContainer)
            val meta = tone.onContainer.copy(alpha = 0.72f)
            if (showProject) {
                Row(Modifier.padding(top = 2.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    ProjectIcon(p, 14.dp, fallback = false)
                    Text("$project · ${ago(s.lastActivityAt)}", style = MaterialTheme.typography.bodySmall, color = meta, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            } else {
                Text(ago(s.lastActivityAt), Modifier.padding(top = 2.dp), style = MaterialTheme.typography.bodySmall, color = meta)
            }
        }
        StatusTag(sessionStatusLabel(s, draft, unsent != null), tone.onContainer)
        trailing?.invoke()
    }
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
