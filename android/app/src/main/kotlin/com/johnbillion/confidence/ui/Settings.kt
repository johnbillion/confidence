package com.johnbillion.confidence.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.johnbillion.confidence.DeviceState
import com.johnbillion.confidence.protocol.OperationKind
import com.johnbillion.confidence.protocol.Operations
import com.johnbillion.confidence.protocol.ProtocolJson
import com.johnbillion.confidence.protocol.SettingEntry
import com.johnbillion.confidence.protocol.SettingType
import com.johnbillion.confidence.protocol.SettingsListOutput
import com.johnbillion.confidence.protocol.UndoEntry
import com.johnbillion.confidence.protocol.UndoListOutput
import com.johnbillion.confidence.sync.OutboxStatus
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

@Composable
fun SettingsScreen(nav: Nav, snackbar: SnackbarHostState) {
    val state by appState()
    val hub = LocalHub.current
    val actions = LocalActions.current
    val context = LocalContext.current
    val server = state.current ?: return
    LaunchedEffect(server.connected) {
        if (server.connected) {
            DeviceState.report(context, hub, server.key)
            hub.refreshSettings(server.key)
        }
    }
    val raw = state.prefs["settings:${server.key}"]
    val settings = remember(raw) { raw?.let { runCatching { ProtocolJson.decodeFromString(SettingsListOutput.serializer(), it).settings }.getOrNull() }.orEmpty() }
    // Settings changes still in the outbox show at once.
    val pending = server.outbox.filter { it.op == "settings.set" && it.status != OutboxStatus.Sent && it.status != OutboxStatus.Failed }
    fun shown(e: SettingEntry): SettingEntry {
        val p = pending.lastOrNull { (it.input as? kotlinx.serialization.json.JsonObject)?.let { o -> (o["key"] as? JsonPrimitive)?.content == e.key && (o["scope"] as? JsonPrimitive)?.content == e.scope } == true }
        return p?.let { e.copy(value = (it.input as kotlinx.serialization.json.JsonObject)["value"]!!) } ?: e
    }
    val deviceScope = server.deviceId?.let { "device:$it" }
    val device = settings.filter { it.scope == deviceScope }.map(::shown)
    val serverSettings = settings.filter { it.scope == "server" }.map(::shown)

    Scaffold(topBar = { BackBar("Settings", nav) }, snackbarHost = { SnackbarHost(snackbar) }) { padding ->
        LazyColumn(Modifier.padding(padding).fillMaxSize()) {
            item { ConnectionBanner(server) }
            if (settings.isEmpty()) item { Text("Settings show once the app has connected.", Modifier.padding(16.dp)) }
            if (device.isNotEmpty()) {
                item { SectionTitle("This device") }
                items(device, key = { it.scope + it.key }) { e -> SettingRow(e, deviceSetting = true) { v -> actions.run("settings.set", json("key" to e.key, "scope" to e.scope, "value" to v), "Setting changed") } }
            }
            if (serverSettings.isNotEmpty()) {
                item { SectionTitle("Agents and sessions") }
                items(serverSettings, key = { it.scope + it.key }) { e -> SettingRow(e, deviceSetting = false) { v -> actions.run("settings.set", json("key" to e.key, "scope" to e.scope, "value" to v), "Setting changed") } }
            }
            item { SectionTitle("History") }
            item { ListItem(headlineContent = { Text("Undo history") }, supportingContent = { Text("Undo earlier changes") }, modifier = Modifier.clickable { nav.go(Screen.UndoHistory) }) }
            item { SectionTitle("Waiting to send") }
            val waiting = server.outbox.filter { it.status != OutboxStatus.Sent }
            if (waiting.isEmpty()) item { Text("Nothing waiting.", Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) }
            items(waiting, key = { it.commandId }) { o ->
                ListItem(
                    headlineContent = { Text(opLabel(o.op)) },
                    supportingContent = { Text(statusLabel(o.status) + (o.error?.let { ": ${it.message}" } ?: "")) },
                    trailingContent = if (o.status == OutboxStatus.Failed) ({ TextButton(onClick = { hub.retry(o.commandId, server.key) }) { Text("Retry") } }) else null,
                )
            }
            item { SectionTitle(if (state.servers.size > 1) "Servers" else "More") }
            if (state.servers.size > 1) {
                items(state.servers, key = { "srv:" + it.key }) { s ->
                    ListItem(
                        headlineContent = { Text(s.name) },
                        supportingContent = { Text(s.url) },
                        trailingContent = if (s.key == server.key) ({ Text("Current") }) else ({ TextButton(onClick = { hub.setCurrentServer(s.key) }) { Text("Use") } }),
                    )
                }
            }
            item { ListItem(headlineContent = { Text("Add another server") }, modifier = Modifier.clickable { nav.go(Screen.AddServer) }) }
        }
    }
}

