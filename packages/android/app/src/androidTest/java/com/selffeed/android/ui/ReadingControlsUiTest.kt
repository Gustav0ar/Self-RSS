package com.selffeed.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.collectAsState
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.selffeed.android.data.AppResult
import com.selffeed.android.data.repository.SavedCoverage
import com.selffeed.android.network.HistoryEntry
import com.selffeed.android.network.ReadingPosition
import com.selffeed.android.network.OlderReadRequest
import com.selffeed.android.network.OlderReadResult
import com.selffeed.android.network.ReadingSettings
import com.selffeed.android.ui.theme.SelfFeedTheme
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class ReadingControlsUiTest {
    @get:Rule
    val composeRule = createAndroidComposeRule<ComponentActivity>()

    private val settings = mutableStateOf(ReadingSettings())
    private val requests = mutableListOf<OlderReadRequest>()
    private val coverage = MutableStateFlow(SavedCoverage(setOf("a", "b"), 3))

    @Test
    fun historyOpensAnUnfinishedArticleAndUndoUsesItsReceipt() {
        val entry = HistoryEntry("article", "Night train", "Signal Box", 100L, ReadingPosition(0.42, "web"))
        var selected: String? = null
        var undone: String? = null
        val controls = ReadingControls(
            settings = settings.value, update = {}, loadPosition = { null }, savePosition = { _, _ -> },
            older = { AppResult.Error("unused") }, coverage = coverage, retry = {},
            history = { AppResult.Success(listOf(entry)) },
        )
        composeRule.setContent {
            SelfFeedTheme {
                Column {
                    HistoryPanel(controls, controls.settings, true, null, markRead = {}) { selected = it }
                    UndoLine(BulkReceipt("batch", 2)) { undone = it }
                }
            }
        }
        composeRule.mainClock.advanceTimeBy(650)
        composeRule.onNodeWithText("Continue reading · 42% · Web").assertIsDisplayed()
        composeRule.onNodeWithText("History").performClick()
        composeRule.onNodeWithText("Unfinished").performClick()
        composeRule.onAllNodesWithText("Night train")[1].performClick()
        composeRule.onNodeWithText("Undo").performClick()
        composeRule.runOnIdle {
            assertEquals(entry.id, selected)
            assertEquals(entry, controls.resumeTarget)
            assertEquals("batch", undone)
        }
    }

    private fun showControls() {
        composeRule.setContent {
            val controls = ReadingControls(
                settings = settings.value,
                update = { settings.value = it },
                loadPosition = { null },
                savePosition = { _, _ -> },
                older = {
                    requests.add(it)
                    AppResult.Success(OlderReadResult(3, 1234L, "review"))
                },
                coverage = coverage,
                retry = { coverage.value = SavedCoverage(setOf("a", "b", "c"), 3) },
            )
            SelfFeedTheme {
                CompositionLocalProvider(LocalReadingControls provides controls) {
                    Column {
                        OlderReadButton("feed", "category")
                        ReaderModePicker("feed")
                        SavedDownloadStatus(coverage.collectAsState().value, offline = false, onlyDownloads = false) {}
                    }
                }
            }
        }
    }

    @Test
    fun olderActionRequiresOptInThenConfirmationOfTheSameFeedAndCutoff() {
        showControls()
        val label = "Mark older than 15 days as read"
        composeRule.onNodeWithText(label).assertDoesNotExist()
        composeRule.runOnIdle { settings.value = ReadingSettings(olderDays = 15) }
        composeRule.onNodeWithText(label).performClick()
        composeRule.onNodeWithText("Cancel").performClick()
        val preview = OlderReadRequest(15, preview = true, feedId = "feed")
        composeRule.runOnIdle { assertEquals(listOf(preview), requests) }
        composeRule.onNodeWithText(label).performClick()
        composeRule.onNodeWithText("Mark as read").performClick()
        composeRule.runOnIdle {
            assertEquals(listOf(preview, preview, preview.copy(preview = false, before = 1234L, reviewId = "review")), requests)
        }
    }

    @Test
    fun coverageFollowsStoredBodiesAndReaderModeTargetsOnlyTheSelectedFeed() {
        showControls()
        composeRule.onNodeWithText("2 of 3 saved texts offline").assertIsDisplayed()
        composeRule.onNodeWithText("Retry downloads").performClick()
        composeRule.onNodeWithText("3 of 3 saved texts offline").assertIsDisplayed()
        composeRule.onNodeWithText("Retry downloads").assertDoesNotExist()
        composeRule.onNodeWithText("This feed", substring = true).performClick()
        composeRule.onNodeWithText("Feed excerpt").performClick()
        composeRule.runOnIdle { assertEquals(mapOf("feed" to "excerpt"), settings.value.feedModes) }
    }
}
