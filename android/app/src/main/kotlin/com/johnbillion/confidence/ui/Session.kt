package com.johnbillion.confidence.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.content.contentReceiver
import android.content.ClipData
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.ArrowDownward
import androidx.compose.material.icons.filled.Cancel
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Error
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SmallFloatingActionButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.PopupProperties
import com.johnbillion.confidence.DraftAttachment
import com.johnbillion.confidence.Hub
import com.johnbillion.confidence.ServerState
import com.johnbillion.confidence.SessionDraft
import com.johnbillion.confidence.toInput
import com.johnbillion.confidence.protocol.AgentConfig
import com.johnbillion.confidence.protocol.AgentConfigPatch
import com.johnbillion.confidence.protocol.ApprovalOptionKind
import com.johnbillion.confidence.protocol.NoticeLevel
import com.johnbillion.confidence.protocol.PermissionMode
import com.johnbillion.confidence.protocol.PlanStatus
import com.johnbillion.confidence.protocol.ProjectKind
import com.johnbillion.confidence.protocol.ProtocolJson
import com.johnbillion.confidence.protocol.Question
import com.johnbillion.confidence.protocol.ScheduleInput
import com.johnbillion.confidence.protocol.ScheduleRepeat
import com.johnbillion.confidence.protocol.SessionLink
import com.johnbillion.confidence.protocol.SessionStatus
import com.johnbillion.confidence.protocol.SettingsListOutput
import com.johnbillion.confidence.sync.ChatItem
import com.johnbillion.confidence.sync.OutboxStatus
import com.johnbillion.confidence.sync.buildSessionView
import com.johnbillion.confidence.sync.previousMessage
import com.johnbillion.confidence.sync.stringField
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.util.UUID

/** Typed text is saved this long after the last keystroke, and again when the screen closes. */
private const val DRAFT_SAVE_DELAY_MS = 400L

/** The server's defaults for new sessions, from the cached settings. */
@Composable
fun defaultConfig(server: ServerState): AgentConfig {
    val state by appState()
    val raw = state.prefs["settings:${server.key}"]
    return remember(raw) {
        val settings = raw?.let { runCatching { ProtocolJson.decodeFromString(SettingsListOutput.serializer(), it).settings }.getOrNull() }.orEmpty()
        fun v(key: String) = (settings.firstOrNull { it.key == key && it.scope == "server" }?.value as? JsonPrimitive)?.contentOrNull?.ifEmpty { null }
        AgentConfig(
            agent = v("defaults.agent") ?: "",
            model = v("defaults.model"),
            effort = v("defaults.effort"),
            permissions = PermissionMode.entries.firstOrNull { it.wire == v("defaults.permissions") } ?: PermissionMode.Ask,
        )
    }
}

