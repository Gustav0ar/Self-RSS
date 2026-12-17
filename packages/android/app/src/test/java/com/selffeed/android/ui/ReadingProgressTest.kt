package com.selffeed.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.unit.dp
import com.selffeed.android.data.AppResult
import com.selffeed.android.network.HistoryEntry
import com.selffeed.android.network.ReadingPosition
import com.selffeed.android.network.ReadingSettings
import com.selffeed.android.ui.components.ParagraphAnchors
import com.selffeed.android.ui.components.ResumePosition
import kotlinx.coroutines.flow.emptyFlow
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class ReadingProgressTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private val entry = HistoryEntry("a", "News", "Feed", 1, ReadingPosition(0.56, "web"))
    private val saved = mutableListOf<Pair<String, ReadingPosition>>()
    private val finished = mutableListOf<String>()
    private val controls = ReadingControls(
        settings = ReadingSettings(), update = {}, loadPosition = { entry.position },
        savePosition = { id, position -> saved.add(id to position) },
        older = { AppResult.Error("unused") }, coverage = emptyFlow(), retry = {},
        history = { AppResult.Success(listOf(entry)) },
        onFinished = { finished.add(it) },
    )

    @Test
    fun aShortArticleFinishesAfterFiveSecondsOnScreen() {
        val anchors = ParagraphAnchors()
        controls.resumeTarget = entry
        val ready = mutableStateOf(false)
        compose.setContent {
            val scroll = rememberScrollState()
            Column(Modifier.verticalScroll(scroll)) {
                ResumePosition(entry.id, scroll, anchors, controls, contentReady = ready.value)
                Text(if (ready.value) "The entire story." else "Preview")
            }
        }
        compose.mainClock.advanceTimeBy(6_000)
        compose.runOnIdle { ready.value = true }
        compose.onNodeWithText("The entire story.").assertExists()
        compose.mainClock.autoAdvance = false
        compose.mainClock.advanceTimeBy(4_900)
        compose.runOnIdle {
            assertEquals(emptyList<String>(), finished)
            assertEquals(0, saved.size)
        }
        compose.mainClock.advanceTimeBy(200)
        compose.runOnIdle {
            assertEquals(listOf(entry.id), finished)
            assertEquals(listOf(entry.id to ReadingPosition(1.0, "android")), saved)
        }
        compose.onNodeWithText("56%", substring = true).assertDoesNotExist()
    }

    @Test
    fun aScrollableArticleOnlyFinishesAtTheEnd() {
        val anchors = ParagraphAnchors()
        compose.setContent {
            val scroll = rememberScrollState()
            Column(Modifier.testTag("reader").height(240.dp).verticalScroll(scroll)) {
                ResumePosition(entry.id, scroll, anchors, controls, contentReady = true)
                Spacer(Modifier.height(1_000.dp))
            }
        }
        val reader = compose.onNodeWithTag("reader")
        reader.performSemanticsAction(SemanticsActions.ScrollBy) { it(0f, 150f) }
        compose.mainClock.advanceTimeBy(6_000)
        compose.runOnIdle { assertEquals(0, finished.size) }
        reader.performSemanticsAction(SemanticsActions.ScrollBy) { it(0f, Float.MAX_VALUE) }
        compose.mainClock.advanceTimeBy(1_200)
        compose.runOnIdle {
            assertEquals(listOf(entry.id), finished)
            assertEquals(ReadingPosition(1.0, "android"), saved.last().second)
        }
    }

    @Test
    fun markReadCompletesTheSuggestionWithoutOpeningIt() {
        var read: String? = null
        compose.setContent {
            HistoryPanel(controls, controls.settings, true, null, markRead = { read = it }) { error("Unexpected open") }
        }
        compose.mainClock.advanceTimeBy(600)
        compose.onNodeWithContentDescription("Mark read").performClick()
        compose.onNodeWithText(entry.title).assertDoesNotExist()
        compose.runOnIdle {
            assertEquals(entry.id, read)
            assertEquals(listOf(entry.id to ReadingPosition(1.0, "android")), saved)
        }
    }
}
