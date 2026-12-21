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
import androidx.compose.runtime.withFrameNanos
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive

/**
 * Automatic scrolling for the chat.
 *
 * While [following], the chat follows the bottom. Only the user scrolling up pauses it, until they
 * are back at the bottom, tap jump to bottom, or send a message. When a turn ends on an agent
 * message taller than the screen, the chat scrolls back once to the message's top so the answer
 * can be read from its start.
 */
class ChatScroll {
    var following by mutableStateOf(true)
    internal var dragging = false
    internal var userScrolled = false
    internal var seenUserKey: Any? = null
    internal var seenLoaded = false

    fun jumpedToBottom() {
        following = true
    }
}

/**
 * [lastUserKey] is the key of the user's latest message. [answerRow] is the row of the last chat
 * item when it is an agent message, otherwise null. [turnActive] is whether the agent is working,
 * as opposed to finished or waiting for the user.
 */
@Composable
fun rememberChatScroll(listState: LazyListState, lastUserKey: Any?, answerRow: Int?, turnActive: Boolean, loaded: Boolean): ChatScroll {
    val s = remember { ChatScroll() }
    val answer: State<Int?> = rememberUpdatedState(answerRow)
    val active = rememberUpdatedState(turnActive)
    val isLoaded = rememberUpdatedState(loaded)
    // A SideEffect, so it applies before the new content is laid out and followed.
    SideEffect {
        if (s.seenLoaded && lastUserKey != s.seenUserKey) s.following = true
        s.seenUserKey = lastUserKey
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
        snapshotFlow { listState.layoutInfo to s.following }.collect { (info, following) ->
            if (!following || s.dragging || info.totalItemsCount == 0) return@collect
            val lastVisible = info.visibleItemsInfo.lastOrNull() ?: return@collect
            val last = info.totalItemsCount - 1
            try {
                if (lastVisible.index != last) {
                    listState.scrollToItem(last)
                } else {
                    val d = lastVisible.offset + lastVisible.size - info.viewportEndOffset
                    if (d > 0) listState.scrollBy(d.toFloat())
                }
            } catch (e: CancellationException) {
                // The user's own scrolling takes priority over this one.
                if (!currentCoroutineContext().isActive) throw e
            }
        }
    }

    LaunchedEffect(listState) {
        // Null until loaded, so a session opened after its turn ended stays at its end.
        var wasActive: Boolean? = null
        snapshotFlow { if (isLoaded.value) active.value else null }.collect { isActive ->
            val ended = wasActive == true && isActive == false
            wasActive = isActive
            if (!ended || !s.following || s.dragging) return@collect
            // Let the final text and the status note lay out first.
            withFrameNanos {}
            val row = answer.value ?: return@collect
            val info = listState.layoutInfo
            val item = info.visibleItemsInfo.firstOrNull { it.index == row } ?: return@collect
            if (item.size <= info.viewportEndOffset - info.viewportStartOffset) return@collect
            s.following = false
            try {
                listState.scrollToItem(row)
            } catch (e: CancellationException) {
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