@Composable
fun NewSessionScreen(projectId: String?, draftId: String?, nav: Nav, snackbar: SnackbarHostState) {
    val state by appState()
    val hub = LocalHub.current
    val actions = LocalActions.current
    val server = state.current ?: return
    val projects = server.projects.filter { it.trashedAt == null }
    val home = projects.firstOrNull { it.kind == ProjectKind.Home }
    // The draft id becomes the session id when sent.
    val sessionId = remember { draftId ?: UUID.randomUUID().toString() }
    val saved = remember { server.sessionDrafts[sessionId] }
    // The last used project is preselected: this device's last pick, else the server's most recent.
    val lastUsed = state.prefs["lastProject:${server.key}"]?.takeIf { id -> projects.any { it.id == id } }
        ?: projects.filter { it.kind == ProjectKind.Project }.maxByOrNull { it.lastUsedAt ?: 0 }?.id
        ?: home?.id
    val pickedState = remember { mutableStateOf((projectId ?: saved?.projectId)?.takeIf { id -> projects.any { it.id == id } } ?: lastUsed) }
    val input = remember { TextFieldState(saved?.text ?: "") }
    val files = remember { mutableStateOf(saved?.attachments.orEmpty()) }
    val patchState = remember { mutableStateOf(saved?.config ?: AgentConfigPatch()) }
    var picked by pickedState
    var patch by patchState
    val text = input.text.toString()
    val agentList = agents(server.key)
    val config = defaultConfig(server).apply(patch)
    var projectMenu by remember { mutableStateOf(false) }
    val scheduleState = remember { mutableStateOf(saved?.schedule?.restored()) }
    var chosenSchedule by scheduleState
    var scheduling by remember { mutableStateOf(false) }
    val pickedProject = projects.firstOrNull { it.id == picked }
    val candidates = settleCandidates(server.sessions, pickedProject?.takeIf { it.kind == ProjectKind.Project }?.id) { id ->
        id == sessionId || id in server.draftIds || id in server.sessionDrafts
    }
    // A session to wait for that is no longer active, or is in another project, drops back to starting now.
    val schedule = chosenSchedule?.takeIf { c -> c.afterSettled == null || candidates.any { it.id == c.afterSettled } }
    val scheduleNow = rememberUpdatedState(schedule)

    // Read through the state objects so the save on leaving sees the latest values.
    fun draft() = SessionDraft(sessionId, pickedState.value, input.text.toString(), patchState.value, System.currentTimeMillis(), files.value, scheduleNow.value)
    LaunchedEffect(text, files.value, picked, patch, schedule) {
        delay(DRAFT_SAVE_DELAY_MS)
        hub.saveSessionDraft(server.key, draft())
    }
    DisposableEffect(server.key) { onDispose { hub.saveSessionDraft(server.key, draft()) } }

    fun send() {
        if (text.isBlank() && files.value.isEmpty()) return
        val project = projects.firstOrNull { it.id == picked }
        picked?.let { hub.setPref("lastProject:${server.key}", it) }
        val configJson = ProtocolJson.encodeToJsonElement(AgentConfigPatch.serializer(), patch) as JsonObject
        actions.run(
            "sessions.create",
            json(
                "sessionId" to sessionId,
                "projectId" to project?.takeIf { it.kind == ProjectKind.Project }?.id,
                "prompt" to text.trim(),
                "messageId" to UUID.randomUUID().toString(),
                "config" to configJson.takeIf { it.isNotEmpty() },
                "attachments" to files.value.takeIf { it.isNotEmpty() }?.let { f -> JsonArray(f.map { it.toInput() }) },
                "schedule" to schedule?.let { ProtocolJson.encodeToJsonElement(ScheduleInput.serializer(), it.toInput()) },
            ),
        )
        input.clearText()
        files.value = emptyList()
        hub.discardSessionDraft(server.key, sessionId)
        nav.replace(Screen.Session(sessionId))
    }

    Scaffold(
        topBar = {
            BackBar("New session", nav) {
                if (saved != null) {
                    BarIconButton(Icons.Default.Delete, "Discard draft", Modifier.testTag("discard-draft")) {
                        input.clearText()
                        files.value = emptyList()
                        hub.discardSessionDraft(server.key, sessionId)
                        nav.back()
                    }
                }
            }
        },
        snackbarHost = { AppSnackbarHost(snackbar) },
    ) { padding ->
        Column(Modifier.padding(padding).fillMaxSize().imePadding()) {
            ConnectionBanner(server)
            Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 14.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box {
                    Pill(onClick = { projectMenu = true }, modifier = Modifier.testTag("project-picker")) {
                        val p = projects.firstOrNull { it.id == picked }
                        if (p != null) ProjectBadge(p, 18.dp)
                        Text(p?.name ?: "No project")
                        Icon(Icons.Default.ArrowDropDown, null, Modifier.size(18.dp))
                    }
                    DropdownMenu(projectMenu, { projectMenu = false }) {
                        projects.sortedWith(compareBy({ it.kind != ProjectKind.Home }, { it.name.lowercase() })).forEach { p ->
                            DropdownMenuItem(text = { Text(p.name) }, leadingIcon = { ProjectBadge(p, 24.dp) }, onClick = { picked = p.id; projectMenu = false })
                        }
                    }
                }
                Pill(onClick = { scheduling = true }, modifier = Modifier.testTag("schedule-picker")) {
                    Icon(Icons.Default.Schedule, null, Modifier.size(18.dp))
                    Text(schedule?.let { c -> c.describe(c.afterSettled?.let { settleTargetTitle(server.sessions, it) }) } ?: "Start now")
                }
                if (schedule != null) {
                    BarIconButton(Icons.Default.Close, "Start now instead", Modifier.testTag("schedule-clear")) { chosenSchedule = null }
                }
                AgentMenu(config, false, agentList) { patch = merge(patch, it) }
            }
            Spacer(Modifier.weight(1f))
            MessageBox(input, files, ::send, listOf(SendOption("Schedule…", "send-schedule", true) { scheduling = true }))
        }
    }

    if (scheduling) {
        ScheduleDialog(schedule ?: ScheduleChoice.default(), allowNewSession = true, candidates = candidates, onDismiss = { scheduling = false }) { c, _ -> chosenSchedule = c }
    }
}

private fun merge(a: AgentConfigPatch, b: AgentConfigPatch): AgentConfigPatch {
    // A new agent resets model and effort, as on the server.
    val reset = b.agent != null && b.agent != a.agent
    return AgentConfigPatch(
        agent = b.agent ?: a.agent,
        model = b.model ?: if (reset) null else a.model,
        effort = b.effort ?: if (reset) null else a.effort,
        permissions = b.permissions ?: a.permissions,
    )
}

