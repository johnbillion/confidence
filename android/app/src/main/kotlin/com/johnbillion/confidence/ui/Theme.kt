package com.johnbillion.confidence.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.johnbillion.confidence.protocol.Session
import com.johnbillion.confidence.protocol.SessionStatus

/**
 * One status colour set. [accent] fills the status shape and primary buttons, [container] tints
 * cards and chips. See docs/design.md for the values every client shares.
 */
@Immutable
data class StatusTone(val accent: Color, val onAccent: Color, val container: Color, val onContainer: Color)

/**
 * Every status has its own hue. The coloured ones are fixed rather than taken from the dynamic
 * scheme, so a wallpaper can't make two of them match.
 */
@Immutable
data class StatusColors(
    val waiting: StatusTone,
    val running: StatusTone,
    val background: StatusTone,
    val unsettled: StatusTone,
    val scheduled: StatusTone,
    val error: StatusTone,
    val neutral: StatusTone,
)

private val waitingLight = StatusTone(Color(0xFFA04100), Color.White, Color(0xFFFFE0D2), Color(0xFF3A1200))
private val waitingDark = StatusTone(Color(0xFFFFB59A), Color(0xFF5A1B00), Color(0xFF5C2A10), Color(0xFFFFDBCB))
private val runningLight = StatusTone(Color(0xFF0B57D0), Color.White, Color(0xFFD3E3FD), Color(0xFF041E49))
private val runningDark = StatusTone(Color(0xFFA8C7FA), Color(0xFF062E6F), Color(0xFF0842A0), Color(0xFFD3E3FD))
private val backgroundLight = StatusTone(Color(0xFF6750A4), Color.White, Color(0xFFEADDFF), Color(0xFF21005D))
private val backgroundDark = StatusTone(Color(0xFFD0BCFF), Color(0xFF381E72), Color(0xFF4F378B), Color(0xFFEADDFF))
private val unsettledLight = StatusTone(Color(0xFF2E7D32), Color.White, Color(0xFFD9F2DC), Color(0xFF0B2E10))
private val unsettledDark = StatusTone(Color(0xFF8FD894), Color(0xFF003910), Color(0xFF1F4D27), Color(0xFFC8F0CB))
private val scheduledLight = StatusTone(Color(0xFF006A6A), Color.White, Color(0xFF9CF1F0), Color(0xFF002020))
private val scheduledDark = StatusTone(Color(0xFF80D5D4), Color(0xFF003737), Color(0xFF004F4F), Color(0xFF9CF1F0))

private fun statusColors(scheme: ColorScheme, dark: Boolean) = StatusColors(
    waiting = if (dark) waitingDark else waitingLight,
    running = if (dark) runningDark else runningLight,
    background = if (dark) backgroundDark else backgroundLight,
    unsettled = if (dark) unsettledDark else unsettledLight,
    scheduled = if (dark) scheduledDark else scheduledLight,
    error = StatusTone(scheme.error, scheme.onError, scheme.errorContainer, scheme.onErrorContainer),
    neutral = StatusTone(scheme.onSurfaceVariant, scheme.surface, scheme.surfaceContainerHigh, scheme.onSurface),
)

val LocalStatusColors = staticCompositionLocalOf {
    StatusColors(waitingLight, runningLight, backgroundLight, unsettledLight, scheduledLight, waitingLight, unsettledLight)
}

private val confidenceShapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp),
    small = RoundedCornerShape(12.dp),
    medium = RoundedCornerShape(16.dp),
    large = RoundedCornerShape(24.dp),
    extraLarge = RoundedCornerShape(28.dp),
)

@Composable
fun ConfidenceTheme(content: @Composable () -> Unit) {
    val context = LocalContext.current
    val dark = isSystemInDarkTheme()
    val scheme = if (dark) dynamicDarkColorScheme(context) else dynamicLightColorScheme(context)
    CompositionLocalProvider(LocalStatusColors provides statusColors(scheme, dark)) {
        MaterialTheme(colorScheme = scheme, shapes = confidenceShapes, content = content)
    }
}

@Composable
@ReadOnlyComposable
fun statusTone(s: Session, draft: Boolean, unsent: Boolean): StatusTone {
    val c = LocalStatusColors.current
    return when {
        unsent || draft -> c.neutral
        else -> when (s.status) {
            SessionStatus.Running -> c.running
            SessionStatus.Background -> c.background
            SessionStatus.Waiting -> c.waiting
            SessionStatus.Error -> c.error
            SessionStatus.Idle -> c.unsettled
            SessionStatus.Scheduled -> c.scheduled
            SessionStatus.Settled -> c.neutral
        }
    }
}

/** Each status has its own shape as well as its own colour, so it reads without colour too. */
fun statusShape(s: Session, draft: Boolean, unsent: Boolean): Shape = when {
    unsent || draft -> RoundedCornerShape(12.dp)
    else -> when (s.status) {
        SessionStatus.Waiting -> RoundedCornerShape(topStartPercent = 50, topEndPercent = 50, bottomEndPercent = 50, bottomStartPercent = 15)
        SessionStatus.Running, SessionStatus.Background -> RoundedCornerShape(topStartPercent = 15, topEndPercent = 50, bottomEndPercent = 50, bottomStartPercent = 50)
        SessionStatus.Idle -> RoundedCornerShape(16.dp)
        SessionStatus.Error -> RoundedCornerShape(8.dp)
        SessionStatus.Settled -> RoundedCornerShape(50)
        SessionStatus.Scheduled -> RoundedCornerShape(12.dp)
    }
}
