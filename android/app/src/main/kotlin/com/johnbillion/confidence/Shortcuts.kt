package com.johnbillion.confidence

import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import android.net.Uri
import com.johnbillion.confidence.protocol.Session
import com.johnbillion.confidence.protocol.SessionLink
import com.johnbillion.confidence.protocol.SessionStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

/** The intent action of the static New session shortcut in `res/xml/shortcuts.xml`. */
const val ACTION_NEW_SESSION = "com.johnbillion.confidence.NEW_SESSION"

// Launchers show about this many characters of each label.
private const val SHORT_LABEL_MAX = 10
private const val LONG_LABEL_MAX = 25

data class SessionShortcut(
    val serverKey: String,
    val sessionId: String,
    val shortLabel: String,
    val longLabel: String,
    val waiting: Boolean,
) {
    val id: String get() = "session:$serverKey:$sessionId"
}

/**
 * The launcher shortcuts for a server's sessions: those waiting for you, then those working, each
 * newest activity first, as in the macOS Dock menu. [limit] leaves out the static New session one.
 */
fun sessionShortcuts(serverKey: String, sessions: List<Session>, limit: Int): List<SessionShortcut> =
    sessions
        .filter { it.trashedAt == null && (it.status == SessionStatus.Waiting || it.status == SessionStatus.Running) }
        .sortedWith(compareBy<Session> { it.status != SessionStatus.Waiting }.thenByDescending { it.lastActivityAt })
        .take(limit.coerceAtLeast(0))
        .map {
            val title = it.title.trim().ifEmpty { "Session" }
            SessionShortcut(serverKey, it.id, shorten(title, SHORT_LABEL_MAX), shorten(title, LONG_LABEL_MAX), it.status == SessionStatus.Waiting)
        }

fun shorten(text: String, max: Int): String =
    if (text.length <= max) text else text.take(max - 1).trimEnd() + "…"

/** Keeps the launcher's dynamic shortcuts in step with the current server's sessions. */
class LauncherShortcuts(private val context: Context, private val hub: Hub) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    fun start() {
        val manager = context.getSystemService(ShortcutManager::class.java) ?: return
        // One slot is the static New session shortcut.
        val limit = manager.maxShortcutCountPerActivity - 1
        scope.launch {
            var pushed: List<SessionShortcut>? = null
            hub.state
                .filter { it.loaded }
                .map { s -> s.current?.let { sessionShortcuts(it.key, it.sessions, limit) }.orEmpty() }
                .collect { list ->
                    if (list == pushed) return@collect
                    // False when rate limited in the background; the next state change tries again.
                    val ok = runCatching { manager.setDynamicShortcuts(list.mapIndexed { rank, s -> info(s, rank) }) }.getOrDefault(false)
                    if (ok) pushed = list
                }
        }
    }

    private fun info(s: SessionShortcut, rank: Int): ShortcutInfo {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(SessionLink(s.serverKey, s.sessionId).toString()))
            .setClass(context, MainActivity::class.java)
        val icon = if (s.waiting) R.drawable.ic_shortcut_waiting else R.drawable.ic_shortcut_working
        return ShortcutInfo.Builder(context, s.id)
            .setShortLabel(s.shortLabel)
            .setLongLabel(s.longLabel)
            .setIcon(Icon.createWithResource(context, icon))
            .setIntent(intent)
            .setRank(rank)
            .build()
    }
}