/**
 * The message box, with files picked with the attach button or pasted into the text field.
 * Nothing about the agent's configuration is in or attached to it.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun MessageBox(
    text: TextFieldState,
    files: MutableState<List<DraftAttachment>>,
    onSend: () -> Unit,
    sendOptions: List<SendOption> = emptyList(),
    /** Filled in by a hardware keyboard's Up key when the box is empty. */
    previous: String? = null,
    trailing: @Composable () -> Unit = {},
) {
    val picker = rememberAttachmentPicker(files)
    val interaction = remember { MutableInteractionSource() }
    val focused by interaction.collectIsFocusedAsState()
    val colors = MaterialTheme.colorScheme
    Column(Modifier.fillMaxWidth()) {
        DraftAttachmentRow(files.value) { f -> files.value = files.value - f }
        Row(
            Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 10.dp)
                .clip(RoundedCornerShape(28.dp))
                .background(colors.surfaceContainerHigh)
                // The field has no border of its own, so the pill shows focus.
                .border(2.dp, if (focused) colors.primary else Color.Transparent, RoundedCornerShape(28.dp))
                .padding(6.dp),
            verticalAlignment = Alignment.Bottom,
        ) {
            AttachButton(picker)
            TextField(
                state = text,
                modifier = Modifier.weight(1f).testTag("message-input").contentReceiver { picker.receive(it) }
                    .onPreviewKeyEvent { e ->
                        val plain = !e.isCtrlPressed && !e.isAltPressed && !e.isShiftPressed && !e.isMetaPressed
                        if (previous != null && plain && e.key == Key.DirectionUp && text.text.isEmpty() && files.value.isEmpty()) {
                            if (e.type == KeyEventType.KeyDown) text.setTextAndPlaceCursorAtEnd(previous)
                            true
                        } else {
                            false
                        }
                    },
                lineLimits = TextFieldLineLimits.MultiLine(maxHeightInLines = 6),
                interactionSource = interaction,
                colors = TextFieldDefaults.colors(
                    focusedContainerColor = Color.Transparent,
                    unfocusedContainerColor = Color.Transparent,
                    disabledContainerColor = Color.Transparent,
                    focusedIndicatorColor = Color.Transparent,
                    unfocusedIndicatorColor = Color.Transparent,
                    disabledIndicatorColor = Color.Transparent,
                ),
            )
            trailing()
            SendButton(text.text.isNotBlank() || files.value.isNotEmpty(), onSend, sendOptions)
        }
    }
}

class SendOption(val label: String, val tag: String, val enabled: Boolean, val onClick: () -> Unit)

