package com.johnbillion.confidence.device

import android.app.Notification
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import kotlin.concurrent.thread

/** Each paired server's https address by id, kept for answering from a notification with the app closed. */
object ServerUrls {
    private const val PREFS = "servers"

    fun save(context: Context, servers: Map<String, String>) {
        val editor = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().clear()
        servers.forEach { (id, url) -> editor.putString(id, url) }
        editor.apply()
    }

    fun get(context: Context, id: String): String? = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(id, null)
}

/**
 * A button per choice on a question's notification. The server only sends choices for a question
 * that takes one of at most three short choices; anything else gets a plain notification.
 */
object QuickReply {
    private val KEYS = listOf("requestId", "optionId", "questionId", "choices")

    fun actions(context: Context, data: Map<String, String>, tag: String): List<Notification.Action> {
        val server = data["serverId"] ?: return emptyList()
        if (data["sessionId"] == null || KEYS.any { data[it] == null } || ServerUrls.get(context, server) == null) return emptyList()
        val choices = runCatching { JSONArray(data["choices"]) }.getOrNull() ?: return emptyList()
        // The server checks these too; this keeps an older server from adding buttons Android cuts off.
        if (choices.length() !in 1..3) return emptyList()
        return (0 until choices.length()).map { i ->
            val choice = choices.getString(i)
            val intent = Intent(context, AnswerReceiver::class.java)
                .putExtra(AnswerReceiver.DATA, Bundle().apply { data.forEach { (k, v) -> putString(k, v) } })
                .putExtra(AnswerReceiver.CHOICE, choice)
            val pending = PendingIntent.getBroadcast(context, "$tag#$i".hashCode(), intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            Notification.Action.Builder(null, choice, pending).build()
        }
    }

    /** The notification's data without its choices, so it shows with no buttons. */
    fun without(data: Map<String, String>): Map<String, String> = data - KEYS.toSet()
}

/** Sends a choice picked on a notification straight to the server, without opening the app. */
class AnswerReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val bundle = intent.getBundleExtra(DATA) ?: return
        val choice = intent.getStringExtra(CHOICE) ?: return
        val data = bundle.keySet().associateWith { bundle.getString(it) ?: "" }
        val plain = QuickReply.without(data)
        val tag = PushService.tag(data)
        PushService.show(context, plain + ("body" to "Sending “$choice”…"), quiet = true, buttons = false)
        val pending = goAsync()
        thread {
            try {
                val error = send(context, data, choice)
                if (error == null) {
                    context.getSystemService(android.app.NotificationManager::class.java).cancel(tag, 0)
                } else {
                    Log.w("Confidence", "Answering from a notification failed: $error")
                    PushService.show(context, plain + ("body" to "Couldn’t send “$choice”: $error Open the session to answer there."), quiet = true)
                }
            } finally {
                pending.finish()
            }
        }
    }

    /** Null when the server took the answer, or what went wrong. */
    private fun send(context: Context, data: Map<String, String>, choice: String): String? {
        val url = ServerUrls.get(context, data["serverId"]!!) ?: return "This server isn’t paired."
        val command = JSONObject()
            .put("type", "command")
            .put("commandId", "c-${UUID.randomUUID()}")
            .put("op", "approvals.answer")
            .put(
                "input",
                JSONObject()
                    .put("sessionId", data["sessionId"])
                    .put("requestId", data["requestId"])
                    .put("optionId", data["optionId"])
                    .put("answers", JSONObject().put(data["questionId"]!!, choice)),
            )
        return runCatching {
            val conn = URL("${url.trimEnd('/')}/command").openConnection() as HttpURLConnection
            try {
                conn.requestMethod = "POST"
                // A broadcast gets about ten seconds before Android gives up on it.
                conn.connectTimeout = 8_000
                conn.readTimeout = 8_000
                conn.doOutput = true
                conn.setRequestProperty("content-type", "application/json")
                conn.outputStream.use { it.write(command.toString().toByteArray()) }
                val status = conn.responseCode
                val text = (if (status < 400) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
                val body = runCatching { JSONObject(text) }.getOrNull()
                when {
                    status != 200 -> body?.optString("error")?.takeIf { it.isNotEmpty() }?.let { "$it." } ?: "The server said $status."
                    body?.optBoolean("ok") == true -> null
                    else -> body?.optJSONObject("error")?.optString("message")?.takeIf { it.isNotEmpty() }?.let { "$it." } ?: "The server refused it."
                }
            } finally {
                conn.disconnect()
            }
        }.getOrElse { "The server can’t be reached." }
    }

    companion object {
        const val DATA = "data"
        const val CHOICE = "choice"
    }
}
