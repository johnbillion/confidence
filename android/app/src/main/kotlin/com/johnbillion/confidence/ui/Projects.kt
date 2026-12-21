package com.johnbillion.confidence.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.PrimaryTabRow
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.johnbillion.confidence.protocol.FsListOutput
import com.johnbillion.confidence.protocol.ProjectKind
import com.johnbillion.confidence.protocol.ProtocolJson

@Composable
fun ProjectScreen(projectId: String, nav: Nav, snackbar: SnackbarHostState) {
    val state by appState()
    val actions = LocalActions.current
    val server = state.current ?: return
    val project = server.projects.firstOrNull { it.id == projectId }
    var menu by remember { mutableStateOf(false) }
    var renaming by remember { mutableStateOf(false) }
    if (project == null) {
        Scaffold(topBar = { BackBar("Project", nav) }) { p -> Text("This project is gone.", Modifier.padding(p).padding(16.dp)) }
        return
    }
    val isHome = project.kind == ProjectKind.Home
    val sessions = server.sessions.filter { it.trashedAt == null && if (isHome) it.projectId == null else it.projectId == projectId }
    Scaffold(
        topBar = {
            BackBar(project.name, nav, icon = { ProjectBadge(project, 32.dp) }) {
                // "No project" can't be renamed or removed.
                if (!isHome) Box {
                    BarIconButton(Icons.Default.MoreVert, "More") { menu = true }
                    DropdownMenu(menu, { menu = false }) {
                        DropdownMenuItem(text = { Text("Rename") }, onClick = { menu = false; renaming = true })
                        DropdownMenuItem(text = { Text("Remove") }, onClick = {
                            menu = false
                            actions.run("projects.remove", json("projectId" to projectId), "Removed ${project.name}")
                            nav.back()
                        })
                    }
                }
            }
        },
        snackbarHost = { AppSnackbarHost(snackbar) },
        floatingActionButton = {
            ExtendedFloatingActionButton(
                onClick = { nav.go(Screen.NewSession(projectId)) },
                icon = { Icon(Icons.Default.Add, null) },
                text = { Text("New session", fontWeight = FontWeight.SemiBold) },
                shape = RoundedCornerShape(20.dp),
                containerColor = MaterialTheme.colorScheme.primary,
                contentColor = MaterialTheme.colorScheme.onPrimary,
            )
        },
    ) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            ConnectionBanner(server)
            Text(
                if (isHome) "Sessions without a project share one folder: ${project.path}" else project.path,
                Modifier.padding(horizontal = 22.dp, vertical = 8.dp),
                style = MaterialTheme.typography.bodySmall,
                fontFamily = FontFamily.Monospace,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            LazyColumn(contentPadding = PaddingValues(bottom = 96.dp)) {
                items(sessions, key = { it.id }) { s -> SwipeableSessionRow(s, server, nav, showProject = false, keptOnStatusChange = true) }
            }
        }
    }
    if (renaming) RenameDialog(project.name, { renaming = false }) { n -> actions.run("projects.rename", json("projectId" to projectId, "name" to n), "Renamed") }
}

@Composable
fun NewProjectScreen(nav: Nav, snackbar: SnackbarHostState) {
    val state by appState()
    val actions = LocalActions.current
    val server = state.current ?: return
    var tab by remember { mutableStateOf(0) }
    var name by remember { mutableStateOf("") }
    var url by remember { mutableStateOf("") }
    var gitInit by remember { mutableStateOf(true) }
    var folder by remember { mutableStateOf<String?>(null) }
    var picking by remember { mutableStateOf(false) }
    val tabs = listOf("New", "Clone", "Existing folder")

    Scaffold(topBar = { BackBar("Add project", nav) }, snackbarHost = { AppSnackbarHost(snackbar) }) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            ConnectionBanner(server)
            PrimaryTabRow(selectedTabIndex = tab) {
                tabs.forEachIndexed { i, t -> Tab(selected = tab == i, onClick = { tab = i; folder = null }, text = { Text(t) }) }
            }
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (tab == 1) OutlinedTextField(url, { url = it }, label = { Text("Repository URL") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                if (tab != 2) OutlinedTextField(name, { name = it }, label = { Text(if (tab == 1) "Folder name (optional)" else "Name") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                if (tab == 0) Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(gitInit, { gitInit = it })
                    Text("Make it a git repository")
                }
                Text(if (tab == 2) "Folder" else "Put it in", style = MaterialTheme.typography.labelLarge)
                OutlinedButton(onClick = { picking = true }, enabled = server.connected, modifier = Modifier.testTag("pick-folder")) {
                    Text(folder ?: if (server.connected) "Choose a folder" else "Connect to choose a folder")
                }
                val ready = folder != null && when (tab) {
                    0 -> name.isNotBlank()
                    1 -> url.isNotBlank()
                    else -> true
                }
                Button(
                    enabled = ready,
                    onClick = {
                        when (tab) {
                            0 -> actions.run("projects.create", json("parentPath" to folder, "name" to name.trim(), "gitInit" to gitInit))
                            1 -> actions.run("projects.clone", json("url" to url.trim(), "parentPath" to folder, "name" to name.trim().ifEmpty { null }))
                            else -> actions.run("projects.add", json("path" to folder))
                        }
                        nav.back()
                    },
                ) { Text(tabs[tab].let { if (it == "Existing folder") "Add" else if (it == "New") "Create" else "Clone" }) }
            }
        }
    }
    if (picking) FolderPicker({ picking = false }) { folder = it; picking = false }
}

