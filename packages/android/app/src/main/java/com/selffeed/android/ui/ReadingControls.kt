package com.selffeed.android.ui

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import com.selffeed.android.network.FeedWithCounts
import com.selffeed.android.R
import com.selffeed.android.data.AppResult
import com.selffeed.android.data.repository.SavedCoverage
import com.selffeed.android.network.HistoryEntry
import com.selffeed.android.network.OlderReadRequest
import com.selffeed.android.network.OlderReadResult
import com.selffeed.android.network.ReadingPosition
import com.selffeed.android.network.ReadingSettings
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch

internal class ReadingControls(
    settings: ReadingSettings,
    val update: (ReadingSettings) -> Unit,
    val loadPosition: suspend (String) -> ReadingPosition?,
    val savePosition: (String, ReadingPosition) -> Unit,
    val older: suspend (OlderReadRequest) -> AppResult<OlderReadResult>,
    val coverage: Flow<SavedCoverage>,
    val retry: () -> Unit,
    val history: suspend () -> AppResult<List<HistoryEntry>> = { AppResult.Success(emptyList()) },
    val undo: (String) -> Unit = {},
    val onFinished: (String) -> Unit = {},
    val onGroups: (Map<String, List<String>>) -> Unit = {},
) {
    var settings by mutableStateOf(settings)
    var resumeTarget by mutableStateOf<HistoryEntry?>(null)
    var historyEntries by mutableStateOf(emptyList<HistoryEntry>())
    var finishedId by mutableStateOf<String?>(null)

    fun finish(id: String) {
        val completed = ReadingPosition(1.0, "android")
        historyEntries = historyEntries.map { if (it.id == id) it.copy(position = completed) else it }
        savePosition(id, completed)
    }
}

internal val LocalReadingControls = staticCompositionLocalOf<ReadingControls?> { null }

@Composable
internal fun ReadingOptions(feeds: List<FeedWithCounts>) {
    val controls = LocalReadingControls.current ?: return
    val settings = activeReading(controls.settings)
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(stringResource(R.string.reading_queue), style = MaterialTheme.typography.titleMedium)
        ReadingToggle(stringResource(R.string.reading_group), settings.groupDuplicates) {
            controls.update(settings.copy(groupDuplicates = it))
        }
        if (settings.groupDuplicates) ReadingToggle(stringResource(R.string.reading_group_read), settings.readGroupedCopies) {
            controls.update(settings.copy(readGroupedCopies = it))
        }
        ReadingToggle(stringResource(R.string.reading_show_older), settings.olderDays > 0) {
            controls.update(settings.copy(olderDays = if (it) 7 else 0))
        }
        if (settings.olderDays > 0) {
            var input by remember(settings.olderDays) { mutableStateOf(settings.olderDays.toString()) }
            val days = input.toIntOrNull()
            Row(verticalAlignment = Alignment.CenterVertically) {
                OutlinedTextField(
                    input, { if (it.length <= 4 && it.all(Char::isDigit)) input = it },
                    label = { Text(stringResource(R.string.reading_days)) },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    singleLine = true, modifier = Modifier.weight(1f),
                )
                TextButton(
                    enabled = days != null && days in 1..3650 && days != settings.olderDays,
                    onClick = { days?.let { controls.update(settings.copy(olderDays = it)) } },
                ) { Text(stringResource(R.string.reading_apply)) }
            }
        }
        MuteList(stringResource(R.string.reading_keyword), settings.mutedKeywords, "keyword:", settings, controls.update)
        MuteList(stringResource(R.string.reading_author), settings.mutedAuthors, "author:", settings, controls.update)
        DownloadSettings(settings, controls.update)
        if (feeds.isNotEmpty()) {
            var selectedId by remember { mutableStateOf(feeds.first().id) }
            var opened by remember { mutableStateOf(false) }
            val selected = feeds.firstOrNull { it.id == selectedId } ?: feeds.first()
            Text(stringResource(R.string.reading_by_feed), style = MaterialTheme.typography.titleSmall)
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f)) {
                    TextButton(onClick = { opened = true }) { Text(selected.title, maxLines = 2) }
                    DropdownMenu(expanded = opened, onDismissRequest = { opened = false }) {
                        feeds.forEach { feed ->
                            DropdownMenuItem(text = { Text(feed.title) }, onClick = {
                                selectedId = feed.id
                                opened = false
                            })
                        }
                    }
                }
                ReaderModePicker(selected.id)
            }
        }
    }
}

@Composable
private fun ReadingToggle(label: String, checked: Boolean, change: (Boolean) -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(label, modifier = Modifier.weight(1f))
        Switch(checked = checked, onCheckedChange = change)
    }
}

