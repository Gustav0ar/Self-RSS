package com.selffeed.android.ui

import androidx.activity.compose.setContent
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeLeft
import androidx.compose.ui.test.swipeRight
import androidx.test.core.app.ActivityScenario
import com.selffeed.android.MainActivity
import com.selffeed.android.data.AppResult
import com.selffeed.android.data.FakeSelfFeedRepository
import com.selffeed.android.network.ArticleMedia
import dagger.hilt.android.testing.HiltAndroidRule
import dagger.hilt.android.testing.HiltAndroidTest
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import javax.inject.Inject
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.job
import java.util.concurrent.atomic.AtomicInteger

@HiltAndroidTest
class MainActivityHiltUiTest {
    @get:Rule(order = 0)
    val hiltRule = HiltAndroidRule(this)

    @get:Rule(order = 1)
    val composeRule = createEmptyComposeRule()

    @Inject
    lateinit var repository: FakeSelfFeedRepository

    private var scenario: ActivityScenario<MainActivity>? = null

    @Before
    fun setup() {
        hiltRule.inject()
    }

    @After
    fun closeActivity() {
        scenario?.close()
    }

    @Test
    fun mainActivity_rendersInjectedArticleList() {
        repository.reset(authenticated = true)
        launchActivity()

        composeRule.onNodeWithText("Injected Article").assertIsDisplayed()
    }

    @Test
    fun bottomTabExposesItsLabelOnlyOnceInTheMergedSemanticsTree() {
        repository.reset(authenticated = true)
        launchActivity()
        waitForText("Injected Article")

        val settings = composeRule.onNodeWithText("Settings").fetchSemanticsNode().config
        assertEquals(Role.Tab, settings[SemanticsProperties.Role])
        assertNull(settings.getOrNull(SemanticsProperties.ContentDescription))
    }

    @Test
    fun readerKeepsItsAccountAndArticleAcrossActivityRecreation() {
        repository.reset(authenticated = true)
        launchActivity()
        waitForText("Injected Article 2")
        composeRule.onNodeWithText("Injected Article 2").performClick()
        waitForContentDescription("Back to list")
        assertEquals(1, repository.restoreRequests)

        scenario!!.recreate()

        waitForContentDescription("Back to list")
        composeRule.onNodeWithText("Injected Article 2").assertIsDisplayed()
        assertEquals("Recreation must retain the authenticated model", 1, repository.restoreRequests)
    }

    @Test
    fun signOutShowsProgressAndReturnsToSettingsForRetryOnStorageFailure() {
        repository.reset(authenticated = true)
        val result = CompletableDeferred<AppResult<Boolean>>()
        repository.logoutResult = result
        launchActivity()
        waitForText("Injected Article")
        composeRule.onNodeWithContentDescription("Settings tab", useUnmergedTree = true).performClick()
        waitForText("Preferences")

        fun clickLogout() {
            composeRule.onNodeWithTag("settings-list").performScrollToNode(hasText("Logout"))
            composeRule.onNodeWithText("Logout").performClick()
        }
        clickLogout()
        waitForText("Loading your reading workspace")
        result.complete(AppResult.Error("disk full"))
        val error = "Could not finish signing out. Please try again."
        waitForText(error)
        composeRule.waitUntil(10_000) { composeRule.onAllNodesWithText(error).fetchSemanticsNodes().isEmpty() }
        repository.logoutResult = null

        clickLogout()
        waitForText("Email")
        composeRule.onNodeWithText("Email").assertIsDisplayed()
    }

    @Test
    fun signingOutWhileStoppedThenRecreatingClearsEveryAccountModel() {
        repository.reset(authenticated = true)
        launchActivity()
        waitForText("Injected Article")
        lateinit var auth: AuthViewModel
        var models = emptyList<ViewModel>()
        scenario!!.onActivity { activity ->
            auth = ViewModelProvider(activity)[AuthViewModel::class.java]
            // Capture the production Hilt models in the same account entry. Recreation returns
            // to MainActivity's normal content with an already signed-out authentication model.
            activity.setContent {
                val state by auth.state.collectAsStateWithLifecycle()
                AccountScreenScope(state.session?.ownerId) { owner ->
                    val feeds = accountViewModel<FeedsViewModel>(owner)
                    val articles = accountViewModel<ArticlesViewModel>(owner)
                    val search = accountViewModel<SearchViewModel>(owner)
                    val settings = accountViewModel<SettingsViewModel>(owner)
                    SideEffect { models = listOf(feeds, articles, search, settings) }
                }
            }
        }
        composeRule.waitUntil { models.size == 4 }
        val cleared = AtomicInteger()
        val jobs = models.map { it.viewModelScope.coroutineContext.job }
        models.forEach { it.addCloseable(AutoCloseable { cleared.incrementAndGet() }) }

        scenario!!.moveToState(Lifecycle.State.CREATED)
        scenario!!.onActivity { auth.logout() }
        composeRule.waitUntil { !auth.state.value.isAuthenticated && !auth.state.value.loading }
        scenario!!.recreate()
        scenario!!.moveToState(Lifecycle.State.RESUMED)

        waitForText("Email")
        composeRule.waitUntil { cleared.get() == 4 }
        assertTrue(jobs.all { it.isCancelled })
    }

