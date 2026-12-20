package com.johnbillion.confidence

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

const val SESSIONS_CHANNEL = "sessions"
const val TAILSCALE_PACKAGE = "com.tailscale.ipn"

/** What only the user can change on this device, reported to the server as `actual` values. */
object DeviceState {
    fun ensureChannel(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(SESSIONS_CHANNEL) == null) {
            nm.createNotificationChannel(NotificationChannel(SESSIONS_CHANNEL, "Sessions", NotificationManager.IMPORTANCE_HIGH))
        }
    }

    fun actual(context: Context): Map<String, JsonPrimitive> {
        val nm = context.getSystemService(NotificationManager::class.java)
        val importance = when (nm.getNotificationChannel(SESSIONS_CHANNEL)?.importance) {
            NotificationManager.IMPORTANCE_HIGH, NotificationManager.IMPORTANCE_MAX -> "high"
            NotificationManager.IMPORTANCE_DEFAULT -> "default"
            NotificationManager.IMPORTANCE_LOW, NotificationManager.IMPORTANCE_MIN -> "low"
            else -> "none"
        }
        val pm = context.getSystemService(PowerManager::class.java)
        return mapOf(
            "notifications.enabled" to JsonPrimitive(nm.areNotificationsEnabled()),
            "notifications.importance" to JsonPrimitive(importance),
            "battery.unrestricted" to JsonPrimitive(pm.isIgnoringBatteryOptimizations(context.packageName)),
        )
    }

    fun report(context: Context, hub: Hub, serverKey: String) {
        val input = buildJsonObject { put("actual", buildJsonObject { actual(context).forEach { (k, v) -> put(k, v) } }) }
        hub.request("devices.report", input, serverKey) {}
    }

    /** The system screen for a setting's `systemScreen` value. */
    fun intentFor(context: Context, screen: String): Intent? = when (screen) {
        "appNotificationSettings" -> Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
        "channelNotificationSettings" -> Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            .putExtra(Settings.EXTRA_CHANNEL_ID, SESSIONS_CHANNEL)
        "batteryOptimizationSettings" -> Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
        else -> null
    }?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

    /** Opens the Tailscale app, or its store page when it is not installed. */
    fun openTailscale(context: Context) {
        val launch = context.packageManager.getLaunchIntentForPackage(TAILSCALE_PACKAGE)
            ?: Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=$TAILSCALE_PACKAGE"))
        runCatching { context.startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
    }
}

/** Push token registration. The server's sender is behind the same kind of interface. */
interface PushRegistrar {
    /** Calls back with a token to register, or never if push is not available. */
    fun token(callback: (String) -> Unit)
}

/** A stub until Firebase is set up: it has no token, so nothing is registered. */
class StubPushRegistrar : PushRegistrar {
    override fun token(callback: (String) -> Unit) {
        Log.i("Confidence", "Push is not set up in this build; no token registered")
    }
}

fun registerPush(hub: Hub, registrar: PushRegistrar, serverKey: String) {
    registrar.token { token ->
        hub.request("push.register", buildJsonObject { put("token", token); put("platform", "android") }, serverKey) {}
    }
}

/** Flushes the outbox in the background when there is a network. */
class FlushWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val hub = (applicationContext as ConfidenceApp).graph.hub
        repeat(120) {
            if (hub.outboxEmpty()) return Result.success()
            delay(500)
        }
        return Result.retry()
    }

    companion object {
        fun schedule(context: Context) {
            val request = OneTimeWorkRequestBuilder<FlushWorker>()
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork("flush-outbox", ExistingWorkPolicy.KEEP, request)
        }
    }
}
