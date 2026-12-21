package com.johnbillion.confidence.ui

import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle

private val mcpName = Regex("^mcp__(.+?)__(.+)$")

/**
 * An MCP tool's name split for showing: `mcp__confidence_session__wait_for_tasks` gives
 * `"confidence" to " session: wait for tasks"`, the first part shown in bold. Null for other tools.
 */
fun mcpToolLabel(name: String): Pair<String, String>? {
    val m = mcpName.find(name) ?: return null
    val words = m.groupValues[1].split('_')
    return words.first() to words.drop(1).joinToString("") { " $it" } + ": " + m.groupValues[2].replace('_', ' ')
}

/** A tool card's name: its title, else the tool's name, with an MCP tool's server in bold. */
fun toolNameText(name: String, title: String?): AnnotatedString {
    if (!title.isNullOrEmpty()) return AnnotatedString(title)
    val (lead, rest) = mcpToolLabel(name) ?: return AnnotatedString(name)
    return buildAnnotatedString {
        withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append(lead) }
        append(rest)
    }
}