    @Test
    fun realtimeReconnectRefreshesFlagsCountsAndMissedArticleMembership() {
        repository.reset(authenticated = true)
        launchActivity()
        waitForText("Injected Article")
        composeRule.waitUntil(timeoutMillis = 5_000) { repository.hasReadStateSubscriber() }
        val categoriesBefore = repository.categoryRequests
        val feedsBefore = repository.feedRequests
        val articlesBefore = repository.articlePagingRequests
        val articleStateBefore = repository.articleStateRefreshRequests
        val statsBefore = repository.statsRequests

        repository.addArticleWithoutRealtimeEvent(com.selffeed.android.network.ArticleListItem(
            id = "missed-article", feedId = "feed-1", feedTitle = "Injected Feed",
            title = "Article synced while disconnected", isRead = false,
        ))
        composeRule.onAllNodesWithText("Article synced while disconnected").assertCountEquals(0)
        assertTrue(repository.emitRealtimeConnected())

        composeRule.waitUntil(timeoutMillis = 5_000) {
            repository.readStateInvalidations > 0 &&
                repository.categoryRequests > categoriesBefore &&
                repository.feedRequests > feedsBefore &&
                repository.articleStateRefreshRequests > articleStateBefore &&
                repository.articlePagingRequests > articlesBefore &&
                repository.statsRequests > statsBefore
        }
        waitForText("Article synced while disconnected")
        composeRule.onNodeWithText("Article synced while disconnected").assertIsDisplayed()
        composeRule.onNodeWithText("Injected Article").assertIsDisplayed()
    }

    @Test
    fun settingsTabRetriesAStartupPreferencesFailureInsteadOfRenderingBlank() {
        repository.reset(authenticated = true, preferenceFailures = 2)
        launchActivity()
        waitForText("Injected Article")

        composeRule.onNodeWithContentDescription("Settings tab", useUnmergedTree = true).performClick()
        waitForText("Settings unavailable")
        composeRule.onNodeWithText("Retry").performClick()

        waitForText("Preferences")
        assertTrue(repository.preferenceRequests >= 3)
        composeRule.onNodeWithText("Preferences").assertIsDisplayed()
    }

    @Test
    fun shortArticleStaysUnreadUntilTheFullBodyHasBeenVisibleForFiveSeconds() {
        repository.reset(authenticated = true, hideRead = true)
        val body = "Rendered from the Hilt test repository. This is the full story."
        repository.overrideArticleDetail(
            articleId = "article-1",
            contentHtml = null,
            contentText = body,
            media = emptyList(),
        )
        launchActivity()

        waitForText("Injected Article")
        composeRule.onNodeWithText("Injected Article").performClick()

        waitForText(body)
        composeRule.onNodeWithContentDescription("Mark as read").assertIsDisplayed()
        composeRule.mainClock.advanceTimeBy(5_000)
        waitForContentDescription("Mark as unread")
        composeRule.onNodeWithContentDescription("Mark as unread").assertIsDisplayed()

        composeRule.onNodeWithContentDescription("Back to list").performClick()
        waitForContentDescription("Open feeds")
        composeRule.waitUntil(timeoutMillis = 5_000) {
            composeRule.onAllNodesWithText("Injected Article").fetchSemanticsNodes().isEmpty()
        }
        composeRule.onAllNodesWithText("Injected Article").assertCountEquals(0)
    }

    @Test
    fun manualUnreadSurvivesReaderNavigationAndReturnToList() {
        repository.reset(authenticated = true, hideRead = true)
        launchActivity()
        waitForText("Injected Article")
        composeRule.onNodeWithText("Injected Article").performClick()
        waitForContentDescription("Mark as read")
        composeRule.onNodeWithContentDescription("Mark as read").performClick()
        waitForContentDescription("Mark as unread")
        composeRule.onNodeWithContentDescription("Mark as unread").performClick()
        waitForContentDescription("Mark as read")

        scenario!!.moveToState(Lifecycle.State.CREATED)
        scenario!!.moveToState(Lifecycle.State.RESUMED)
        scenario!!.recreate()
        waitForContentDescription("Mark as read")

        composeRule.onRoot().performTouchInput { swipeLeft() }
        waitForText("Injected Article 2")
        composeRule.onRoot().performTouchInput { swipeRight() }
        waitForText("Injected Article")
        composeRule.onNodeWithContentDescription("Mark as read").assertIsDisplayed()

        composeRule.onNodeWithContentDescription("Back to list").performClick()
        waitForContentDescription("Open feeds")
        composeRule.onNodeWithText("Injected Article").assertIsDisplayed()
        composeRule.onNodeWithText("Injected Article").performClick()
        waitForContentDescription("Back to list")
        composeRule.onNodeWithContentDescription("Mark as read").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Mark as read").performClick()
        waitForContentDescription("Mark as unread")
        composeRule.onNodeWithContentDescription("Back to list").performClick()
        waitForContentDescription("Open feeds")
        composeRule.onAllNodesWithText("Injected Article").assertCountEquals(0)
    }

