package com.selffeed.android.ui.components

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.interaction.DragInteraction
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
import com.selffeed.android.ui.FINISHED_FRACTION
import com.selffeed.android.ui.ReadingControls
import com.selffeed.android.ui.unfinished
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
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
internal fun ResumePosition(
    id: String,
    scroll: ScrollState,
    anchors: ParagraphAnchors,
    controls: ReadingControls,
    contentReady: Boolean,
    isRead: Boolean = false,
) {
    if (controls.finishedId == id) return
    // Older clients marked articles read on open, even when history has a valid position.
    val resuming = remember(id) { controls.resumeTarget?.let { it.id == id && it.unfinished() } == true }
    val finished = isRead && !resuming
    var resume by remember(id) { mutableStateOf<ReadingPosition?>(null) }
    var resumed by remember(id) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    var restoredOffset by remember(id) { mutableStateOf<Int?>(null) }
    suspend fun restore(position: ReadingPosition) {
        val offset = anchors.offset(position, scroll.maxValue)
        restoredOffset = offset
        scroll.scrollTo(offset)
    }
    LaunchedEffect(id, scroll, contentReady) {
        val target = controls.resumeTarget?.takeIf { it.id == id }
        if (target == null) delay(350)
        val stored = controls.loadPosition(id)
        val position = stored ?: target?.position
        val max = snapshotFlow { scroll.maxValue }.first { it < Int.MAX_VALUE }
        if (max == 0 && !contentReady) return@LaunchedEffect
        if (target != null) controls.resumeTarget = null
        if (finished || max == 0 || scroll.value != 0 || position == null ||
            position.fraction < 0.02 || position.fraction >= FINISHED_FRACTION
        ) return@LaunchedEffect
        resume = position
        if (target != null) {
            restore(position)
            resumed = true
        }
    }
    if (finished) return
    // Only publish user scrolls. Reflow, measurement and paging through an
    // adjacent document must not overwrite a position from another device.
    val pending = remember(id, anchors) { mutableStateOf(false) }
    fun finish() {
        if (controls.finishedId == id) return
        controls.finishedId = id
        pending.value = false
        controls.finish(id)
        controls.onFinished(id)
    }
    LaunchedEffect(id, scroll, contentReady) {
        if (!contentReady) return@LaunchedEffect
        snapshotFlow { scroll.maxValue == 0 }.collectLatest { fits ->
            if (fits) {
                delay(5_000)
                finish()
            } else {
                // Accessibility scrolls can start and finish between frames. A restored
                // offset or a layout clamping the scroll position is not a forward scroll.
                var previous = scroll.value
                snapshotFlow { scroll.value }.first { offset ->
                    val forward = offset > previous && offset != restoredOffset
                    previous = offset
                    restoredOffset = null
                    forward && offset >= scroll.maxValue * FINISHED_FRACTION
                }
                finish()
            }
        }
    }
    fun flush() {
        if (!pending.value || controls.finishedId == id) return
        pending.value = false
        if (scroll.maxValue in 1 until Int.MAX_VALUE) {
            val position = if (scroll.value == 0) ReadingPosition(0.0, "android") else anchors.position(scroll.value, scroll.maxValue)
            if (position.fraction < FINISHED_FRACTION) controls.savePosition(id, position)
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
                    restore(position)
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
