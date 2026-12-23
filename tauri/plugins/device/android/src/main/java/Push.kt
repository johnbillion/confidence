package com.johnbillion.confidence.device

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Log
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/** The Firebase installation ID (FID), which only arrives through [PushService.onRegistered]. */
object PushToken {
    @Volatile
    private var fid: String? = null
    private val waiting = mutableListOf<(String?) -> Unit>()

    /** Tells the web app when Firebase changes the FID, so it registers the new one. */
    @Volatile
    var onChange: ((String) -> Unit)? = null

    /** Calls back with the FID, or null when this build has no Firebase config or registering failed. */
    fun get(context: Context, callback: (String?) -> Unit) {
        if (FirebaseApp.getApps(context).isEmpty()) {
            Log.i("Confidence", "This build has no google-services.json, so push is off")
            return callback(null)
        }
        fid?.let { return callback(it) }
        synchronized(waiting) { waiting += callback }
        // Calls onRegistered even when already registered.
        FirebaseMessaging.getInstance().register().addOnFailureListener {
            Log.w("Confidence", "Push registration failed", it)
            done(null)
        }
    }

    fun done(fid: String?) {
        val changed = fid != null && fid != this.fid
        if (fid != null) this.fid = fid
        val callbacks = synchronized(waiting) { waiting.toList().also { waiting.clear() } }
        callbacks.forEach { it(fid) }
        if (changed && callbacks.isEmpty()) onChange?.invoke(fid!!)
    }
}

/**
 * Receives the server's data messages. Firebase starts this service with the app closed too; it
 * runs without the WebView, so it can show a notification but can't sync.
 */
class PushService : FirebaseMessagingService() {
    override fun onRegistered(fid: String) = PushToken.done(fid)

    override fun onMessageReceived(message: RemoteMessage) {
        val data = message.data
        val server = data["serverId"]
        val session = data["sessionId"]
        // The server sends only to the device you are using, so only the session on screen is skipped.
        if (server != null && session != null && DeviceState.onScreen == "$server/$session") return
        show(this, data)
    }

    companion object {
        fun sessionLink(server: String, session: String): String =
            "confidence://session?server=${Uri.encode(server)}&id=${Uri.encode(session)}"

        fun clear(context: Context, sessionOnScreen: String?) {
            val parts = sessionOnScreen?.split("/", limit = 2) ?: return
            if (parts.size != 2) return
            context.getSystemService(NotificationManager::class.java)
                .cancel(sessionLink(parts[0], parts[1]), 0)
        }

        private fun link(data: Map<String, String>): String? {
            val server = data["serverId"]
            val session = data["sessionId"]
            return if (server != null && session != null) sessionLink(server, session) else null
        }

        /** One notification per session: a newer push for it replaces the last. */
        fun tag(data: Map<String, String>): String = link(data) ?: "push"

        /**
         * `quiet` updates a notification already showing without sounding again. `buttons` false
         * leaves out every button, for the moment an answer is being sent.
         */
        fun show(context: Context, data: Map<String, String>, quiet: Boolean = false, buttons: Boolean = true) {
            val title = data["title"] ?: return
            val nm = context.getSystemService(NotificationManager::class.java)
            if (!nm.areNotificationsEnabled()) return
            DeviceState.ensureChannel(context)
            val link = link(data)
            val intent = context.packageManager.getLaunchIntentForPackage(context.packageName)!!
            if (link != null) intent.setAction(Intent.ACTION_VIEW).setData(Uri.parse(link))
            val tag = tag(data)
            val open = PendingIntent.getActivity(context, tag.hashCode(), intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            val builder = Notification.Builder(context, SESSIONS_CHANNEL)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(title)
                .setContentText(data["body"])
                // Expanded, the whole question shows rather than one line of it.
                .setStyle(Notification.BigTextStyle().bigText(data["body"]))
                .setContentIntent(open)
                .setAutoCancel(true)
                .setOnlyAlertOnce(quiet)
                .setCategory(if (data["kind"] == "turnEnded") Notification.CATEGORY_STATUS else Notification.CATEGORY_REMINDER)
            if (buttons) {
                val answers = QuickReply.actions(context, data, tag)
                answers.forEach { builder.addAction(it) }
                // Does what tapping the notification does, but says so.
                if (answers.isEmpty() && link != null) builder.addAction(Notification.Action.Builder(null, "Open session", open).build())
            }
            nm.notify(tag, 0, builder.build())
        }
    }
}
