package com.johnbillion.confidence.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.RadioButton
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import com.johnbillion.confidence.protocol.Session
import com.johnbillion.confidence.protocol.SessionStatus
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TimePicker
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import com.johnbillion.confidence.protocol.Recurrence
import com.johnbillion.confidence.protocol.RecurrenceUnit
import com.johnbillion.confidence.protocol.Schedule
import com.johnbillion.confidence.protocol.ScheduleInput
import com.johnbillion.confidence.protocol.ScheduleRepeat
import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.time.format.TextStyle
import java.time.temporal.ChronoUnit
import java.util.Locale
import kotlinx.serialization.Serializable

/**
 * A schedule being picked. [unit] is null for a single run. Weekdays use the server's numbering, 0 for Sunday.
 * [startNow] makes a repeat start when it is saved instead of at [runAt]. A single run always uses [runAt].
 * [afterSettled] waits for that session to be settled instead of a time, once only.
 */
@Serializable
data class ScheduleChoice(
    val runAt: Long,
    val unit: RecurrenceUnit? = null,
    val every: Int = 1,
    val weekdays: Set<Int> = emptySet(),
    val repeat: ScheduleRepeat = ScheduleRepeat.NewSession,
    val timeZone: String = ZoneId.systemDefault().id,
    val startNow: Boolean = false,
    val afterSettled: String? = null,
) {
    fun recurrence(): Recurrence? = unit?.let { u ->
        Recurrence(every = every.toLong(), unit = u, weekdays = weekdays.takeIf { u == RecurrenceUnit.Week && it.isNotEmpty() }?.sorted()?.map { it.toLong() }, timeZone = timeZone)
    }

    val startsNow get() = unit != null && startNow

    // The server starts a schedule with no run time now.
    fun toInput() =
        if (afterSettled != null) ScheduleInput(afterSettled = afterSettled, repeat = repeat)
        else ScheduleInput(runAt = runAt.takeUnless { startsNow }, recurrence = recurrence(), repeat = repeat)

    /**
     * "Every day from now", "Every day from tomorrow, 09:00", "Tomorrow, 09:00". [targetTitle] is the
     * title of the session an [afterSettled] choice waits for, null when it is gone.
     */
    fun describe(targetTitle: String? = null): String {
        if (afterSettled != null) return if (targetTitle == null) "When a session is settled" else "When \"$targetTitle\" is settled"
        val r = recurrence() ?: return describeTime(runAt)
        val from = if (startsNow) "now" else describeTime(runAt).let { t -> if (t.startsWith("Today") || t.startsWith("Tomorrow")) t.replaceFirstChar { it.lowercase() } else t }
        return "${describeRecurrence(r)} from $from"
    }

    /**
     * For a restored draft: a single run whose time has passed is dropped, and a repeat whose start has
     * passed starts now. Waiting for a session is kept here; New session drops it once that session can't be picked.
     */
    fun restored(now: Long = System.currentTimeMillis()): ScheduleChoice? = when {
        afterSettled != null || startsNow || runAt >= now -> this
        unit == null -> null
        else -> copy(startNow = true)
    }

    companion object {
        /** The next whole hour, or now for a repeat. */
        fun default(now: Long = System.currentTimeMillis()) = ScheduleChoice(runAt = Instant.ofEpochMilli(now).truncatedTo(ChronoUnit.HOURS).plus(1, ChronoUnit.HOURS).toEpochMilli(), startNow = true)

        fun from(s: Schedule) = ScheduleChoice(
            runAt = s.runAt,
            unit = s.recurrence?.unit,
            every = s.recurrence?.every?.toInt() ?: 1,
            weekdays = s.recurrence?.weekdays?.map { it.toInt() }?.toSet().orEmpty(),
            repeat = s.repeat,
            timeZone = s.recurrence?.timeZone ?: ZoneId.systemDefault().id,
            afterSettled = s.afterSettled,
        )
    }
}

/**
 * Sessions a schedule can wait for: active ones in the same project ([projectId] null for No
 * project) that have started, other than those [except] matches.
 */
fun settleCandidates(sessions: List<Session>, projectId: String?, except: (String) -> Boolean): List<Session> =
    sessions.filter { it.projectId == projectId && it.trashedAt == null && it.status != SessionStatus.Settled && it.status != SessionStatus.Scheduled && !except(it.id) }