@Composable
private fun SettingRow(e: SettingEntry, deviceSetting: Boolean, onSet: (JsonElement) -> Unit) {
    val context = LocalContext.current
    var menu by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
        Text(e.description, style = MaterialTheme.typography.bodyLarge)
        val canEditHere = e.systemScreen == null
        if (deviceSetting) {
            Text("Wanted: ${e.value.display()} · On this phone: ${e.actual.display()}", style = MaterialTheme.typography.bodySmall)
            if (e.systemScreen != null && e.actual != null && e.actual != e.value) {
                // Only the user can change this, in Android's own settings.
                TextButton(onClick = { DeviceState.intentFor(context, e.systemScreen!!)?.let { runCatching { context.startActivity(it) } } }) { Text("Open Android settings") }
            }
        }
        if (canEditHere || !deviceSetting) {
            when (e.type) {
                SettingType.Boolean -> Switch(checked = (e.value as? JsonPrimitive)?.booleanOrNull == true, onCheckedChange = { onSet(JsonPrimitive(it)) })
                SettingType.Enum -> Box {
                    TextButton(onClick = { menu = true }) { Text(e.value.display()) }
                    DropdownMenu(menu, { menu = false }) {
                        e.allowed.orEmpty().forEach { a -> DropdownMenuItem(text = { Text(a) }, onClick = { menu = false; onSet(JsonPrimitive(a)) }) }
                    }
                }
                SettingType.String, SettingType.Integer -> TextButton(onClick = { editing = true }) { Text(e.value.display()) }
            }
        }
    }
    if (editing) {
        var value by remember { mutableStateOf((e.value as? JsonPrimitive)?.content.orEmpty()) }
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { editing = false },
            title = { Text(e.key) },
            text = { OutlinedTextField(value, { value = it }, singleLine = true) },
            confirmButton = {
                TextButton(onClick = {
                    editing = false
                    onSet(if (e.type == SettingType.Integer) JsonPrimitive(value.toLongOrNull() ?: 0) else JsonPrimitive(value))
                }) { Text("Save") }
            },
            dismissButton = { TextButton(onClick = { editing = false }) { Text("Cancel") } },
        )
    }
}

@Composable
fun UndoHistoryScreen(nav: Nav, snackbar: SnackbarHostState) {
    val state by appState()
    val hub = LocalHub.current
    val actions = LocalActions.current
    val server = state.current ?: return
    var entries by remember { mutableStateOf<List<UndoEntry>?>(null) }
    var reload by remember { mutableIntStateOf(0) }
    LaunchedEffect(server.connected, reload) {
        if (server.connected) hub.request("undo.list", json("limit" to 100), server.key) { r ->
            if (r.ok && r.output != null) entries = ProtocolJson.decodeFromJsonElement(UndoListOutput.serializer(), r.output!!).entries
        }
    }
    LaunchedEffect(Unit) { hub.topics.collect { if (it == "undo") reload++ } }
    // Reversible actions still in the outbox: undoing them cancels them before they are sent.
    val queued = server.outbox.filter { Operations.all[it.op]?.kind == OperationKind.Reversible && it.status == OutboxStatus.Queued }
    Scaffold(topBar = { BackBar("Undo history", nav) }, snackbarHost = { SnackbarHost(snackbar) }) { padding ->
        LazyColumn(Modifier.padding(padding).fillMaxSize()) {
            item { ConnectionBanner(server) }
            items(queued, key = { it.commandId }) { o ->
                ListItem(
                    headlineContent = { Text(opLabel(o.op)) },
                    supportingContent = { Text("Not sent yet") },
                    trailingContent = { TextButton(onClick = { hub.undo(o.commandId, server.key) }) { Text("Undo") } },
                )
            }
            if (entries == null && queued.isEmpty()) item { Text(if (server.connected) "Loading…" else "Connect to see earlier changes.", Modifier.padding(16.dp)) }
            items(entries.orEmpty(), key = { it.undoId }) { e ->
                ListItem(
                    headlineContent = { Text(e.description) },
                    supportingContent = { Text("${ago(e.createdAt)}${if (e.actor.wire == "agent") " · by an agent" else ""}") },
                    trailingContent = {
                        if (e.undone) Text("Undone") else TextButton(onClick = { actions.run("undo.run", json("undoId" to e.undoId)) }) { Text("Undo") }
                    },
                )
            }
        }
    }
}

@Composable
fun AddServerScreen(first: Boolean, nav: Nav) {
    val hub = LocalHub.current
    var address by remember { mutableStateOf("") }
    val content = @Composable { modifier: Modifier ->
        Column(modifier.padding(24.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            if (first) Text("Confidence", style = MaterialTheme.typography.headlineMedium)
            Text("Enter the server's Tailscale name, for example box.tail1234.ts.net. Tailscale must be on.")
            OutlinedTextField(address, { address = it }, label = { Text("Server address") }, singleLine = true, modifier = Modifier.fillMaxWidth().testTag("server-address"))
            Button(onClick = {
                hub.addServer(address.trim(), null)
                if (!first) nav.back()
            }, enabled = address.isNotBlank()) { Text("Connect") }
        }
    }
    if (first) Scaffold { p -> content(Modifier.padding(p)) } else Scaffold(topBar = { BackBar("Add a server", nav) }) { p -> content(Modifier.padding(p)) }
}
