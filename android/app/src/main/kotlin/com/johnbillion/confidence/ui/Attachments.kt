package com.johnbillion.confidence.ui

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.content.TransferableContent
import androidx.compose.foundation.content.consume
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AttachFile
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.InputChip
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.johnbillion.confidence.DraftAttachment
import com.johnbillion.confidence.data.AttachmentTooLarge
import com.johnbillion.confidence.data.MAX_ATTACHMENTS
import com.johnbillion.confidence.data.MAX_ATTACHMENT_BYTES
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Picked and pasted files for one message box: copies them in and adds them to [files]. */
class AttachmentPicker(val pick: () -> Unit, val add: (List<Uri>) -> Unit) {
    /** For the text field's content receiver: takes pasted or keyboard-inserted files, leaves text. */
    @OptIn(ExperimentalFoundationApi::class)
    fun receive(content: TransferableContent): TransferableContent? {
        val uris = mutableListOf<Uri>()
        val rest = content.consume { item -> item.uri?.also { uris += it } != null }
        if (uris.isNotEmpty()) add(uris)
        return rest
    }
}

@Composable
fun rememberAttachmentPicker(files: MutableState<List<DraftAttachment>>): AttachmentPicker {
    val hub = LocalHub.current
    val actions = LocalActions.current
    val resolver = LocalContext.current.contentResolver
    val scope = rememberCoroutineScope()
    val state = rememberUpdatedState(files)
    val add: (List<Uri>) -> Unit = { uris ->
        scope.launch {
            for (uri in uris) {
                val current = state.value.value
                if (current.size >= MAX_ATTACHMENTS) {
                    actions.tell("Attach at most $MAX_ATTACHMENTS files to one message")
                    break
                }
                val budget = MAX_ATTACHMENT_BYTES - current.sumOf { it.size }
                val added = withContext(Dispatchers.IO) { runCatching { hub.attachments.import(resolver, uri, budget) } }
                added.onSuccess { a -> state.value.value = state.value.value + a }
                added.onFailure { e ->
                    actions.tell(
                        if (e is AttachmentTooLarge) "${e.name} is too large: a message can carry ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB of files"
                        else "Couldn't attach the file: ${e.message}",
                    )
                }
            }
        }
    }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris -> if (uris.isNotEmpty()) add(uris) }
    return AttachmentPicker(pick = { launcher.launch(arrayOf("*/*")) }, add = add)
}

@Composable
fun AttachButton(picker: AttachmentPicker) {
    IconButton(onClick = picker.pick, modifier = Modifier.testTag("attach")) { Icon(Icons.Default.AttachFile, "Attach a file") }
}

/** The files waiting to go with the message, each with a button to take it off. */
@Composable
fun DraftAttachmentRow(files: List<DraftAttachment>, onRemove: (DraftAttachment) -> Unit) {
    if (files.isEmpty()) return
    Row(
        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        files.forEach { f ->
            InputChip(
                selected = false,
                onClick = { onRemove(f) },
                label = { Text("${f.name} · ${formatSize(f.size)}", maxLines = 1) },
                leadingIcon = { FileIcon(f.mimeType) },
                trailingIcon = { Icon(Icons.Default.Close, "Remove ${f.name}", Modifier.size(16.dp)) },
                modifier = Modifier.testTag("draft-attachment"),
            )
        }
    }
}

@Composable
fun FileIcon(mimeType: String) {
    Icon(if (mimeType.startsWith("image/")) Icons.Outlined.Image else Icons.Outlined.Description, null, Modifier.size(18.dp))
}

fun formatSize(bytes: Long): String = when {
    bytes < 1024 -> "$bytes B"
    bytes < 1024 * 1024 -> "${bytes / 1024} KB"
    else -> "%.1f MB".format(bytes / 1024.0 / 1024.0)
}