/** The title of the session a schedule waits for, or null when it is in the trash or deleted for good. */
fun settleTargetTitle(sessions: List<Session>, id: String): String? = sessions.firstOrNull { it.id == id }?.takeIf { it.trashedAt == null }?.title

const val GONE_TEXT = "The session this was waiting for is gone"

/** "Starts when Fix the build is settled", or that the session it waited for is gone. */
fun describeAfterSettled(targetTitle: String?, started: Boolean): String =
    if (targetTitle == null) GONE_TEXT else "${if (started) "Sends" else "Starts"} when $targetTitle is settled"

private fun unitName(unit: RecurrenceUnit, plural: Boolean) = when (unit) {
    RecurrenceUnit.Minute -> if (plural) "minutes" else "minute"
    RecurrenceUnit.Hour -> if (plural) "hours" else "hour"
    RecurrenceUnit.Day -> if (plural) "days" else "day"
    RecurrenceUnit.Week -> if (plural) "weeks" else "week"
    RecurrenceUnit.Month -> if (plural) "months" else "month"
}

/** Server weekday (0 is Sunday) to java.time. */
private fun dayOfWeek(d: Int): DayOfWeek = DayOfWeek.of(if (d == 0) 7 else d)

/** "Every day", "Every 2 weeks on Mon, Fri". */
fun describeRecurrence(r: Recurrence, locale: Locale = Locale.getDefault()): String {
    val base = if (r.every == 1L) "Every ${unitName(r.unit, false)}" else "Every ${r.every} ${unitName(r.unit, true)}"
    val days = r.weekdays?.takeIf { it.isNotEmpty() }?.sortedBy { (it + 6) % 7 }?.joinToString(", ") { dayOfWeek(it.toInt()).getDisplayName(TextStyle.SHORT, locale) }
    return if (days != null) "$base on $days" else base
}

/** "Mon 21 Dec, 09:00", or "Today, 09:00" and "Tomorrow, 09:00" when close. */
fun describeTime(at: Long, now: Long = System.currentTimeMillis(), zone: ZoneId = ZoneId.systemDefault(), locale: Locale = Locale.getDefault()): String {
    val t = Instant.ofEpochMilli(at).atZone(zone)
    val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
    val day = when (t.toLocalDate()) {
        today -> "Today"
        today.plusDays(1) -> "Tomorrow"
        else -> t.format(DateTimeFormatter.ofPattern(if (t.year == today.year) "EEE d MMM" else "EEE d MMM yyyy", locale))
    }
    return "$day, ${t.format(DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale))}"
}

fun describeSchedule(s: Schedule, started: Boolean, targetTitle: String? = null): String {
    if (s.afterSettled != null) return describeAfterSettled(targetTitle, started)
    val r = s.recurrence ?: return "${if (started) "Sends" else "Starts"} ${describeTime(s.runAt).replaceFirstChar { it.lowercase() }}"
    val where = if (s.repeat == ScheduleRepeat.NewSession) "a new session each time" else "in this session"
    return "${describeRecurrence(r)}, $where. Next: ${describeTime(s.runAt)}"
}