/**
 * Tap sends. A long press opens [options], and works with an empty message box too, so an option
 * like Fork can run without a message.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SendButton(canSend: Boolean, onSend: () -> Unit, options: List<SendOption>) {
    var menu by remember { mutableStateOf(false) }
    val colors = MaterialTheme.colorScheme
    val tint = if (canSend) colors.onPrimary else colors.onSurface.copy(alpha = 0.38f)
    Box {
        Box(
            Modifier
                .minimumInteractiveComponentSize()
                .size(48.dp)
                .clip(RoundedCornerShape(16.dp))
                .background(if (canSend) colors.primary else colors.onSurface.copy(alpha = 0.08f))
                .combinedClickable(
                    enabled = canSend || options.isNotEmpty(),
                    role = Role.Button,
                    onClickLabel = "Send",
                    onLongClickLabel = if (options.isNotEmpty()) "More ways to send" else null,
                    onLongClick = if (options.isNotEmpty()) ({ menu = true }) else null,
                    onClick = { if (canSend) onSend() },
                )
                .testTag("send"),
            contentAlignment = Alignment.Center,
        ) { Icon(Icons.AutoMirrored.Filled.Send, "Send", tint = tint) }
        // Not focusable, so the message box keeps focus and the keyboard stays up instead of the layout jumping.
        DropdownMenu(menu, { menu = false }, properties = PopupProperties(focusable = false)) {
            options.forEach { o ->
                DropdownMenuItem(
                    text = { Text(o.label) },
                    enabled = o.enabled,
                    modifier = Modifier.testTag(o.tag),
                    onClick = { menu = false; o.onClick() },
                )
            }
        }
    }
}

@Composable
fun SessionScreen(sessionId: String, nav: Nav, snackbar: SnackbarHostState) {
    val state by appState()
    val hub = LocalHub.current
    val actions = LocalActions.current
    val server = state.current ?: return
    DisposableEffect(sessionId, server.key) {
        hub.openSession(sessionId, server.key)
        onDispose { hub.closeSession(sessionId, server.key) }
    }
    val session = server.sessions.firstOrNull { it.id == sessionId }
    val draft = sessionId in server.draftIds
    val view = remember(server.events[sessionId], server.outbox) { buildSessionView(server.events[sessionId].orEmpty(), server.outbox, sessionId) }
    val agentList = agents(server.key)
    val input = remember { TextFieldState(state.prefs[Hub.messageDraftKey(server.key, sessionId)] ?: "") }
    val files = remember { mutableStateOf(Hub.decodeFiles(state.prefs[Hub.messageDraftFilesKey(server.key, sessionId)])) }
    val text = input.text.toString()
    LaunchedEffect(text, files.value) {
        delay(DRAFT_SAVE_DELAY_MS)
        hub.saveMessageDraft(server.key, sessionId, text, files.value)
    }
    DisposableEffect(sessionId, server.key) { onDispose { hub.saveMessageDraft(server.key, sessionId, input.text.toString(), files.value) } }
    var menu by remember { mutableStateOf(false) }
    var renaming by remember { mutableStateOf(false) }
    var askSettle by remember { mutableStateOf<String?>(null) }
    val settle = {
        actions.runAfterCollapse(sessionId, "sessions.settle", json("sessionId" to sessionId), "Settled")
        nav.home()
    }
    var stopAt by remember { mutableStateOf<Long?>(null) }
    var forceStop by remember { mutableStateOf(false) }
    val listState = rememberLazyListState()
    val isSettled = session != null && (view.settled || session.status.wire == "settled")
    val statusNote: Pair<String, String?>? = when {
        session == null -> null
        isSettled -> "Settled. Send a message to reopen it." to "settled-note"
        view.agentStopped -> "The agent stopped. Send a message to start it again." to null
        view.waitingForYou -> "Waiting for you." to null
        else -> null
    }
    val forkNote = session?.forkedFrom?.let { f ->
        if (f.method.wire == "replay") "Forked by replay: the agent was given the history up to the fork." else "Forked from another session."
    }
    // The fork note and status note are list items, so they scroll with the chat instead of pushing it down.
    val rowCount = view.items.size + (if (forkNote != null) 1 else 0) + (if (statusNote != null) 1 else 0)
    val lastUserKey = view.items.lastOrNull { it is ChatItem.User }?.key
    val answerRow = view.items.lastIndex.takeIf { view.items.lastOrNull() is ChatItem.Assistant }?.plus(if (forkNote != null) 1 else 0)
    val turnActive = view.turnRunning && !view.waitingForYou
    val chatScroll = rememberChatScroll(listState, lastUserKey, answerRow, turnActive, rowCount > 0)
    val scope = rememberCoroutineScope()
    val clipboard = LocalClipboard.current
    LaunchedEffect(view.turnRunning, stopAt) {
        forceStop = false
        if (view.turnRunning && stopAt != null) {
            delay(2_000)
            forceStop = true
        }
        if (!view.turnRunning) stopAt = null
    }

    if (session == null) {
        // A fork opens before the server has made it; its session arrives with the command's result.
        val forking = server.outbox.lastOrNull { it.op == "sessions.fork" && it.input.stringField("newSessionId") == sessionId }
        Scaffold(topBar = { BackBar(if (forking != null) "Fork" else "Session", nav) }) { p ->
            Column(Modifier.padding(p).fillMaxSize()) {
                ConnectionBanner(server)
                when {
                    forking == null -> Text("This session is gone.", Modifier.padding(16.dp))
                    forking.status == OutboxStatus.Failed -> Text(
                        "Could not make the fork: ${forking.error?.message ?: "the server refused it"}",
                        Modifier.padding(16.dp).testTag("fork-failed"),
                        color = MaterialTheme.colorScheme.error,
                    )
                    else -> Row(Modifier.padding(16.dp).testTag("forking"), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                        Text("Making the fork…")
                    }
                }
            }
        }
        return
    }

    val hasMessage = text.isNotBlank() || files.value.isNotEmpty()
    val attachmentInputs = files.value.takeIf { it.isNotEmpty() }?.let { f -> JsonArray(f.map { it.toInput() }) }

    fun clearMessage() {
        input.clearText()
        files.value = emptyList()
    }

    // During a turn the server steers when the agent can; `queue` asks it to wait for the turn to end.
    fun send(queue: Boolean = false) {
        if (!hasMessage) return
        hub.perform(
            "sessions.send",
            json(
                "sessionId" to sessionId,
                "messageId" to UUID.randomUUID().toString(),
                "text" to text.trim(),
                "attachments" to attachmentInputs,
                "queue" to (if (queue) true else null),
            ),
            server.key,
        )
        clearMessage()
    }

    /** Forks from the end of the session, sending the message box's contents as the fork's first message. */
    fun fork() {
        val seq = server.events[sessionId]?.lastOrNull()?.sequence
        when {
            view.turnRunning -> actions.tell("Can't fork while the agent is working. Stop the turn or wait for it to finish.")
            draft || seq == null -> actions.tell("Can't fork until the server has this session.")
            else -> {
                val newId = UUID.randomUUID().toString()
                actions.run(
                    "sessions.fork",
                    json(
                        "sessionId" to sessionId,
                        "atSequence" to seq,
                        "newSessionId" to newId,
                        "messageId" to (if (hasMessage) UUID.randomUUID().toString() else null),
                        "text" to text.trim().ifEmpty { null },
                        "attachments" to attachmentInputs,
                    ),
                )
                clearMessage()
                nav.replace(Screen.Session(newId))
            }
        }
    }

    val pending = session.status == SessionStatus.Scheduled
    var scheduling by remember { mutableStateOf<ScheduleChoice?>(null) }
    var schedulePrompt by remember { mutableStateOf<String?>(null) }
    var editingSchedule by remember { mutableStateOf(false) }

    fun schedule() {
        when {
            files.value.isNotEmpty() -> actions.tell("Files can only be scheduled when starting a new session.")
            text.isBlank() -> actions.tell("Type the message to schedule first.")
            else -> {
                schedulePrompt = text.trim()
                editingSchedule = false
                scheduling =ScheduleChoice.default().copy(repeat = ScheduleRepeat.SameSession)
            }
        }
    }

    // Fork and Schedule are never disabled, so they can say why they can't run.
    val sendOptions = listOf(
        SendOption("Queue after this turn", "send-queue", view.turnRunning && hasMessage) { send(queue = true) },
        SendOption(if (hasMessage) "Send in a fork" else "Fork", "send-fork", true) { fork() },
        SendOption("Schedule…", "send-schedule", true) { schedule() },
    )

    Scaffold(
        topBar = {
            val draft = sessionId in server.draftIds
            val tone = statusTone(session, draft, false)
            BackBar(
                view.title ?: session.title,
                nav,
                subtitle = { Text("● " + sessionStatusPhrase(session, draft), color = tone.accent, fontWeight = FontWeight.Medium) },
            ) {
                Box {
                    BarIconButton(Icons.Default.MoreVert, "More", Modifier.testTag("session-menu")) { menu = true }
                    DropdownMenu(menu, { menu = false }) {
                        DropdownMenuItem(text = { Text("New session") }, modifier = Modifier.testTag("new-session-here"), onClick = {
                            menu = false
                            nav.go(Screen.NewSession(session.projectId ?: server.projects.firstOrNull { it.kind == ProjectKind.Home }?.id))
                        })
                        DropdownMenuItem(text = { Text("Rename") }, onClick = { menu = false; renaming = true })
                        DropdownMenuItem(text = { Text("Copy link") }, modifier = Modifier.testTag("copy-link"), onClick = {
                            menu = false
                            scope.launch { clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("Session link", SessionLink(server.key, sessionId).toString()))) }
                        })
                        DropdownMenuItem(text = { Text("Terminal") }, onClick = { menu = false; nav.go(Screen.Terminal(sessionId)) })
                        if (pending) {
                            // Nothing to settle before it starts.
                        } else if (isSettled) {
                            DropdownMenuItem(text = { Text("Unsettle") }, modifier = Modifier.testTag("unsettle"), onClick = {
                                menu = false
                                actions.run("sessions.reopen", json("sessionId" to sessionId), "Unsettled")
                                actions.rowMotions[sessionId] = RowMotion.Expand
                            })
                        } else {
                            DropdownMenuItem(text = { Text("Settle") }, modifier = Modifier.testTag("settle"), onClick = {
                                menu = false
                                val warning = settleWarning(session.status)
                                if (warning != null) askSettle = warning else settle()
                            })
                        }
                        DropdownMenuItem(text = { Text("Delete") }, onClick = {
                            menu = false
                            actions.run("sessions.delete", json("sessionId" to sessionId), "Moved to the trash")
                            nav.back()
                        })
                    }
                }
            }
        },
        snackbarHost = { AppSnackbarHost(snackbar) },
    ) { padding ->
        Column(Modifier.padding(padding).fillMaxSize().imePadding()) {
            ConnectionBanner(server)
            Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(start = 14.dp, end = 14.dp, bottom = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                AgentMenu(session.nextConfig ?: session.config, session.nextConfig != null, agentList) { p ->
                    actions.run("sessions.configure", json("sessionId" to sessionId, "config" to ProtocolJson.encodeToJsonElement(AgentConfigPatch.serializer(), p)), "Applies from the next turn")
                }
                val project = server.projects.firstOrNull { it.id == session.projectId }
                Pill(onClick = project?.let { p -> { nav.go(Screen.Project(p.id)) } }) {
                    ProjectIcon(project, 16.dp, fallback = false)
                    Text(project?.name ?: "No project")
                }
            }
            Box(Modifier.weight(1f).fillMaxWidth()) {
                LazyColumn(Modifier.fillMaxSize().testTag("chat"), state = listState) {
                    forkNote?.let { item(key = "note:fork") { Note(it) } }
                    items(view.items, key = { it.key }) { item -> ChatRow(item, sessionId, server) }
                    statusNote?.let { (text, tag) ->
                        item(key = "note:status") { Note(text, if (tag != null) Modifier.testTag(tag) else Modifier) }
                    }
                }
                if (listState.canScrollForward) {
                    SmallFloatingActionButton(
                        onClick = {
                            scope.launch {
                                listState.animateScrollToItem((rowCount - 1).coerceAtLeast(0))
                                chatScroll.jumpedToBottom()
                            }
                        },
                        modifier = Modifier.align(Alignment.BottomEnd).padding(12.dp).testTag("jump-to-bottom"),
                    ) { Icon(Icons.Default.ArrowDownward, "Jump to bottom") }
                }
            }
            session.schedule?.let { s ->
                ScheduleCard(
                    s,
                    started = !pending,
                    onEdit = { schedulePrompt = s.prompt; editingSchedule = true; scheduling = ScheduleChoice.from(s) },
                    onStop = {
                        if (pending) {
                            actions.run("sessions.delete", json("sessionId" to sessionId), "Cancelled")
                            nav.back()
                        } else {
                            actions.run("sessions.schedule", json("sessionId" to sessionId), "Schedule stopped")
                        }
                    },
                    targetTitle = s.afterSettled?.let { settleTargetTitle(server.sessions, it) },
                    onOpenTarget = { s.afterSettled?.let { nav.go(Screen.Session(it)) } },
                )
            }
            // A session that hasn't started takes no messages; its schedule card says what it will send.
            if (!pending) MessageBox(input, files, { send() }, sendOptions, previous = view.previousMessage()) {
                if (view.turnRunning) {
                    // An icon, not a text button, so switching to it doesn't narrow the text field.
                    if (forceStop) {
                        IconButton(onClick = { hub.perform("sessions.stop", json("sessionId" to sessionId, "force" to true), server.key) }, modifier = Modifier.testTag("force-stop")) {
                            Icon(Icons.Default.Cancel, "Force stop", tint = MaterialTheme.colorScheme.error)
                        }
                    } else {
                        IconButton(onClick = {
                            stopAt = System.currentTimeMillis()
                            hub.perform("sessions.stop", json("sessionId" to sessionId), server.key)
                        }, modifier = Modifier.testTag("stop")) { Icon(Icons.Default.Stop, "Stop") }
                    }
                }
            }
        }
    }

    askSettle?.let { warning ->
        SettleConfirmDialog(warning, onSettle = { askSettle = null; settle() }, onCancel = { askSettle = null })
    }

    if (renaming) {
        RenameDialog(session.title, { renaming = false }) { t ->
            actions.run("sessions.rename", json("sessionId" to sessionId, "title" to t), "Renamed")
        }
    }

    scheduling?.let { initial ->
        val editing = editingSchedule
        val candidates = settleCandidates(server.sessions, session.projectId) { id -> id == sessionId || id in server.draftIds || id in server.sessionDrafts }
        ScheduleDialog(initial, allowNewSession = pending, candidates = candidates, onDismiss = { scheduling = null }, prompt = schedulePrompt) { c, prompt ->
            actions.run(
                "sessions.schedule",
                json(
                    "sessionId" to sessionId,
                    "schedule" to ProtocolJson.encodeToJsonElement(ScheduleInput.serializer(), c.toInput()),
                    "prompt" to prompt,
                ),
                if (editing) "Schedule changed" else "Scheduled",
            )
            if (!editing) clearMessage()
        }
    }
}

