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
 * While [following], new content scrolls into view, but only until the top of the latest
 * response reaches the top of the screen, so a long reply can be read from its start. Once the
 * user scrolls to the bottom themselves, or taps jump to bottom, it is [pinned] and follows the
 * bottom. Scrolling up pauses it until the user is back at the bottom.
 */
class ChatScroll {
    var following by mutableStateOf(true)
    var pinned by mutableStateOf(true)
    internal var dragging = false
    internal var userScrolled = false
    internal var seenKey: Any? = null
    internal var seenStarted = false
    internal var seenLoaded = false

    fun jumpedToBottom() {
        following = true
        pinned = true
    }
}

/**
 * [responseStart] is the row index where the latest response starts, or null when there is none
 * yet. [responseKey] changes when a new user message starts a new response.
 */
@Composable
fun rememberChatScroll(listState: LazyListState, responseStart: Int?, responseKey: Any?, loaded: Boolean): ChatScroll {
    val s = remember { ChatScroll() }
    val start: State<Int?> = rememberUpdatedState(responseStart)
    // A response already under way when the session opened is shown from its end. One that starts
    // later, after a new message or after a message that had no reply yet, is followed from its top.
    // A SideEffect, so it applies before the new content is laid out and followed.
    val started = responseStart != null
    SideEffect {
        if (s.seenLoaded && (responseKey != s.seenKey || (started && !s.seenStarted))) {
            s.following = true
            s.pinned = false
        }
        s.seenKey = responseKey
        s.seenStarted = started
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
            val toTop = startIndex?.let { idx ->
                when {
                    idx < first.index -> 0
                    idx > lastVisible.index -> null
                    else -> (visible.first { it.index == idx }.offset - info.viewportStartOffset).coerceAtLeast(0)
                }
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
