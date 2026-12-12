package com.selffeed.android.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import com.selffeed.android.R
import com.selffeed.android.network.ReadingSettings
import kotlinx.coroutines.delay

internal fun ReadingSettings.activeAt(now: Long): ReadingSettings {
    if (muteUntil.isEmpty()) return this
    return copy(
        mutedAuthors = mutedAuthors.filter { (muteUntil["author:$it"] ?: Long.MAX_VALUE) > now },
        mutedKeywords = mutedKeywords.filter { (muteUntil["keyword:$it"] ?: Long.MAX_VALUE) > now },
        muteUntil = muteUntil.filterValues { it > now },
    )
}

@Composable
internal fun activeReading(settings: ReadingSettings): ReadingSettings {
    var active by remember(settings) { mutableStateOf(settings.activeAt(System.currentTimeMillis())) }
    LaunchedEffect(settings) {
        while (true) {
            val expiry = active.muteUntil.values.minOrNull() ?: break
            delay((expiry - System.currentTimeMillis()).coerceAtLeast(1L))
            active = settings.activeAt(System.currentTimeMillis())
        }
    }
    return active
}

@Composable
internal fun <T> ReadingChoice(label: String, value: T, values: Map<T, String>, change: (T) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(label, Modifier.weight(1f))
        Box {
            TextButton(onClick = { expanded = true }) { Text(values[value] ?: value.toString()) }
            DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
                values.forEach { (key, name) ->
                    DropdownMenuItem(text = { Text(name) }, onClick = {
                        expanded = false
                        change(key)
                    })
                }
            }
        }
    }
}

@Composable
internal fun DownloadSettings(settings: ReadingSettings, update: (ReadingSettings) -> Unit) {
    Text(stringResource(R.string.reading_storage), style = MaterialTheme.typography.titleMedium)
    ReadingChoice(
        stringResource(R.string.reading_limit), settings.cacheLimitMb,
        listOf(10, 50, 100, 250, 500, 1000, 2000).associateWith { stringResource(R.string.cache_mb, it) },
    ) { update(settings.copy(cacheLimitMb = it)) }
    ReadingChoice(
        stringResource(R.string.reading_network), settings.downloadPolicy,
        mapOf("any" to stringResource(R.string.reading_any), "wifi" to stringResource(R.string.reading_wifi),
            "manual" to stringResource(R.string.reading_manual)),
    ) { update(settings.copy(downloadPolicy = it)) }
    Text(stringResource(R.string.reading_protected_text), style = MaterialTheme.typography.bodySmall)
}