/**
 * Picks when to send and how to repeat. [allowNewSession] offers "a new session each time", which
 * only a session that has not started can do. With [prompt], the prompt can be changed too.
 * [candidates] are the sessions it can wait for to be settled instead of a time.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ScheduleDialog(
    initial: ScheduleChoice,
    allowNewSession: Boolean,
    candidates: List<Session>,
    onDismiss: () -> Unit,
    prompt: String? = null,
    onSave: (ScheduleChoice, String?) -> Unit,
) {
    val zone = ZoneId.systemDefault()
    var choice by remember { mutableStateOf(if (allowNewSession) initial else initial.copy(repeat = ScheduleRepeat.SameSession)) }
    var waits by remember { mutableStateOf(initial.afterSettled != null) }
    var everyText by remember { mutableStateOf(initial.every.toString()) }
    var promptText by remember { mutableStateOf(prompt) }
    var pickDate by remember { mutableStateOf(false) }
    var pickTime by remember { mutableStateOf(false) }
    val at = Instant.ofEpochMilli(choice.runAt).atZone(zone)
    val every = everyText.toIntOrNull()
    val whenOk = if (waits) candidates.any { it.id == choice.afterSettled } else choice.unit == null || (every != null && every in 1..1000)
    val valid = whenOk && (promptText == null || promptText!!.isNotBlank())

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Schedule") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (promptText != null) {
                    OutlinedTextField(promptText!!, { promptText = it }, label = { Text("Message") }, modifier = Modifier.fillMaxWidth().testTag("schedule-prompt"))
                }
                Text("When", style = MaterialTheme.typography.labelLarge)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(!waits, { waits = false }, { Text("At a set time") }, Modifier.testTag("schedule-at-time"))
                    FilterChip(waits, { waits = true }, { Text("When a session is settled") }, Modifier.testTag("schedule-after-settled"))
                }
                if (waits) {
                    if (candidates.isEmpty()) {
                        Text("No other active sessions in this project.", style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("schedule-no-sessions"))
                    } else {
                        Column(Modifier.selectableGroup()) {
                            candidates.forEach { s ->
                                val selected = choice.afterSettled == s.id
                                Row(
                                    Modifier.fillMaxWidth()
                                        .selectable(selected, role = Role.RadioButton) { choice = choice.copy(afterSettled = s.id) }
                                        .padding(vertical = 4.dp)
                                        .testTag("schedule-after-${s.id}"),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    RadioButton(selected, onClick = null)
                                    Text(s.title, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                }
                            }
                        }
                    }
                    Text("Starts once, when the session you pick is settled.", style = MaterialTheme.typography.bodySmall)
                }
                if (!waits && choice.unit != null) {
                    Text("Starts", style = MaterialTheme.typography.labelLarge)
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        FilterChip(choice.startNow, { choice = choice.copy(startNow = true) }, { Text("Now") }, Modifier.testTag("start-now"))
                        FilterChip(!choice.startNow, { choice = choice.copy(startNow = false) }, { Text("At a time") }, Modifier.testTag("start-at"))
                    }
                }
                if (!waits && !choice.startsNow) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = { pickDate = true }, modifier = Modifier.testTag("schedule-date")) { Text(describeTime(choice.runAt).substringBefore(",")) }
                        OutlinedButton(onClick = { pickTime = true }, modifier = Modifier.testTag("schedule-time")) {
                            Text(at.format(DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT)))
                        }
                    }
                    if (choice.runAt < System.currentTimeMillis()) Text("That time has passed, so it runs now.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                }
                if (!waits) {
                    Text("Repeat", style = MaterialTheme.typography.labelLarge)
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        FilterChip(choice.unit == null, { choice = choice.copy(unit = null) }, { Text("Once") }, Modifier.testTag("repeat-once"))
                        RecurrenceUnit.entries.forEach { u ->
                            FilterChip(choice.unit == u, { choice = choice.copy(unit = u) }, { Text(unitName(u, true).replaceFirstChar { it.uppercase() }) }, Modifier.testTag("repeat-${u.wire}"))
                        }
                    }
                }
                choice.unit?.takeIf { !waits }?.let { u ->
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Every")
                        OutlinedTextField(
                            everyText,
                            { everyText = it.filter(Char::isDigit).take(4) },
                            modifier = Modifier.width(88.dp).testTag("repeat-every"),
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                            isError = every == null || every !in 1..1000,
                        )
                        Text(unitName(u, every != 1))
                    }
                    if (u == RecurrenceUnit.Week) {
                        Text("On", style = MaterialTheme.typography.labelLarge)
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            // Monday first; 0 is Sunday on the wire.
                            listOf(1, 2, 3, 4, 5, 6, 0).forEach { d ->
                                FilterChip(
                                    d in choice.weekdays,
                                    { choice = choice.copy(weekdays = if (d in choice.weekdays) choice.weekdays - d else choice.weekdays + d) },
                                    { Text(dayOfWeek(d).getDisplayName(TextStyle.SHORT, Locale.getDefault())) },
                                    Modifier.testTag("weekday-$d"),
                                )
                            }
                        }
                        val firstDay = if (choice.startsNow) ZonedDateTime.now(zone).dayOfWeek else at.dayOfWeek
                        if (choice.weekdays.isEmpty()) Text("With no days picked, it repeats on ${firstDay.getDisplayName(TextStyle.FULL, Locale.getDefault())}s.", style = MaterialTheme.typography.bodySmall)
                    }
                    if (allowNewSession) {
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            FilterChip(choice.repeat == ScheduleRepeat.NewSession, { choice = choice.copy(repeat = ScheduleRepeat.NewSession) }, { Text("New session each time") }, Modifier.testTag("repeat-new-session"))
                            FilterChip(choice.repeat == ScheduleRepeat.SameSession, { choice = choice.copy(repeat = ScheduleRepeat.SameSession) }, { Text("Same session") }, Modifier.testTag("repeat-same-session"))
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    val picked = if (waits) choice.copy(unit = null, startNow = false, every = 1) else choice.copy(afterSettled = null, every = every ?: 1)
                    onSave(picked, promptText?.trim())
                    onDismiss()
                },
                enabled = valid,
                modifier = Modifier.testTag("schedule-save"),
            ) { Text("Save") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )

    if (pickDate) {
        // The date picker works in UTC days.
        val state = rememberDatePickerState(initialSelectedDateMillis = at.toLocalDate().atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli())
        DatePickerDialog(
            onDismissRequest = { pickDate = false },
            confirmButton = {
                TextButton(onClick = {
                    state.selectedDateMillis?.let { ms ->
                        val date = Instant.ofEpochMilli(ms).atZone(ZoneOffset.UTC).toLocalDate()
                        choice = choice.copy(runAt = ZonedDateTime.of(date, at.toLocalTime(), zone).toInstant().toEpochMilli())
                    }
                    pickDate = false
                }) { Text("OK") }
            },
            dismissButton = { TextButton(onClick = { pickDate = false }) { Text("Cancel") } },
        ) { DatePicker(state) }
    }
    if (pickTime) {
        val state = rememberTimePickerState(initialHour = at.hour, initialMinute = at.minute)
        AlertDialog(
            onDismissRequest = { pickTime = false },
            text = { TimePicker(state) },
            confirmButton = {
                TextButton(onClick = {
                    choice = choice.copy(runAt = ZonedDateTime.of(at.toLocalDate(), LocalTime.of(state.hour, state.minute), zone).toInstant().toEpochMilli())
                    pickTime = false
                }) { Text("OK") }
            },
            dismissButton = { TextButton(onClick = { pickTime = false }) { Text("Cancel") } },
        )
    }
}

/**
 * What a session's schedule will send and when, with its actions. [targetTitle] is the title of the
 * session an `afterSettled` schedule waits for (null when gone); tapping it calls [onOpenTarget].
 */
