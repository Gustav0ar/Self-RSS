package com.selffeed.android.ui.components

import androidx.compose.foundation.interaction.DragInteraction
import kotlinx.coroutines.flow.first
import androidx.compose.foundation.ScrollState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.res.stringResource
import com.selffeed.android.R
import com.selffeed.android.network.ReadingPosition
import com.selffeed.android.ui.ReadingControls
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

internal class ParagraphAnchors {
    var bodyTop = 0
    var tops = intArrayOf()

    fun position(value: Int, max: Int): ReadingPosition {
        val paragraph = tops.indexOfLast { bodyTop + it <= value }.takeIf { it in 0..100000 }
        return ReadingPosition((value.toDouble() / max).coerceIn(0.0, 1.0), "android", paragraph)
    }

    fun offset(position: ReadingPosition, max: Int): Int {
        val top = position.paragraph?.let(tops::getOrNull)
        return if (top == null) (position.fraction * max).roundToInt() else (bodyTop + top).coerceIn(0, max)
    }
}

@Composable
internal fun ResumePosition(id: String, scroll: ScrollState, anchors: ParagraphAnchors, controls: ReadingControls) {
    var resume by remember(id) { mutableStateOf<ReadingPosition?>(null) }
    var resumed by remember(id) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(id, scroll) {
        val target = controls.resumeTarget
        if (target?.id != id) delay(350)
        val stored = controls.loadPosition(id)
        if (target?.id == id) {
            val position = stored ?: target.position
            if (position != null && position.fraction >= 0.02 && position.fraction < 0.99 && scroll.value == 0) {
                val max = snapshotFlow { scroll.maxValue }.first { it < Int.MAX_VALUE }
                if (max > 0) {
                    resume = position
                    scroll.scrollTo(anchors.offset(position, max))
                    resumed = true
                }
            }
            controls.resumeTarget = null
            return@LaunchedEffect
        }
        val position = stored ?: return@LaunchedEffect
        if (scroll.value == 0 && position.fraction >= 0.02 && position.fraction < 0.99) resume = position
    }
    // Only publish user scrolls. Reflow, measurement and paging through an
    // adjacent document must not overwrite a position from another device.
    val pending = remember(id, anchors) { mutableStateOf(false) }
    fun flush() {
        if (!pending.value) return
        pending.value = false
        if (scroll.maxValue in 1 until Int.MAX_VALUE) {
            val position = if (scroll.value == 0) ReadingPosition(0.0, "android") else anchors.position(scroll.value, scroll.maxValue)
            controls.savePosition(id, position)
        }
    }
    DisposableEffect(id, anchors) { onDispose { flush() } }
    LaunchedEffect(id, scroll, anchors) {
        launch {
            scroll.interactionSource.interactions.collect { if (it is DragInteraction.Start) pending.value = true }
        }
        snapshotFlow { scroll.isScrollInProgress }.collectLatest { moving ->
            if (!moving) {
                delay(900)
                flush()
            }
        }
    }
    resume?.let { position ->
        TextButton(onClick = {
            scope.launch {
                pending.value = false
                if (resumed) {
                    scroll.scrollTo(0)
                    controls.savePosition(id, ReadingPosition(0.0, "android"))
                } else {
                    scroll.scrollTo(anchors.offset(position, scroll.maxValue))
                }
                resumed = !resumed
            }
        }) {
            if (resumed) {
                Text(stringResource(R.string.reading_from_start))
            } else {
                Text(stringResource(R.string.reading_resume, (position.fraction * 100).roundToInt(),
                    if (position.device == "android") "Android" else "Web"))
            }
        }
    }
}
