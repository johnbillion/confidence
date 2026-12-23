package com.johnbillion.confidence.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.johnbillion.confidence.protocol.AgentConfig
import com.johnbillion.confidence.protocol.AgentConfigPatch
import com.johnbillion.confidence.protocol.AgentInfo
import com.johnbillion.confidence.protocol.AgentsListOutput
import com.johnbillion.confidence.protocol.PermissionMode
import com.johnbillion.confidence.protocol.ProtocolJson
import com.johnbillion.confidence.protocol.modelGroups

/** Agents this server can run, cached from the last connection so they can be picked offline. */
@Composable
fun agents(serverKey: String): List<AgentInfo> {
    val state by appState()
    val raw = state.prefs["agents:$serverKey"] ?: return emptyList()
    return remember(raw) { runCatching { ProtocolJson.decodeFromString(AgentsListOutput.serializer(), raw).agents }.getOrDefault(emptyList()) }
}

fun permissionLabel(p: PermissionMode) = when (p) {
    PermissionMode.Ask -> "Ask before edits and commands"
    PermissionMode.AcceptEdits -> "Edit freely, ask before commands"
    PermissionMode.Full -> "Never ask"
}

fun configSummary(c: AgentConfig, agents: List<AgentInfo>): String {
    val a = agents.firstOrNull { it.id == c.agent }
    val model = c.model?.let { m -> a?.models?.firstOrNull { it.id == m }?.name ?: m }
    return listOfNotNull(a?.name ?: c.agent.ifEmpty { "Default agent" }, model, c.effort).joinToString(" · ")
}

/**
 * The one small dropdown for agent, model, effort and permissions. It lives in the toolbar, never
 * in the message box. Each pick is sent as a patch; for a running session it applies from the next turn.
 */
@Composable
fun AgentMenu(config: AgentConfig, pending: Boolean, agents: List<AgentInfo>, onPatch: (AgentConfigPatch) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        Pill(onClick = { open = true }, modifier = Modifier.testTag("agent-menu")) {
            Text(configSummary(config, agents) + if (pending) " (next turn)" else "", maxLines = 1)
            Icon(Icons.Default.ArrowDropDown, null, Modifier.size(18.dp))
        }
        DropdownMenu(open, { open = false }) {
            val current = agents.firstOrNull { it.id == config.agent }
            Header("Agent")
            val agentChoices = agents.filter { it.available }.ifEmpty { listOfNotNull(current) }
            for (a in agentChoices) Choice(a.name, a.id == config.agent) { onPatch(AgentConfigPatch(agent = a.id)) }
            if (current != null && current.models.isNotEmpty()) {
                HorizontalDivider()
                Header("Model")
                Choice("Default", config.model == null) { onPatch(AgentConfigPatch(model = "")) }
                for (g in modelGroups(current.models)) {
                    SubHeader(g.label)
                    for (m in g.models) Choice(m.name, m.id == config.model, m.tags.orEmpty()) { onPatch(AgentConfigPatch(model = m.id)) }
                }
            }
            if (current != null && current.efforts.isNotEmpty()) {
                HorizontalDivider()
                Header("Effort")
                Choice("Default", config.effort == null) { onPatch(AgentConfigPatch(effort = "")) }
                for (e in current.efforts) Choice(e, e == config.effort) { onPatch(AgentConfigPatch(effort = e)) }
            }
            HorizontalDivider()
            Header("Permissions")
            for (p in PermissionMode.entries) Choice(permissionLabel(p), p == config.permissions) { onPatch(AgentConfigPatch(permissions = p)) }
        }
    }
}

@Composable
private fun Header(text: String) {
    DropdownMenuItem(text = { Text(text, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary) }, onClick = {}, enabled = false)
}

/** A heading inside a section, lined up with the choices' text, such as a model tier under Model. */
@Composable
private fun SubHeader(text: String) {
    Text(
        text,
        Modifier.padding(start = 48.dp, end = 12.dp, top = 8.dp, bottom = 2.dp),
        style = MaterialTheme.typography.labelSmall,
        fontWeight = FontWeight.SemiBold,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

@Composable
private fun Choice(label: String, selected: Boolean, badges: List<String> = emptyList(), onClick: () -> Unit) {
    DropdownMenuItem(
        text = {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(label)
                for (b in badges) TagBadge(b)
            }
        },
        onClick = onClick,
        leadingIcon = { if (selected) Icon(Icons.Default.Check, "Selected") else Box {} },
    )
}

/** A small label on a row, such as a model's specialty. */
@Composable
fun TagBadge(text: String) {
    Text(
        text,
        Modifier.clip(MaterialTheme.shapes.extraSmall).background(MaterialTheme.colorScheme.secondaryContainer).padding(horizontal = 6.dp, vertical = 1.dp),
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSecondaryContainer,
        maxLines = 1,
    )
}

/** Applies a patch locally, the way the server does (an empty model or effort means the default). */
fun AgentConfig.apply(p: AgentConfigPatch): AgentConfig {
    var c = this
    if (p.agent != null && p.agent != agent) c = c.copy(agent = p.agent!!, model = null, effort = null)
    if (p.model != null) c = c.copy(model = p.model!!.ifEmpty { null })
    if (p.effort != null) c = c.copy(effort = p.effort!!.ifEmpty { null })
    if (p.permissions != null) c = c.copy(permissions = p.permissions!!)
    return c
}