@Composable
fun ScheduleCard(schedule: Schedule, started: Boolean, onEdit: () -> Unit, onStop: () -> Unit, targetTitle: String? = null, onOpenTarget: () -> Unit = {}) {
    Card(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp).testTag("schedule-card")) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            if (schedule.afterSettled != null && targetTitle != null) {
                val linkStyle = TextLinkStyles(SpanStyle(color = MaterialTheme.colorScheme.primary, textDecoration = TextDecoration.Underline))
                val summary = buildAnnotatedString {
                    append("${if (started) "Sends" else "Starts"} when ")
                    withLink(LinkAnnotation.Clickable("schedule-target", linkStyle) { onOpenTarget() }) { append(targetTitle) }
                    append(" is settled")
                }
                Text(summary, style = MaterialTheme.typography.labelLarge, modifier = Modifier.testTag("schedule-summary"))
            } else {
                Text(describeSchedule(schedule, started, targetTitle), style = MaterialTheme.typography.labelLarge, modifier = Modifier.testTag("schedule-summary"))
            }
            if (schedule.prompt.isNotBlank()) Text(schedule.prompt, maxLines = 4, style = MaterialTheme.typography.bodyMedium)
            schedule.attachments?.takeIf { it.isNotEmpty() }?.let { files ->
                Text(files.joinToString(", ") { it.name }, style = MaterialTheme.typography.bodySmall)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = onEdit, modifier = Modifier.testTag("schedule-edit")) { Text("Edit") }
                TextButton(onClick = onStop, modifier = Modifier.testTag("schedule-stop")) {
                    Text(if (!started) "Cancel" else if (schedule.recurrence != null) "Stop repeating" else "Don't send")
                }
            }
        }
    }
}
