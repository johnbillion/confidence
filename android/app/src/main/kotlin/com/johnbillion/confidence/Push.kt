package com.johnbillion.confidence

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
import com.johnbillion.confidence.protocol.SessionLink
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Push token registration. The server's sender is behind the same kind of interface. */
interface PushRegistrar {
    /** Calls back with a token to register, or never if push is not available. */
    fun token(callback: (String) -> Unit)
}

/** Has no token, so nothing is registered. Tests use it. */
class StubPushRegistrar : PushRegistrar {
    override fun token(callback: (String) -> Unit) {}
}

/**
 * Firebase Cloud Messaging, when the build has the owner's `google-services.json`. The token is
 * the Firebase installation ID (FID), which only arrives through [PushService.onRegistered].
 */
class FirebasePushRegistrar(private val context: Context) : PushRegistrar {
    @Volatile
    private var fid: String? = null
    private val waiting = mutableListOf<(String) -> Unit>()

    override fun token(callback: (String) -> Unit) {
        if (FirebaseApp.getApps(context).isEmpty()) {
            Log.i("Confidence", "This build has no google-services.json, so push is off")
            return
        }
        fid?.let { return callback(it) }
        synchronized(waiting) { waiting += callback }
        // Calls onRegistered even when already registered.
        FirebaseMessaging.getInstance().register().addOnFailureListener { Log.w("Confidence", "Push registration failed", it) }
    }

    fun registered(fid: String) {
        this.fid = fid
        val callbacks = synchronized(waiting) { waiting.toList().also { waiting.clear() } }
        callbacks.forEach { it(fid) }
    }
}

fun registerPush(hub: Hub, registrar: PushRegistrar, serverKey: String) {
    registrar.token { registerPushToken(hub, it, serverKey) }
}

private fun registerPushToken(hub: Hub, token: String, serverKey: String) {
    hub.request("push.register", buildJsonObject { put("token", token); put("platform", "android") }, serverKey) {}
}

/** Receives the server's data messages. Starting the app graph connects to the servers, so the app syncs. */
class PushService : FirebaseMessagingService() {
    private val app get() = application as ConfidenceApp

    /** Also called on routine syncs with the same FID; the server stores it again. */
    override fun onRegistered(fid: String) {
        val graph = app.graph
        (graph.push as? FirebasePushRegistrar)?.registered(fid)
        graph.hub.state.value.servers.forEach { registerPushToken(graph.hub, fid, it.key) }
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val hub = app.graph.hub
        val server = message.data["serverId"]
        val session = message.data["sessionId"]
        // The server sends only to the device you are using, so only the session on screen is skipped.
        if (server != null && session != null && hub.isOnScreen(server, session)) return
        PushNotifications.show(this, message.data)
    }
}

object PushNotifications {
    fun show(context: Context, data: Map<String, String>) {
        val title = data["title"] ?: return
        val nm = context.getSystemService(NotificationManager::class.java)
        if (!nm.areNotificationsEnabled()) return
        DeviceState.ensureChannel(context)
        val server = data["serverId"]
        val session = data["sessionId"]
        val link = if (server != null && session != null) SessionLink(server, session) else null
        val intent = Intent(context, MainActivity::class.java)
        if (link != null) intent.setAction(Intent.ACTION_VIEW).setData(Uri.parse(link.toString()))
        val tag = link?.toString() ?: "push"
        val open = PendingIntent.getActivity(context, tag.hashCode(), intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notification = Notification.Builder(context, SESSIONS_CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(data["body"])
            // Expanded, the whole question shows rather than one line of it.
            .setStyle(Notification.BigTextStyle().bigText(data["body"]))
            .setContentIntent(open)
            .setAutoCancel(true)
            .setCategory(if (data["kind"] == "turnEnded") Notification.CATEGORY_STATUS else Notification.CATEGORY_REMINDER)
            .build()
        // One notification per session: a newer push for it replaces the last.
        nm.notify(tag, 0, notification)
    }
}