@Composable
private fun MuteList(
    label: String,
    items: List<String>,
    prefix: String,
    settings: ReadingSettings,
    update: (ReadingSettings) -> Unit,
) {
    var days by remember { mutableIntStateOf(0) }
    fun change(next: List<String>, item: String, duration: Int) {
        val until = settings.muteUntil.toMutableMap()
        if (duration == 0) until.remove(prefix + item)
        else until[prefix + item] = System.currentTimeMillis() + duration * 86_400_000L
        update(if (prefix == "author:") settings.copy(mutedAuthors = next, muteUntil = until)
            else settings.copy(mutedKeywords = next, muteUntil = until))
    }
    var input by remember(items) { mutableStateOf("") }
    val term = input.trim()
    Row(verticalAlignment = Alignment.CenterVertically) {
        OutlinedTextField(
            input, { if (it.length <= 100) input = it },
            label = { Text(label) }, singleLine = true, modifier = Modifier.weight(1f),
        )
        TextButton(
            enabled = term.isNotEmpty() && items.size < 100 && items.none { it.equals(term, true) },
            onClick = { change(items + term, term, days); input = "" },
        ) { Text(stringResource(R.string.reading_mute)) }
    }
    ReadingChoice(
        stringResource(R.string.mute_duration),
        days,
        mapOf(0 to stringResource(R.string.mute_permanent), 1 to stringResource(R.string.mute_day),
            7 to stringResource(R.string.mute_week), 30 to stringResource(R.string.mute_month)),
    ) { days = it }
    items.forEach { entry ->
        Row(verticalAlignment = Alignment.CenterVertically) {
            val until = settings.muteUntil[prefix + entry]
            Column(Modifier.weight(1f)) {
                Text(entry)
                if (until != null) Text(
                    stringResource(R.string.mute_until, java.text.DateFormat.getDateTimeInstance().format(java.util.Date(until))),
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            TextButton(onClick = { change(items - entry, entry, 0) }) { Text(stringResource(R.string.reading_unmute)) }
        }
    }
}

@Composable
internal fun SavedSearches(query: String, select: (String) -> Unit) {
    val controls = LocalReadingControls.current ?: return
    val searches = controls.settings.savedSearches
    val match = searches.firstOrNull { it.equals(query, true) }
    if (query.isBlank() && searches.isNotEmpty()) {
        Row(Modifier.horizontalScroll(rememberScrollState())) {
            searches.forEach { entry -> TextButton(onClick = { select(entry) }) { Text(entry) } }
        }
    } else if (query.length in 2..100 && (match != null || searches.size < 100)) {
        TextButton(onClick = {
            controls.update(controls.settings.copy(savedSearches = if (match == null) searches + query else searches - match))
        }) {
            Text(stringResource(if (match == null) R.string.reading_save_search else R.string.reading_remove_search))
        }
    }
}

@Composable
internal fun SavedDownloadStatus(
    counts: SavedCoverage,
    offline: Boolean,
    onlyDownloads: Boolean,
    toggleDownloads: () -> Unit,
) {
    val controls = LocalReadingControls.current ?: return
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(
            pluralStringResource(R.plurals.reading_coverage, counts.total, counts.available, counts.total),
            modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodySmall,
        )
        TextButton(onClick = toggleDownloads) {
            Text(stringResource(if (onlyDownloads) R.string.reading_show_saved else R.string.reading_offline_only))
        }
        if (!offline && counts.available < counts.total) {
            TextButton(onClick = controls.retry) { Text(stringResource(R.string.reading_retry)) }
        }
    }
}

@Composable
internal fun OlderReadButton(feedId: String?, categoryId: String?) {
    val controls = LocalReadingControls.current ?: return
    val days = controls.settings.olderDays
    if (days == 0) return
    val request = OlderReadRequest(days, preview = true, feedId = feedId, categoryId = categoryId.takeIf { feedId == null })
    val scope = rememberCoroutineScope()
    var result by remember(request) { mutableStateOf<OlderReadResult?>(null) }
    var busy by remember(request) { mutableStateOf(false) }
    var error by remember(request) { mutableStateOf<String?>(null) }
    fun submit(next: OlderReadRequest) {
        if (busy) return
        busy = true
        error = null
        scope.launch {
            try {
                when (val response = controls.older(next)) {
                    is AppResult.Error -> {
                        error = response.message
                        result = null
                    }
                    is AppResult.Success -> result = response.data.takeIf { next.preview }
                }
            } finally {
                busy = false
            }
        }
    }
    TextButton(enabled = !busy, onClick = { result = null; submit(request) }) {
        Text(pluralStringResource(R.plurals.reading_older_days, days, days))
    }
    val review = result
    if (review == null) {
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    } else if (review.count == 0) {
        Text(stringResource(R.string.reading_none))
    } else {
        AlertDialog(
            onDismissRequest = { if (!busy) result = null },
            title = { Text(stringResource(R.string.reading_confirm_title, review.count)) },
            text = {
                Column {
                    Text(pluralStringResource(R.plurals.reading_confirm_detail, days, days))
                    error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                }
            },
            confirmButton = {
                TextButton(enabled = !busy, onClick = { submit(request.copy(preview = false, before = review.before, reviewId = review.reviewId)) }) {
                    Text(stringResource(R.string.reading_confirm))
                }
            },
            dismissButton = {
                TextButton(enabled = !busy, onClick = { result = null; error = null }) { Text(stringResource(R.string.action_cancel)) }
            },
        )
    }
}

@Composable
internal fun ReaderModePicker(feedId: String) {
    val controls = LocalReadingControls.current ?: return
    var opened by remember(feedId) { mutableStateOf(false) }
    val modes = controls.settings.feedModes
    val choices = mapOf("full" to R.string.reading_full, "excerpt" to R.string.reading_excerpt, "original" to R.string.reading_original)
    Box {
        TextButton(onClick = { opened = true }) {
            Text(stringResource(R.string.reading_feed_mode, stringResource(choices.getValue(modes[feedId] ?: "full"))))
        }
        DropdownMenu(expanded = opened, onDismissRequest = { opened = false }) {
            choices.forEach { (mode, label) ->
                DropdownMenuItem(text = { Text(stringResource(label)) }, onClick = {
                    opened = false
                    val next = if (mode == "full") modes - feedId else modes + (feedId to mode)
                    controls.update(controls.settings.copy(feedModes = next))
                })
            }
        }
    }
}