    @Test
    fun tappingArticleOpensReaderBeforeDetailFetchCompletes() {
        repository.reset(authenticated = true)
        repository.delayArticleDetailsBy(5_000L)
        launchActivity()

        waitForText("Injected Article 2")
        composeRule.onNodeWithText("Injected Article 2").performClick()

        waitForContentDescription("Back to list", timeoutMillis = 1_200)
        composeRule.onNodeWithText("Injected Article 2").assertIsDisplayed()
    }

    @Test
    fun articleDetailOpensInRichModeByDefault() {
        repository.reset(authenticated = true)
        repository.overrideArticleDetail(
            articleId = "article-1",
            contentHtml = "<p>Rich article body.</p>",
            contentText = "Rich article body.",
            media = emptyList(),
        )
        launchActivity()

        waitForText("Injected Article")
        composeRule.onNodeWithText("Injected Article").performClick()

        waitForText("Rich")
        composeRule.onNodeWithText("Rich").assertIsSelected()
    }

    @Test
    fun readerTextModeHidesArticleMedia() {
        val imageUrl = "https://example.com/article-image.jpg"
        repository.reset(authenticated = true)
        repository.overrideArticleDetail(
            articleId = "article-1",
            contentHtml = "<p>Text mode keeps this paragraph.</p><img src=\"$imageUrl\" />",
            contentText = "Text mode keeps this paragraph.",
            media = listOf(
                ArticleMedia(
                    id = "image-1",
                    articleId = "article-1",
                    type = "image",
                    provider = "unknown",
                    url = imageUrl,
                    position = 0,
                ),
            ),
        )
        launchActivity()

        waitForText("Injected Article")
        composeRule.onNodeWithText("Injected Article").performClick()
        waitForContentDescription("Back to list")
        composeRule.onNodeWithText("Text").performClick()

        waitForText("Text mode keeps this paragraph.")
        composeRule.onNodeWithText("Text mode keeps this paragraph.").assertIsDisplayed()
        composeRule.onNodeWithText("Media").assertDoesNotExist()
        composeRule.onAllNodesWithContentDescription("Article image").assertCountEquals(0)
    }

    @Test
    fun readerSwipeNavigatesToNextArticleInUnreadOnlyMode() {
        repository.reset(authenticated = true, hideRead = true)
        launchActivity()

        waitForText("Injected Article")
        waitForText("Injected Article 2")
        composeRule.onNodeWithText("Injected Article").performClick()
        waitForContentDescription("Back to list")

        composeRule.onRoot().performTouchInput { swipeLeft() }

        waitForText("Injected Article 2")
        composeRule.onNodeWithText("Injected Article 2").assertIsDisplayed()
    }

    @Test
    fun loginFlow_acceptsHostOnlyServerAndOpensWorkspace() {
        repository.reset(authenticated = false)
        launchActivity()

        composeRule.onNodeWithText("Server").performTextClearance()
        composeRule.onNodeWithText("Server").performTextInput("10.0.22.22:3000")
        composeRule.onNodeWithText("Email").performTextInput("reader@example.com")
        composeRule.onNodeWithText("Password").performTextInput("password123")
        composeRule.onNodeWithText("Password").performImeAction()

        composeRule.waitUntil(timeoutMillis = 5_000) {
            repository.getApiBaseUrl() == "10.0.22.22:3000"
        }
        composeRule.onNodeWithText("Injected Article").assertIsDisplayed()
    }

    private fun launchActivity() {
        scenario = ActivityScenario.launch(MainActivity::class.java)
    }

    private fun waitForText(text: String, timeoutMillis: Long = 5_000) {
        composeRule.waitUntil(timeoutMillis = timeoutMillis) {
            runCatching {
                composeRule.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
            }.getOrDefault(false)
        }
    }

    private fun waitForContentDescription(contentDescription: String, timeoutMillis: Long = 5_000) {
        composeRule.waitUntil(timeoutMillis = timeoutMillis) {
            runCatching {
                composeRule.onAllNodesWithContentDescription(contentDescription).fetchSemanticsNodes().isNotEmpty()
            }.getOrDefault(false)
        }
    }
}
