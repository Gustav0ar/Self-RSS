package com.selffeed.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.selffeed.android.R
import com.selffeed.android.data.AppResult
import com.selffeed.android.network.HistoryEntry
import com.selffeed.android.network.ReadingSettings
import kotlinx.coroutines.delay
import java.text.DateFormat
import java.util.Date
import kotlin.math.roundToInt

internal const val FINISHED_FRACTION = 0.99

internal fun HistoryEntry.unfinished(): Boolean = position?.fraction?.let { it >= 0.02 && it < FINISHED_FRACTION } == true

@Composable
internal fun HistoryPanel(
    controls: ReadingControls,
    reading: ReadingSettings,
    online: Boolean,
    selected: String?,
    markRead: (String) -> Unit,
    open: (String) -> Unit,
) {
    val entries = controls.historyEntries
    var show by remember { mutableStateOf(false) }
    var unfinished by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(controls, online, selected, show) {
        if (!show && selected != null) return@LaunchedEffect
        if (!show) delay(450)
        error = null
        when (val result = controls.history()) {
            is AppResult.Success -> controls.historyEntries = result.data
            is AppResult.Error -> error = result.message
        }
    }
    fun pick(item: HistoryEntry) {
        show = false
        controls.resumeTarget = item
        open(item.id)
    }
    val next = entries.firstOrNull { entry ->
        entry.id != selected && entry.unfinished() &&
            !reading.mutedAuthors.any { it.equals(entry.author?.trim(), true) } &&
            reading.mutedKeywords.none {
                entry.title.contains(it, true) || entry.excerpt.orEmpty().contains(it, true) || entry.feedTitle.contains(it, true)
            }
    }
    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        val progress = next?.position
        if (next != null && progress != null) {
            Column(Modifier.weight(1f).clickable { pick(next) }.padding(vertical = 10.dp)) {
                Text(stringResource(R.string.continue_reading_progress, (progress.fraction * 100).roundToInt(),
                    if (progress.device == "android") "Android" else "Web"),
                    style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
                Text(next.title, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleSmall)
                LinearProgressIndicator(progress = { progress.fraction.toFloat() }, modifier = Modifier.fillMaxWidth().padding(top = 6.dp))
            }
            IconButton(onClick = {
                markRead(next.id)
                controls.finish(next.id)
            }) {
                Icon(Icons.Default.Check, contentDescription = stringResource(R.string.article_mark_read))
            }
        } else Spacer(Modifier.weight(1f))
        TextButton(onClick = { show = true }) { Text(stringResource(R.string.reading_history)) }
    }
    if (show) AlertDialog(
        onDismissRequest = { show = false },
        containerColor = MaterialTheme.colorScheme.background,
        title = { Text(stringResource(R.string.reading_history)) },
        text = {
            Column {
                TextButton(onClick = { unfinished = !unfinished }) {
                    Text(stringResource(if (unfinished) R.string.history_all else R.string.history_unfinished))
                }
                val visible = if (unfinished) entries.filter { it.unfinished() } else entries
                if (visible.isEmpty()) Text(error ?: stringResource(R.string.history_empty))
                LazyColumn(Modifier.weight(1f, fill = false)) {
                    items(visible, key = { it.id }) { entry ->
                        Column(Modifier.fillMaxWidth().clickable { pick(entry) }.padding(vertical = 10.dp)) {
                            Text(entry.title, style = MaterialTheme.typography.titleSmall)
                            val at = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(entry.openedAt))
                            Text(listOfNotNull(entry.feedTitle, at, entry.position?.let { "${(it.fraction * 100).roundToInt()}%" }).joinToString(" · "),
                                style = MaterialTheme.typography.bodySmall)
                        }
                        HorizontalDivider()
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = { show = false }) { Text(stringResource(android.R.string.ok)) } },
    )
}

@Composable
internal fun UndoLine(receipt: BulkReceipt, undo: (String) -> Unit) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(androidx.compose.ui.res.pluralStringResource(R.plurals.article_marked_all_read, receipt.count, receipt.count),
            modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
        TextButton(onClick = { undo(receipt.id) }) { Text(stringResource(R.string.reading_undo)) }
    }
}