@Composable
fun Note(text: String, modifier: Modifier = Modifier) {
    Text(
        text,
        modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp)
            .clip(MaterialTheme.shapes.medium).background(MaterialTheme.colorScheme.surfaceContainerHigh)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

@Composable
fun RenameDialog(current: String, onDismiss: () -> Unit, onSave: (String) -> Unit) {
    var value by remember { mutableStateOf(current) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Rename") },
        text = { OutlinedTextField(value, { value = it }, singleLine = true, modifier = Modifier.testTag("rename-input")) },
        confirmButton = { TextButton(onClick = { onSave(value.trim()); onDismiss() }, enabled = value.isNotBlank()) { Text("Save") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

@Composable
private fun ChatRow(item: ChatItem, sessionId: String, server: ServerState) {
    val hub = LocalHub.current
    val pad = Modifier.padding(horizontal = 12.dp, vertical = 4.dp)
    when (item) {
        is ChatItem.User -> Column(pad.fillMaxWidth(), horizontalAlignment = Alignment.End) {
            if (item.text.isNotBlank()) {
                SelectionContainer {
                    Text(
                        item.text,
                        Modifier.widthIn(max = 300.dp)
                            .background(MaterialTheme.colorScheme.primary, RoundedCornerShape(topStart = 22.dp, topEnd = 22.dp, bottomEnd = 6.dp, bottomStart = 22.dp))
                            .padding(horizontal = 15.dp, vertical = 11.dp)
                            .testTag("user-message"),
                        color = MaterialTheme.colorScheme.onPrimary,
                    )
                }
                CopyButton(item.text)
            }
            item.attachments.forEach { f ->
                Row(
                    Modifier.padding(top = 4.dp).widthIn(max = 300.dp)
                        .background(MaterialTheme.colorScheme.secondaryContainer, MaterialTheme.shapes.small)
                        .padding(horizontal = 10.dp, vertical = 7.dp).testTag("message-attachment"),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    FileIcon(f.mimeType)
                    Text(f.name + (f.size?.let { " · ${formatSize(it)}" } ?: ""), style = MaterialTheme.typography.bodySmall, maxLines = 1)
                }
            }
            item.error?.let {
                Text(
                    it,
                    Modifier.padding(top = 4.dp).widthIn(max = 320.dp).testTag("message-error"),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                val outboxItem = server.outbox.firstOrNull { o -> o.lane == sessionId && (o.input.stringField("messageId") == item.key.removePrefix("u:")) }
                if (item.status != OutboxStatus.Sent) {
                    Text(statusLabel(item.status), style = MaterialTheme.typography.labelSmall, modifier = Modifier.testTag("message-status"))
                    if (item.status == OutboxStatus.Failed && outboxItem != null) {
                        TextButton(onClick = { hub.retry(outboxItem.commandId, server.key) }) { Text("Retry") }
                        TextButton(onClick = { hub.dismiss(outboxItem.commandId, server.key) }, modifier = Modifier.testTag("discard-message")) { Text("Discard") }
                    }
                }
                when (item.delivery) {
                    "steered" -> Text("Steered the running turn", style = MaterialTheme.typography.labelSmall)
                    "queued" -> Text("Queued for the next turn", style = MaterialTheme.typography.labelSmall)
                }
            }
        }
        is ChatItem.Assistant -> Column(pad.fillMaxWidth()) {
            SelectionContainer { Markdown(item.text, Modifier.testTag("assistant-message")) }
            CopyButton(item.text)
        }
        is ChatItem.Reasoning -> {
            var open by remember { mutableStateOf(false) }
            Text(
                if (open) item.text else "Thinking…",
                pad.clickable { open = !open },
                style = MaterialTheme.typography.bodySmall,
                fontStyle = FontStyle.Italic,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        is ChatItem.Tool -> {
            var open by remember { mutableStateOf(false) }
            val colors = MaterialTheme.colorScheme
            val status = LocalStatusColors.current
            // A chip while closed, so a run of tool calls stays compact; full width once opened.
            Surface(
                onClick = { open = !open },
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 2.dp).then(if (open) Modifier.fillMaxWidth() else Modifier),
                shape = MaterialTheme.shapes.small,
                color = if (item.isError) colors.errorContainer else colors.surfaceContainerHigh,
                contentColor = if (item.isError) colors.onErrorContainer else colors.onSurfaceVariant,
            ) {
                Column(Modifier.padding(horizontal = 10.dp, vertical = 6.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        // A fixed-size slot, so the row keeps its height and the title stays put when the tool finishes.
                        Box(Modifier.size(14.dp), contentAlignment = Alignment.Center) {
                            when {
                                !item.done -> CircularProgressIndicator(Modifier.size(12.dp), strokeWidth = 2.dp)
                                item.isError -> Icon(Icons.Default.Error, null, Modifier.size(14.dp), tint = colors.error)
                                else -> Box(Modifier.size(7.dp).clip(CircleShape).background(status.unsettled.accent))
                            }
                        }
                        Text(toolNameText(item.name, item.title), style = MaterialTheme.typography.labelMedium)
                    }
                    if (open && item.output != null) {
                        Text(item.output!!.take(4000), Modifier.padding(top = 6.dp), fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, color = colors.onSurface)
                    }
                }
            }
        }
        is ChatItem.Files -> Surface(pad, shape = MaterialTheme.shapes.medium, color = MaterialTheme.colorScheme.surfaceContainerHigh) {
            Column(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(if (item.changes.size == 1) "Changed 1 file" else "Changed ${item.changes.size} files", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                item.changes.forEach { c -> Text("${c.kind.wire} ${c.path}", fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall) }
            }
        }
        is ChatItem.Plan -> Surface(pad.fillMaxWidth(), shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.surfaceContainerHigh) {
            Column(Modifier.padding(horizontal = 16.dp, vertical = 14.dp)) {
                val done = item.entries.count { it.status == PlanStatus.Completed }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text("Plan", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                    Text("$done of ${item.entries.size}", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                LinearProgressIndicator(
                    progress = { if (item.entries.isEmpty()) 0f else done.toFloat() / item.entries.size },
                    modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
                    drawStopIndicator = {},
                )
                item.entries.forEach { e ->
                    val mark = when (e.status) {
                        PlanStatus.Completed -> "✓"
                        PlanStatus.InProgress -> "▸"
                        PlanStatus.Pending -> "○"
                    }
                    Text(
                        "$mark ${e.text}",
                        style = MaterialTheme.typography.bodySmall,
                        fontWeight = if (e.status == PlanStatus.InProgress) FontWeight.SemiBold else null,
                        color = if (e.status == PlanStatus.Completed) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
                    )
                }
            }
        }
        is ChatItem.Approval -> ApprovalCard(item, sessionId, server, pad)
        is ChatItem.Notice -> Text(
            item.text,
            pad.fillMaxWidth(),
            style = MaterialTheme.typography.labelMedium,
            color = if (item.level == NoticeLevel.Error) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun CopyButton(text: String) {
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    // Android shows its own confirmation when something is copied.
    IconButton(
        onClick = { scope.launch { clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("Message", text))) } },
        modifier = Modifier.size(32.dp).testTag("copy-message"),
    ) { Icon(Icons.Default.ContentCopy, "Copy", Modifier.size(16.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant) }
}

@Composable
private fun ApprovalCard(item: ChatItem.Approval, sessionId: String, server: ServerState, modifier: Modifier) {
    val hub = LocalHub.current
    val answers = remember { mutableStateMapOf<String, String>() }
    // Kept as a set so labels that contain ", " still toggle correctly; joined into `answers` on each change.
    val picked = remember { mutableStateMapOf<String, Set<String>>() }
    // An answer still in the outbox counts as answered here, so it isn't sent twice.
    val sentAnswer = server.outbox.firstOrNull { it.op == "approvals.answer" && it.input.stringField("requestId") == item.requestId }
    val answered = item.resolvedWith ?: sentAnswer?.input?.stringField("optionId")
    val given = item.answers
        ?: ((sentAnswer?.input as? JsonObject)?.get("answers") as? JsonObject)?.mapNotNull { (k, v) -> (v as? JsonPrimitive)?.contentOrNull?.let { k to it } }?.toMap()
        ?: emptyMap()
    val tone = if (answered == null) LocalStatusColors.current.waiting else LocalStatusColors.current.neutral
    Surface(modifier.fillMaxWidth().testTag("approval"), shape = MaterialTheme.shapes.large, color = tone.container, contentColor = tone.onContainer) {
        Column(Modifier.padding(horizontal = 16.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (answered == null) Text("Needs your answer", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold, color = tone.accent)
            Text(item.title, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
            item.detail?.let {
                Text(
                    it,
                    Modifier.fillMaxWidth().clip(MaterialTheme.shapes.small).background(MaterialTheme.colorScheme.surface.copy(alpha = 0.7f)).padding(horizontal = 10.dp, vertical = 8.dp),
                    fontFamily = FontFamily.Monospace,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            val enabled = answered == null
            val input = @Composable { q: Question, onPicked: () -> Unit ->
                QuestionInput(
                    q,
                    answer = answers[q.id] ?: given[q.id] ?: "",
                    picked = picked[q.id] ?: given[q.id]?.split(", ")?.toSet() ?: emptySet(),
                    enabled = enabled,
                    onAnswer = { answers[q.id] = it },
                    onChoose = { answers[q.id] = it; onPicked() },
                    onToggle = { c ->
                        val now = (picked[q.id] ?: emptySet()).let { if (c in it) it - c else it + c }
                        picked[q.id] = now
                        answers[q.id] = q.choices.orEmpty().filter { it in now }.joinToString(", ")
                    },
                )
            }
            if (item.questions.size > 1) {
                QuestionCarousel(item.questions, answered = { q -> !(answers[q.id] ?: given[q.id]).isNullOrBlank() }, input)
            } else {
                item.questions.forEach { input(it) {} }
            }
            if (answered != null) {
                // For questions, the option is always "Send", so show what was chosen.
                val chosen = item.questions.mapNotNull { q -> given[q.id]?.takeIf { it.isNotBlank() } }
                val label = chosen.joinToString(", ").ifEmpty { item.options.firstOrNull { it.id == answered }?.label ?: answered }
                Text("Answered: $label" + if (item.resolvedWith == null) " (${statusLabel(sentAnswer!!.status).lowercase()})" else "", style = MaterialTheme.typography.labelLarge)
            } else {
                val allAnswered = item.questions.all { q -> !answers[q.id].isNullOrBlank() }
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    item.options.forEach { o ->
                        val onClick = {
                            hub.perform(
                                "approvals.answer",
                                json("sessionId" to sessionId, "requestId" to item.requestId, "optionId" to o.id, "answers" to answers.takeIf { it.isNotEmpty() }?.let { a -> JsonObject(a.mapValues { JsonPrimitive(it.value) }) }),
                                server.key,
                            )
                            Unit
                        }
                        if (o.kind == ApprovalOptionKind.Deny) {
                            Button(
                                onClick = onClick,
                                modifier = Modifier.testTag("option-${o.id}"),
                                shape = MaterialTheme.shapes.medium,
                                colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.surface.copy(alpha = 0.8f), contentColor = tone.accent),
                            ) { Text(o.label) }
                        } else {
                            Button(
                                onClick = onClick,
                                modifier = Modifier.testTag("option-${o.id}"),
                                enabled = o.kind != ApprovalOptionKind.Allow || allAnswered,
                                shape = MaterialTheme.shapes.medium,
                                colors = ButtonDefaults.buttonColors(containerColor = tone.accent, contentColor = tone.onAccent),
                            ) { Text(o.label) }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun QuestionInput(
    q: Question,
    answer: String,
    picked: Set<String>,
    enabled: Boolean,
    onAnswer: (String) -> Unit,
    onChoose: (String) -> Unit,
    onToggle: (String) -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(q.prompt, style = MaterialTheme.typography.bodyMedium)
        val choices = q.choices
        if (choices.isNullOrEmpty()) {
            OutlinedTextField(answer, onAnswer, enabled = enabled, modifier = Modifier.fillMaxWidth())
        } else {
            if (q.multiSelect == true) Text("Pick any", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                choices.forEach { c ->
                    val multi = q.multiSelect == true
                    FilterChip(
                        selected = if (multi) c in picked else answer == c,
                        onClick = { if (multi) onToggle(c) else onChoose(c) },
                        label = { Text(c) },
                        leadingIcon = if (multi && c in picked) ({ Icon(Icons.Default.Check, null, Modifier.size(16.dp)) }) else null,
                        enabled = enabled,
                        modifier = Modifier.testTag("choice-${q.id}-$c"),
                    )
                }
            }
        }
    }
}

/** One question at a time, with tabs and Back/Next, so several questions don't stack into a long card. */
@Composable
private fun QuestionCarousel(
    questions: List<Question>,
    answered: (Question) -> Boolean,
    input: @Composable (Question, onPicked: () -> Unit) -> Unit,
) {
    val pager = rememberPagerState { questions.size }
    val scope = rememberCoroutineScope()
    val goTo = { page: Int -> scope.launch { pager.animateScrollToPage(page) }; Unit }
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        questions.forEachIndexed { i, q ->
            FilterChip(
                selected = pager.currentPage == i,
                onClick = { goTo(i) },
                label = { Text(q.header ?: "${i + 1}") },
                leadingIcon = if (answered(q)) ({ Icon(Icons.Default.Check, null, Modifier.size(16.dp)) }) else null,
                modifier = Modifier.testTag("question-tab-$i"),
            )
        }
    }
    HorizontalPager(pager, verticalAlignment = Alignment.Top, pageSpacing = 16.dp, modifier = Modifier.fillMaxWidth()) { page ->
        val q = questions[page]
        // A single choice moves on to the next question.
        input(q) { if (page < questions.lastIndex) goTo(page + 1) }
    }
    Row(verticalAlignment = Alignment.CenterVertically) {
        TextButton(onClick = { goTo(pager.currentPage - 1) }, enabled = pager.currentPage > 0) { Text("Back") }
        Text(
            "${pager.currentPage + 1} of ${questions.size}",
            Modifier.weight(1f),
            style = MaterialTheme.typography.labelMedium,
            textAlign = TextAlign.Center,
        )
        TextButton(onClick = { goTo(pager.currentPage + 1) }, enabled = pager.currentPage < questions.lastIndex, modifier = Modifier.testTag("question-next")) { Text("Next") }
    }
}
