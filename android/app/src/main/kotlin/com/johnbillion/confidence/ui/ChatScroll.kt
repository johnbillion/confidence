package com.johnbillion.confidence.ui

import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive

/**
 * Automatic scrolling for the chat.
 *
 * While [following], new content scrolls into view, but never past the top of the latest agent
 * message, so a message taller than the screen can be read from its start. The next message picks
 * following up again. Once the user scrolls to the bottom themselves, or taps jump to bottom, it
 * is [pinned] and follows the bottom until a new message starts. Scrolling up pauses it until the
 * user is back at the bottom; sending a message also resumes it.
 */
class ChatScroll {
    var following by mutableStateOf(true)
    var pinned by mutableStateOf(true)
    internal var dragging = false
    internal var userScrolled = false
    internal var seenKey: Any? = null
    internal var seenLoaded = false

    fun jumpedToBottom() {
        following = true
        pinned = true
    }
}

/**
 * [replyRow] is the row of the latest agent message since the user's last message, or null when
 * there is none, and [replyKey] is its key. [replyIsLast] is whether nothing in the chat comes after it.
 */
@Composable
fun rememberChatScroll(listState: LazyListState, replyRow: Int?, replyKey: Any?, replyIsLast: Boolean, loaded: Boolean): ChatScroll {
    val s = remember { ChatScroll() }
    val start: State<Int?> = rememberUpdatedState(replyRow)
    val replyLast = rememberUpdatedState(replyIsLast)
    // A message already there when the session opened is shown from its end; later ones from their
    // top. A SideEffect, so it applies before the new content is laid out and followed.
    SideEffect {
        if (s.seenLoaded && replyKey != s.seenKey) {
            s.pinned = false
            // No reply since the user's last message: they have just sent one.
            if (replyKey == null) s.following = true
        }
        s.seenKey = replyKey
        if (loaded) s.seenLoaded = true
    }

    LaunchedEffect(listState) {
        listState.interactionSource.interactions.collect { i ->
            when (i) {
                is DragInteraction.Start -> {
                    s.dragging = true
                    s.userScrolled = true
                    s.following = false
                }
                is DragInteraction.Stop, is DragInteraction.Cancel -> {
                    s.dragging = false
                    // A drag that didn't move the list never starts a scroll, so settle it here.
                    if (!listState.isScrollInProgress) settle(s, listState)
                }
            }
        }
    }
    LaunchedEffect(listState) {
        snapshotFlow { listState.isScrollInProgress }.collect { inProgress -> if (!inProgress && !s.dragging) settle(s, listState) }
    }

    LaunchedEffect(listState) {
        snapshotFlow { Triple(listState.layoutInfo, s.following, s.pinned) }.collect { (info, following, pinned) ->
            if (!following || s.dragging || info.totalItemsCount == 0) return@collect
            val visible = info.visibleItemsInfo
            val first = visible.firstOrNull() ?: return@collect
            val lastVisible = visible.last()
            val last = info.totalItemsCount - 1
            val toBottom = if (lastVisible.index == last) (lastVisible.offset + lastVisible.size - info.viewportEndOffset).coerceAtLeast(0) else null
            val startIndex = if (pinned) null else start.value
            val viewport = info.viewportEndOffset - info.viewportStartOffset
            // A short reply with tool cards after it doesn't stop following once it reaches the top:
            // only a reply that is still the latest row, or that is taller than the screen, does.
            val toTop = startIndex?.let { idx ->
                val row = visible.firstOrNull { it.index == idx } ?: return@let null
                if (!replyLast.value && row.size < viewport) return@let null
                (row.offset - info.viewportStartOffset).coerceAtLeast(0)
            }
            try {
                when {
                    toTop == 0 -> Unit
                    startIndex != null && startIndex > lastVisible.index -> listState.scrollToItem(startIndex)
                    toBottom == null && toTop == null -> listState.scrollToItem(last)
                    else -> {
                        val d = minOf(toBottom ?: Int.MAX_VALUE, toTop ?: Int.MAX_VALUE)
                        if (d > 0) listState.scrollBy(d.toFloat())
                    }
                }
            } catch (e: CancellationException) {
                // The user's own scrolling takes priority over this one.
                if (!currentCoroutineContext().isActive) throw e
            }
        }
    }
    return s
}

private fun settle(s: ChatScroll, listState: LazyListState) {
    if (!s.userScrolled) return
    s.userScrolled = false
    if (!listState.canScrollForward) s.jumpedToBottom()
}
