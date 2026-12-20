package com.johnbillion.confidence.data

import android.content.ContentResolver
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import com.johnbillion.confidence.DraftAttachment
import com.johnbillion.confidence.sync.AttachmentSource
import java.io.File
import java.io.IOException
import java.util.UUID

/** Keep in step with MAX_ATTACHMENT_BYTES on the server. */
const val MAX_ATTACHMENT_BYTES = 10L * 1024 * 1024
const val MAX_ATTACHMENTS = 10

class AttachmentTooLarge(val name: String) : IOException("$name is too large")

/**
 * Files attached to drafts and queued messages, copied into the app's own storage as soon as they
 * are picked or pasted. A content URI's read permission ends with the activity, and a message
 * may wait in the outbox for days, so the app keeps its own copy until the message is sent.
 */
class AttachmentFiles(private val dir: File) : AttachmentSource {
    private fun file(id: String): File? = id.takeIf { SAFE_ID.matches(it) }?.let { File(dir, it) }

    override fun read(id: String): ByteArray? = file(id)?.takeIf { it.isFile }?.readBytes()

    /**
     * Copies a picked or pasted file. [budget] is how many bytes the message may still take.
     * Call off the main thread.
     */
    fun import(resolver: ContentResolver, uri: Uri, budget: Long = MAX_ATTACHMENT_BYTES): DraftAttachment {
        val name = displayName(resolver, uri)
        val mimeType = resolver.getType(uri)
            ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase())
            ?: "application/octet-stream"
        dir.mkdirs()
        val id = UUID.randomUUID().toString()
        val target = File(dir, id)
        var size = 0L
        try {
            val input = resolver.openInputStream(uri) ?: throw IOException("Can't open $name")
            input.use { inp ->
                target.outputStream().use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = inp.read(buf)
                        if (n < 0) break
                        size += n
                        if (size > budget) throw AttachmentTooLarge(name)
                        out.write(buf, 0, n)
                    }
                }
            }
        } catch (e: IOException) {
            target.delete()
            throw e
        }
        return DraftAttachment(id, name, mimeType, size)
    }

    fun delete(id: String) {
        file(id)?.delete()
    }

    /**
     * Deletes files no draft or unsent message refers to. Files younger than [graceMs] stay, since
     * one just picked is copied before its draft is saved.
     */
    fun collect(referenced: Set<String>, now: Long = System.currentTimeMillis(), graceMs: Long = 60_000) {
        dir.listFiles()?.forEach { f ->
            if (f.name !in referenced && now - f.lastModified() > graceMs) f.delete()
        }
    }

    private fun displayName(resolver: ContentResolver, uri: Uri): String {
        val fromProvider = runCatching {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0) else null
            }
        }.getOrNull()
        val name = fromProvider ?: uri.lastPathSegment?.substringAfterLast('/')
        if (!name.isNullOrBlank()) return name
        val ext = resolver.getType(uri)?.let { MimeTypeMap.getSingleton().getExtensionFromMimeType(it) }
        return if (ext != null) "pasted.$ext" else "pasted"
    }

    companion object {
        private val SAFE_ID = Regex("[A-Za-z0-9_-]{1,100}")
    }
}
