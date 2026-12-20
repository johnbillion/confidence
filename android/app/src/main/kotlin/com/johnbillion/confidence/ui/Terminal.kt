package com.johnbillion.confidence.ui

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.johnbillion.confidence.protocol.TerminalAttachMessage
import com.johnbillion.confidence.protocol.TerminalDetachMessage
import com.johnbillion.confidence.protocol.TerminalExitMessage
import com.johnbillion.confidence.protocol.TerminalInputMessage
import com.johnbillion.confidence.protocol.TerminalOpenOutput
import com.johnbillion.confidence.protocol.TerminalOutputMessage
import com.johnbillion.confidence.protocol.ProtocolJson

private val ansi = Regex("\u001B(\\[[0-?]*[ -/]*[@-~]|\\][^\u0007\u001B]*(\u0007|\u001B\\\\)|[@-Z\\\\-_])")
private const val MAX_CHARS = 200_000

/** Plain text from terminal output: escape codes removed, carriage returns before newlines dropped. */
fun plainTerminalText(s: String): String = ansi.replace(s, "").replace("\r\n", "\n").replace("\r", "")

/**
 * The session's terminal. The shell runs on the server and keeps running when the app is away;
 * on (re)connect the screen attaches from the last offset it has and the server replays the rest.
 */
@Composable
fun TerminalScreen(sessionId: String, nav: Nav) {
    val state by appState()
    val hub = LocalHub.current
    val server = state.current ?: return
    var terminalId by remember { mutableStateOf<String?>(null) }
    var output by remember { mutableStateOf("") }
    var end by remember { mutableLongStateOf(0L) }
    var exited by remember { mutableStateOf<Long?>(null) }
    var input by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    val scroll = rememberScrollState()

    LaunchedEffect(server.connected) {
        if (!server.connected) return@LaunchedEffect
        hub.request("terminal.open", json("sessionId" to sessionId, "cols" to 80, "rows" to 40), server.key) { r ->
            if (!r.ok || r.output == null) {
                error = r.error?.message ?: "Couldn't open the terminal"
                return@request
            }
            val t = ProtocolJson.decodeFromJsonElement(TerminalOpenOutput.serializer(), r.output!!).terminal
            terminalId = t.terminalId
            exited = null
            error = null
            hub.sendRaw(TerminalAttachMessage(terminalId = t.terminalId, afterOffset = end), server.key)
        }
    }
    LaunchedEffect(Unit) {
        hub.terminal.collect { ev ->
            when (val m = ev.message) {
                is TerminalOutputMessage -> if (m.terminalId == terminalId) {
                    val skip = (end - m.offset).coerceIn(0, m.data.length.toLong()).toInt()
                    if (skip < m.data.length) {
                        output = (output + plainTerminalText(m.data.substring(skip))).takeLast(MAX_CHARS)
                        end = m.offset + m.data.length
                    }
                }
                is TerminalExitMessage -> if (m.terminalId == terminalId) exited = m.exitCode
                else -> Unit
            }
        }
    }
    LaunchedEffect(output) { scroll.scrollTo(scroll.maxValue) }
    DisposableEffect(Unit) { onDispose { terminalId?.let { hub.sendRaw(TerminalDetachMessage(terminalId = it), server.key) } } }

    fun send(data: String) {
        val id = terminalId ?: return
        hub.sendRaw(TerminalInputMessage(terminalId = id, data = data), server.key)
    }

    Scaffold(topBar = { BackBar("Terminal", nav) }) { padding ->
        Column(Modifier.padding(padding).fillMaxSize().imePadding()) {
            ConnectionBanner(server)
            error?.let { Note(it) }
            exited?.let { Note("The shell exited ($it). Open the terminal again to start a new one.") }
            Text(
                output,
                Modifier.weight(1f).fillMaxWidth().verticalScroll(scroll).horizontalScroll(rememberScrollState()).padding(8.dp),
                fontFamily = FontFamily.Monospace,
                fontSize = 12.sp,
                style = MaterialTheme.typography.bodySmall,
            )
            Row {
                TextButton(onClick = { send("\u0003") }) { Text("Ctrl-C") }
                TextButton(onClick = { send("\t") }) { Text("Tab") }
                TextButton(onClick = { send("\u001B[A") }) { Text("↑") }
            }
            OutlinedTextField(
                input,
                { input = it },
                Modifier.fillMaxWidth().padding(8.dp),
                placeholder = { Text("Command") },
                singleLine = true,
                textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                keyboardActions = KeyboardActions(onSend = {
                    send(input + "\r")
                    input = ""
                }),
            )
        }
    }
}
