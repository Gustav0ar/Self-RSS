package com.selffeed.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.selffeed.android.R
import com.selffeed.android.data.AppResult
import com.selffeed.android.network.HistoryEntry
import java.text.DateFormat
import java.util.Date

@Composable
internal fun HistoryPanel(
    controls: ReadingControls,
    online: Boolean,
    open: (String) -> Unit,
) {
    var show by remember(controls) { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), horizontalArrangement = Arrangement.End) {
        TextButton(onClick = { show = true }) { Text(stringResource(R.string.reading_history)) }
    }
    if (!show) return
    var history by remember(controls) { mutableStateOf<AppResult<List<HistoryEntry>>?>(null) }
    LaunchedEffect(controls, online) { history = controls.history() }
    AlertDialog(
        onDismissRequest = { show = false },
        containerColor = MaterialTheme.colorScheme.background,
        title = { Text(stringResource(R.string.reading_history)) },
        text = {
            when (val result = history) {
                null -> Text(stringResource(R.string.history_loading))
                is AppResult.Error -> Text(result.message)
                is AppResult.Success -> if (result.data.isEmpty()) {
                    Text(stringResource(R.string.history_empty))
                } else {
                    LazyColumn {
                        items(result.data, key = { it.id }) { entry ->
                            Column(
                                Modifier.fillMaxWidth().clickable {
                                    show = false
                                    open(entry.id)
                                }.padding(vertical = 10.dp),
                            ) {
                                Text(entry.title, style = MaterialTheme.typography.titleSmall)
                                val at = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(entry.openedAt))
                                Text("${entry.feedTitle} · $at", style = MaterialTheme.typography.bodySmall)
                            }
                            HorizontalDivider()
                        }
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
