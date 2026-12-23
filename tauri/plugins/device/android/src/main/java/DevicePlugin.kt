package com.johnbillion.confidence.device

import android.Manifest
import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import android.webkit.WebView
import app.tauri.annotation.Command
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.PermissionState
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.net.InetAddress
import kotlin.concurrent.thread

const val SESSIONS_CHANNEL = "sessions"
private const val TAILSCALE_PACKAGE = "com.tailscale.ipn"

/** Shared with [PushService], which can run with no activity or WebView. */
object DeviceState {
    /** The session on screen while the app is in front, as `serverId/sessionId`, or null. */
    @Volatile
    var onScreen: String? = null

    /** Set by the web app once its local data has loaded, which lets the splash screen go. */
    @Volatile
    var ready = false

    fun ensureChannel(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(SESSIONS_CHANNEL) == null) {
            nm.createNotificationChannel(NotificationChannel(SESSIONS_CHANNEL, "Sessions", NotificationManager.IMPORTANCE_HIGH))
        }
    }

    /** What only the user can change, reported to the server as `actual` values. */
    fun actual(context: Context): JSObject {
        ensureChannel(context)
        val nm = context.getSystemService(NotificationManager::class.java)
        val importance = when (nm.getNotificationChannel(SESSIONS_CHANNEL)?.importance) {
            NotificationManager.IMPORTANCE_HIGH, NotificationManager.IMPORTANCE_MAX -> "high"
            NotificationManager.IMPORTANCE_DEFAULT -> "default"
            NotificationManager.IMPORTANCE_LOW, NotificationManager.IMPORTANCE_MIN -> "low"
            else -> "none"
        }
        val pm = context.getSystemService(PowerManager::class.java)
        return JSObject()
            .put("notifications.enabled", nm.areNotificationsEnabled())
            .put("notifications.importance", importance)
            .put("battery.unrestricted", pm.isIgnoringBatteryOptimizations(context.packageName))
    }
}

