package com.johnbillion.confidence.ui

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.Dp
import com.johnbillion.confidence.protocol.Project
import com.johnbillion.confidence.protocol.ProjectsIconOutput
import com.johnbillion.confidence.protocol.ProtocolJson
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlin.coroutines.resume
import java.io.File

/** Decoded icons, observed so every row showing a project updates when its icon arrives. */
private val decoded = mutableStateMapOf<String, ImageBitmap>()

/** Icons being loaded, so a list of rows loads each one once. */
private val loading = mutableSetOf<String>()

/**
 * The icon the server found in the project folder, cached on the device by its hash. Shows
 * [placeholder] while there is none, else [fallback] (a folder by default), or nothing when [fallback] is false.
 */
@Composable
fun ProjectIcon(project: Project?, size: Dp, modifier: Modifier = Modifier, fallback: Boolean = true, placeholder: (@Composable () -> Unit)? = null) {
    val info = project?.icon
    val context = LocalContext.current
    val hub = LocalHub.current
    val key = info?.let { "${project.id}-${it.hash}" }
    LaunchedEffect(key) {
        if (key == null || key in decoded || !loading.add(key)) return@LaunchedEffect
        try {
            val file = File(context.filesDir, "project-icons/$key")
            withContext(Dispatchers.IO) { decode(file) }?.let {
                decoded[key] = it
                return@LaunchedEffect
            }
            // A request made before the connection is up fails at once, so keep trying for a while.
            repeat(30) {
                val r =suspendCancellableCoroutine { c -> hub.request("projects.icon", json("projectId" to project.id)) { c.resume(it) } }
                if (r.ok) {
                    val out = r.output?.let { runCatching { ProtocolJson.decodeFromJsonElement(ProjectsIconOutput.serializer(), it) }.getOrNull() } ?: return@LaunchedEffect
                    withContext(Dispatchers.IO) {
                        val bytes = runCatching { Base64.decode(out.data, Base64.DEFAULT) }.getOrNull() ?: return@withContext null
                        file.parentFile?.mkdirs()
                        file.writeBytes(bytes)
                        decode(file)
                    }?.let { decoded[key] = it }
                    return@LaunchedEffect
                }
                if (r.error?.code != "offline") return@LaunchedEffect
                delay(2_000)
            }
        } finally {
            loading.remove(key)
        }
    }
    val b = key?.let { decoded[it] }
    when {
        b != null -> Image(b, null, modifier.size(size).clip(RoundedCornerShape(size / 5)).testTag("project-icon"))
        placeholder != null -> placeholder()
        fallback -> Icon(Icons.Outlined.Folder, null, modifier.size(size), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        else -> Box(modifier)
    }
}

private fun decode(file: File): ImageBitmap? =
    if (file.exists()) BitmapFactory.decodeFile(file.path)?.let { scaled(it).asImageBitmap() } else null

/** Launcher icons can be large; nothing here draws bigger than this. */
private fun scaled(b: Bitmap, max: Int = 192): Bitmap =
    if (b.width <= max && b.height <= max) b else Bitmap.createScaledBitmap(b, max, max * b.height / b.width.coerceAtLeast(1), true)