/** Browses folders on the server, starting in the home folder. */
@Composable
fun FolderPicker(onDismiss: () -> Unit, onPick: (String) -> Unit) {
    val hub = LocalHub.current
    var path by remember { mutableStateOf<String?>(null) }
    var listing by remember { mutableStateOf<FsListOutput?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(path) {
        hub.request("fs.list", json("path" to path)) { r ->
            if (r.ok && r.output != null) {
                listing = ProtocolJson.decodeFromJsonElement(FsListOutput.serializer(), r.output!!)
                error = null
            } else {
                error = r.error?.message ?: "Couldn't list folders"
            }
        }
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(listing?.path ?: "Folders") },
        text = {
            Column {
                error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                LazyColumn(Modifier.heightIn(max = 400.dp)) {
                    listing?.parent?.let { parent -> item { ListItem(modifier = Modifier.clickable { path = parent }) { Text("..") } } }
                    items(listing?.entries.orEmpty().filter { it.isDir }, key = { it.path }) { e ->
                        ListItem(
                            supportingContent = if (e.isGitRepo == true) ({ Text("git repository") }) else null,
                            modifier = Modifier.clickable { path = e.path },
                        ) { Text(e.name) }
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = { listing?.path?.let(onPick) }, enabled = listing != null) { Text("Choose this folder") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

@Composable
fun TrashScreen(nav: Nav, snackbar: SnackbarHostState) {
    val state by appState()
    val hub = LocalHub.current
    val actions = LocalActions.current
    val server = state.current ?: return
    val sessions = server.sessions.filter { it.trashedAt != null }.sortedByDescending { it.trashedAt }
    val projects = server.projects.filter { it.trashedAt != null }
    Scaffold(topBar = { BackBar("Trash", nav) }, snackbarHost = { AppSnackbarHost(snackbar) }) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            ConnectionBanner(server)
            Text("Items here are deleted for good after 30 days.", Modifier.padding(16.dp), style = MaterialTheme.typography.bodyMedium)
            LazyColumn {
                if (sessions.isEmpty() && projects.isEmpty()) item { Text("The trash is empty.", Modifier.padding(16.dp)) }
                items(sessions, key = { "s:" + it.id }) { s ->
                    ListItem(
                        supportingContent = { Text(daysLeft(s.purgeAt), Modifier.testTag("days-left")) },
                        trailingContent = {
                            Row {
                                TextButton(onClick = { actions.run("sessions.restore", json("sessionId" to s.id), "Restored") }) { Text("Restore") }
                                // Permanent: the hub asks "Are you sure?" before anything is queued.
                                TextButton(onClick = { hub.perform("sessions.purge", json("sessionId" to s.id), server.key) }, modifier = Modifier.testTag("purge")) { Text("Delete") }
                            }
                        },
                    ) { Text(s.title, maxLines = 1) }
                }
                items(projects, key = { "p:" + it.id }) { p ->
                    ListItem(
                        supportingContent = { Text("Project · ${daysLeft(p.purgeAt)}") },
                        trailingContent = { TextButton(onClick = { actions.run("projects.restore", json("projectId" to p.id), "Restored ${p.name}") }) { Text("Restore") } },
                    ) { Text(p.name) }
                }
            }
        }
    }
}

fun daysLeft(purgeAt: Long?, now: Long = System.currentTimeMillis()): String {
    if (purgeAt == null) return ""
    val dayMs = 24L * 60 * 60 * 1000
    val days = ((purgeAt - now).coerceAtLeast(0) + dayMs - 1) / dayMs
    return when (days) {
        0L -> "Deleted today"
        1L -> "1 day left"
        else -> "$days days left"
    }
}