@TauriPlugin(
    permissions = [Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications")],
)
class DevicePlugin(private val activity: Activity) : Plugin(activity) {
    private val context: Context get() = activity.applicationContext
    private val networks = mutableMapOf<Network, NetworkCapabilities>()

    override fun load(webView: WebView) {
        super.load(webView)
        DeviceState.ensureChannel(context)
        PushToken.onChange = { trigger("token", JSObject().put("token", it)) }
        val cm = context.getSystemService(ConnectivityManager::class.java)
        // Tailscale on Android is a VPN, so "a network but no VPN transport" means Tailscale is off.
        val request = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
            .build()
        cm.registerNetworkCallback(
            request,
            object : ConnectivityManager.NetworkCallback() {
                override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) = update { networks[network] = caps }
                override fun onLost(network: Network) = update { networks.remove(network) }
            },
        )
    }

    private fun update(block: () -> Unit) {
        val state = synchronized(networks) {
            block()
            networkState()
        }
        trigger("network", state)
    }

    private fun networkState(): JSObject = synchronized(networks) {
        val caps = networks.values
        JSObject()
            .put("hasNetwork", caps.any { !it.hasTransport(NetworkCapabilities.TRANSPORT_VPN) })
            .put("hasVpn", caps.any { it.hasTransport(NetworkCapabilities.TRANSPORT_VPN) } || emulatorVpn())
    }

    /**
     * An emulator reaches the tailnet through the host's Tailscale, with no VPN of its own. In a
     * debug build, `adb shell setprop debug.confidence.vpn 1` makes the app treat it as on.
     */
    private fun emulatorVpn(): Boolean {
        if (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE == 0) return false
        return runCatching {
            Class.forName("android.os.SystemProperties").getMethod("get", String::class.java).invoke(null, "debug.confidence.vpn") == "1"
        }.getOrDefault(false)
    }

    @Command
    fun network(invoke: Invoke) = invoke.resolve(networkState())

    /** Whether a server's MagicDNS name resolves, which needs Tailscale's DNS. */
    @Command
    fun resolve(invoke: Invoke) {
        val host = invoke.getArgs().getString("host")
        thread {
            val ok = runCatching { InetAddress.getAllByName(host).isNotEmpty() }.getOrDefault(false)
            invoke.resolve(JSObject().put("resolves", ok))
        }
    }

    @Command
    fun token(invoke: Invoke) {
        PushToken.get(context) { invoke.resolve(JSObject().put("token", it)) }
    }

    @Command
    fun state(invoke: Invoke) = invoke.resolve(DeviceState.actual(context))

    @Command
    fun onScreen(invoke: Invoke) {
        DeviceState.onScreen = invoke.getArgs().getString("session", null)
        PushService.clear(context, DeviceState.onScreen)
        invoke.resolve()
    }

    @Command
    fun ready(invoke: Invoke) {
        DeviceState.ready = true
        invoke.resolve()
    }

    /** Asks for the notification permission when it hasn't been asked; returns whether it's granted. */
    @Command
    fun requestNotifications(invoke: Invoke) {
        if (getPermissionState("notifications") == PermissionState.GRANTED) return notificationsResult(invoke)
        requestPermissionForAlias("notifications", invoke, "notificationsResult")
    }

    @PermissionCallback
    private fun notificationsResult(invoke: Invoke) {
        invoke.resolve(JSObject().put("granted", context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED))
    }

    /** Opens the system screen named by a setting's `systemScreen`. */
    @Command
    fun openScreen(invoke: Invoke) {
        val intent = when (invoke.getArgs().getString("screen")) {
            "appNotificationSettings" -> Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            "channelNotificationSettings" -> Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                .putExtra(Settings.EXTRA_CHANNEL_ID, SESSIONS_CHANNEL)
            "batteryOptimizationSettings" -> Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
            else -> return invoke.reject("Unknown screen")
        }
        runCatching { activity.startActivity(intent) }
        invoke.resolve()
    }

    /** Opens the Tailscale app, or its store page when it isn't installed. */
    @Command
    fun openTailscale(invoke: Invoke) {
        val launch = context.packageManager.getLaunchIntentForPackage(TAILSCALE_PACKAGE)
        val store = Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=$TAILSCALE_PACKAGE"))
        val web = Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=$TAILSCALE_PACKAGE"))
        listOfNotNull(launch, store, web).firstOrNull { runCatching { activity.startActivity(it) }.isSuccess }
        invoke.resolve()
    }

    /** Opens a web or mail link in the default browser or mail app, not in the app's WebView. */
    @Command
    fun openUrl(invoke: Invoke) {
        val uri = Uri.parse(invoke.getArgs().getString("url") ?: "")
        if (uri.scheme?.lowercase() !in setOf("http", "https", "mailto")) return invoke.reject("Not a web or mail link")
        val intent = Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)
        runCatching { activity.startActivity(intent) }.onFailure { return invoke.reject("No app opens this link") }
        invoke.resolve()
    }

    /**
     * Sets the launcher's dynamic shortcuts, in order. The web app picks them; one slot is left for
     * the static New session shortcut.
     */
    @Command
    fun shortcuts(invoke: Invoke) {
        val manager = context.getSystemService(ShortcutManager::class.java) ?: return invoke.resolve()
        val items = invoke.getArgs().getJSONArray("items")
        val limit = manager.maxShortcutCountPerActivity - 1
        val infos = (0 until minOf(items.length(), limit)).map { i ->
            val item = items.getJSONObject(i)
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(item.getString("link"))).setPackage(context.packageName)
            val icon = if (item.optBoolean("waiting")) R.drawable.ic_shortcut_waiting else R.drawable.ic_shortcut_working
            ShortcutInfo.Builder(context, item.getString("id"))
                .setShortLabel(item.getString("shortLabel"))
                .setLongLabel(item.getString("longLabel"))
                .setIcon(Icon.createWithResource(context, icon))
                .setIntent(intent)
                .setRank(i)
                .build()
        }
        // False when rate limited in the background; the web app tries again on the next change.
        val ok = runCatching { manager.setDynamicShortcuts(infos) }.getOrDefault(false)
        invoke.resolve(JSObject().put("ok", ok))
    }

    @Command
    fun servers(invoke: Invoke) {
        val list = invoke.getArgs().getJSONArray("servers")
        ServerUrls.save(context, (0 until list.length()).associate { i -> list.getJSONObject(i).let { it.getString("id") to it.getString("url") } })
        invoke.resolve()
    }

    /** The wallpaper-based Material colour roles the web app uses as CSS custom properties. */
    @Command
    fun colors(invoke: Invoke) {
        val r = context.resources
        fun scheme(dark: Boolean): JSObject {
            val out = JSObject()
            for ((name, light, night) in COLOR_ROLES) {
                out.put(name, String.format("#%06X", 0xFFFFFF and r.getColor(if (dark) night else light, null)))
            }
            return out
        }
        invoke.resolve(JSObject().put("light", scheme(false)).put("dark", scheme(true)))
    }

    private companion object {
        val COLOR_ROLES = listOf(
            Triple("--primary", android.R.color.system_primary_light, android.R.color.system_primary_dark),
            Triple("--on-primary", android.R.color.system_on_primary_light, android.R.color.system_on_primary_dark),
            Triple("--primary-container", android.R.color.system_primary_container_light, android.R.color.system_primary_container_dark),
            Triple("--on-primary-container", android.R.color.system_on_primary_container_light, android.R.color.system_on_primary_container_dark),
            Triple("--secondary-container", android.R.color.system_secondary_container_light, android.R.color.system_secondary_container_dark),
            Triple("--on-secondary-container", android.R.color.system_on_secondary_container_light, android.R.color.system_on_secondary_container_dark),
            Triple("--surface", android.R.color.system_surface_light, android.R.color.system_surface_dark),
            Triple("--on-surface", android.R.color.system_on_surface_light, android.R.color.system_on_surface_dark),
            Triple("--on-surface-variant", android.R.color.system_on_surface_variant_light, android.R.color.system_on_surface_variant_dark),
            Triple("--surface-container-lowest", android.R.color.system_surface_container_lowest_light, android.R.color.system_surface_container_lowest_dark),
            Triple("--surface-container-low", android.R.color.system_surface_container_low_light, android.R.color.system_surface_container_low_dark),
            Triple("--surface-container-high", android.R.color.system_surface_container_high_light, android.R.color.system_surface_container_high_dark),
            Triple("--outline-variant", android.R.color.system_outline_variant_light, android.R.color.system_outline_variant_dark),
        )
    }
}
