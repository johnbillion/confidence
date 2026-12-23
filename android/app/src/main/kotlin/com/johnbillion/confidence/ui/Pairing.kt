package com.johnbillion.confidence.ui

import android.content.Context
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.johnbillion.confidence.protocol.PairingLink
import kotlinx.coroutines.launch

/** Reads QR codes. The real one uses the camera; tests use a fake. */
interface QrScanner {
    /** Whether [Camera] needs the camera permission before it is shown. */
    val needsCameraPermission: Boolean

    /** A live camera view that calls [onText] with the text of every QR code it sees. */
    @Composable
    fun Camera(onText: (String) -> Unit, modifier: Modifier)

    /** The text of the QR code in a picked image, or null if there is none. */
    suspend fun decodeImage(context: Context, uri: Uri): String?
}

val LocalQrScanner = compositionLocalOf<QrScanner> { error("No QrScanner") }

private enum class Mode { Choose, Scan, Paste, Manual }

/**
 * First run, and "Add another server" in settings. Pairing uses the link from `confidence pair`:
 * scanned, read from a picked image, or pasted. Typing an address is a hidden fallback.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PairScreen(first: Boolean, nav: Nav) {
    val hub = LocalHub.current
    val actions = LocalActions.current
    val scanner = LocalQrScanner.current
    val context = LocalContext.current
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    var mode by remember { mutableStateOf(Mode.Choose) }
    var error by remember { mutableStateOf<String?>(null) }
    var text by remember { mutableStateOf("") }
    var menu by remember { mutableStateOf(false) }
    var connecting by remember { mutableStateOf(false) }

    fun done(name: String) {
        if (!first) {
            actions.tell("Paired with $name")
            nav.back()
        }
    }

    fun tryPairingLink(value: String?): Boolean = when (val r = PairingLink.parse(value)) {
        is PairingLink.Result.Ok -> {
            hub.pair(r.link)
            done(r.link.name)
            true
        }
        is PairingLink.Result.Bad -> {
            error = r.reason
            false
        }
    }

    // Returns true when the value is a pairing link or a web app URL, even while the URL is still connecting.
    fun tryLink(value: String?): Boolean {
        val url = PairingLink.webAppUrl(value) ?: return tryPairingLink(value)
        if (connecting) return true
        connecting = true
        error = null
        hub.pairWithUrl(url) { link, reason ->
            scope.launch {
                connecting = false
                if (link != null) done(link.name) else error = "Couldn't connect to $url: $reason"
            }
        }
        return true
    }

    val camera = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) {
            error = null
            mode = Mode.Scan
        } else {
            error = "Confidence needs the camera to scan. You can choose a QR code image or paste the link instead."
        }
    }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        if (uri != null) scope.launch {
            val found = scanner.decodeImage(context, uri)
            if (found == null) error = "No QR code found in that image." else tryLink(found)
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(if (first) "Confidence" else "Add a server") },
                navigationIcon = {
                    if (!first || mode != Mode.Choose) {
                        IconButton(onClick = { if (mode != Mode.Choose) mode = Mode.Choose else nav.back() }) {
                            Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back")
                        }
                    }
                },
                actions = {
                    IconButton(onClick = { menu = true }, modifier = Modifier.testTag("pair-menu")) { Icon(Icons.Default.MoreVert, "More") }
                    DropdownMenu(menu, { menu = false }) {
                        DropdownMenuItem(text = { Text("Type the address instead") }, onClick = {
                            menu = false
                            error = null
                            text = ""
                            mode = Mode.Manual
                        }, modifier = Modifier.testTag("manual-entry"))
                    }
                },
            )
        },
    ) { p ->
        Column(
            Modifier.padding(p).padding(24.dp).verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            when (mode) {
                Mode.Choose -> {
                    Text("Pair with your server", style = MaterialTheme.typography.titleLarge)
                    Text("On the server, run confidence pair. It shows a QR code and a link. Tailscale must be on, on this phone and on the server.")
                    Button(onClick = {
                        error = null
                        if (scanner.needsCameraPermission) camera.launch(android.Manifest.permission.CAMERA) else mode = Mode.Scan
                    }, modifier = Modifier.fillMaxWidth().testTag("scan")) { Text("Scan the QR code") }
                    OutlinedButton(onClick = {
                        error = null
                        picker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                    }, modifier = Modifier.fillMaxWidth().testTag("choose-image")) { Text("Choose a QR code image") }
                    OutlinedButton(onClick = {
                        error = null
                        scope.launch {
                            val clip = clipboard.getClipEntry()?.clipData?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString()
                            text = clip?.trim()?.takeIf { it.startsWith("confidence://", ignoreCase = true) || PairingLink.webAppUrl(it) != null }.orEmpty()
                            mode = Mode.Paste
                        }
                    }, modifier = Modifier.fillMaxWidth().testTag("paste-link")) { Text("Paste the link or web app address") }
                }
                Mode.Scan -> {
                    Text("Point the camera at the QR code from confidence pair.")
                    Box(Modifier.fillMaxWidth().aspectRatio(1f)) {
                        scanner.Camera(onText = { found ->
                            if (mode == Mode.Scan && !tryLink(found)) error = "That QR code isn't a Confidence pairing code."
                        }, modifier = Modifier.fillMaxWidth().aspectRatio(1f))
                    }
                }
                Mode.Paste -> {
                    OutlinedTextField(text, { text = it; error = null }, label = { Text("Pairing link or web app address") }, placeholder = { Text("confidence://pair?… or https://…") }, modifier = Modifier.fillMaxWidth().testTag("link-input"))
                    Button(onClick = { tryLink(text) }, enabled = text.isNotBlank() && !connecting, modifier = Modifier.testTag("pair")) { Text(if (connecting) "Connecting…" else "Pair") }
                }
                Mode.Manual -> {
                    Text("Only if you can't use a pairing link. Enter the server's Tailscale address, for example box.tail1234.ts.net or box.tail1234.ts.net:7443.")
                    OutlinedTextField(text, { text = it }, label = { Text("Server address") }, singleLine = true, modifier = Modifier.fillMaxWidth().testTag("server-address"))
                    Button(onClick = {
                        hub.addServer(text.trim(), null)
                        done(text.trim().substringBefore('.'))
                    }, enabled = text.isNotBlank(), modifier = Modifier.testTag("connect")) { Text("Connect") }
                }
            }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("pair-error")) }
        }
    }
}

/** Shown when a confidence://pair link is opened from outside the app. */
@Composable
fun PairLinkDialog(link: String, onDone: () -> Unit) {
    val hub = LocalHub.current
    val actions = LocalActions.current
    when (val r = PairingLink.parse(link)) {
        is PairingLink.Result.Ok -> AlertDialog(
            onDismissRequest = onDone,
            title = { Text("Pair with ${r.link.name}?") },
            text = { Text("Confidence will connect to ${r.link.url}. Only use links from your own server.") },
            confirmButton = {
                TextButton(onClick = {
                    hub.pair(r.link)
                    actions.tell("Paired with ${r.link.name}")
                    onDone()
                }, modifier = Modifier.testTag("pair-yes")) { Text("Pair") }
            },
            dismissButton = { TextButton(onClick = onDone, modifier = Modifier.testTag("pair-no")) { Text("Cancel") } },
        )
        is PairingLink.Result.Bad -> AlertDialog(
            onDismissRequest = onDone,
            title = { Text("Can't pair") },
            text = { Text(r.reason) },
            confirmButton = { TextButton(onClick = onDone) { Text("OK") } },
        )
    }
}

/** A scanner without a camera, for tests that don't scan. */
object NoCamera : QrScanner {
    override val needsCameraPermission = false

    @Composable
    override fun Camera(onText: (String) -> Unit, modifier: Modifier) {
        Text("Scanning isn't available on this phone. Choose a QR code image or paste the link instead.", modifier)
    }

    override suspend fun decodeImage(context: Context, uri: Uri): String? = null
}
