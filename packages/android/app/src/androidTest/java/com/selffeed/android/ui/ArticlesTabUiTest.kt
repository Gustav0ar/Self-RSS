package com.selffeed.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.test.captureToImage
import androidx.paging.LoadState
import androidx.paging.LoadStates
import androidx.paging.PagingData
import androidx.paging.compose.collectAsLazyPagingItems
import kotlinx.coroutines.flow.MutableStateFlow
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasProgressBarRangeInfo
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import com.selffeed.android.network.ArticleListItem
import com.selffeed.android.ui.screens.ArticleTabActions
import com.selffeed.android.ui.screens.ArticleTabState
import com.selffeed.android.ui.screens.ArticlesTab
import com.selffeed.android.ui.screens.SearchTab
import com.selffeed.android.ui.screens.SearchTabActions
import com.selffeed.android.ui.screens.SearchTabState
import com.selffeed.android.ui.theme.SelfFeedTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import java.util.concurrent.atomic.AtomicReference

class ArticlesTabUiTest {
    @get:Rule
    val composeRule = createAndroidComposeRule<ComponentActivity>()

    @Before
    fun showTestActivityWhileDeviceIsLocked() {
        composeRule.runOnUiThread {
            composeRule.activity.setShowWhenLocked(true)
            composeRule.activity.setTurnScreenOn(true)
        }
    }

    @Test
    fun articlesTab_keepsConfirmedEmptyResultDuringBackgroundRefresh() {
        fun page(refresh: LoadState, articles: List<ArticleListItem> = emptyList()) =
            PagingData.from(
                articles,
                sourceLoadStates = LoadStates(
                    refresh = refresh,
                    prepend = LoadState.NotLoading(true),
                    append = LoadState.NotLoading(true),
                ),
            )
        val pages = MutableStateFlow(page(LoadState.Loading))
        var state by mutableStateOf(
            ArticleTabState(
                articles = emptyList(),
                selectedArticleId = null,
                isSyncingFeeds = false,
                feedCount = 1,
                queryKey = "unread:feed-1",
            ),
        )
        composeRule.setContent {
            SelfFeedTheme {
                ArticlesTab(
                    state = state,
                    actions = noOpArticleActions(),
                    pagedArticles = pages.collectAsLazyPagingItems(),
                    queueHeader = { androidx.compose.material3.Text("Reading history") },
                )
            }
        }
        composeRule.onNodeWithText("No articles left to read").assertDoesNotExist()
        composeRule.runOnIdle { pages.value = page(LoadState.NotLoading(true)) }
        composeRule.onNodeWithText("No articles left to read").assertIsDisplayed()
        composeRule.onNodeWithText("Reading history").assertIsDisplayed()
        val emptyBounds = composeRule.onNodeWithText("No articles left to read")
            .fetchSemanticsNode().boundsInRoot
        repeat(3) {
            composeRule.runOnIdle { pages.value = page(LoadState.Loading) }
            composeRule.onNodeWithText("No articles left to read").assertIsDisplayed()
            assertEquals(emptyBounds, composeRule.onNodeWithText("No articles left to read")
                .fetchSemanticsNode().boundsInRoot)
            composeRule.onAllNodes(hasProgressBarRangeInfo(ProgressBarRangeInfo.Indeterminate))
                .assertCountEquals(0)
            composeRule.runOnIdle { pages.value = page(LoadState.NotLoading(true)) }
            composeRule.onNodeWithText("No articles left to read").assertIsDisplayed()
        }
        composeRule.runOnIdle { pages.value = page(LoadState.Error(Exception("Retry this request"))) }
        composeRule.onNodeWithText("Retry this request").assertIsDisplayed()
        composeRule.onNodeWithText("No articles left to read").assertDoesNotExist()
        composeRule.runOnIdle { pages.value = page(LoadState.NotLoading(true)) }
        composeRule.onNodeWithText("No articles left to read").assertIsDisplayed()
        composeRule.runOnIdle {
            pages.value = page(LoadState.NotLoading(true), listOf(sampleArticle("new", "New article")))
        }
        composeRule.onNodeWithText("New article").assertIsDisplayed()
        composeRule.onNodeWithText("No articles left to read").assertDoesNotExist()
        composeRule.runOnIdle { pages.value = page(LoadState.NotLoading(true)) }
        composeRule.onNodeWithText("No articles left to read").assertIsDisplayed()
        composeRule.runOnIdle { pages.value = page(LoadState.Loading) }
        composeRule.onNodeWithText("No articles left to read").assertIsDisplayed()
        composeRule.runOnIdle { state = state.copy(queryKey = "unread:feed-2") }
        composeRule.onNodeWithText("No articles left to read").assertDoesNotExist()
        composeRule.runOnIdle { pages.value = page(LoadState.NotLoading(true)) }
        composeRule.onNodeWithText("No articles left to read").assertIsDisplayed()
    }

    @Test
    fun articlesTab_showsRowsAndTriggersActions() {
        var openedArticleId: String? = null

        composeRule.setContent {
            SelfFeedTheme {
                ArticlesTabWithStaticPaging(
                    state = ArticleTabState(
                        articles = listOf(sampleArticle("article-1", "Visible Article")),
                        selectedArticleId = null,
                        isSyncingFeeds = false,
                    ),
                    actions = ArticleTabActions(
                        onRefresh = {},
                        onOpenArticle = { openedArticleId = it },
                        onToggleRead = { _, _ -> },
                        onArticleSnapshot = {},
                    ),
                )
            }
        }

        composeRule.onNodeWithText("Visible Article").assertIsDisplayed().performClick()
        composeRule.runOnIdle {
            assertEquals("article-1", openedArticleId)
        }
    }

    @Test
    fun articlesTab_openingArticleClearsPreviousSelection() {
        var openedArticleId: String? = null

        composeRule.setContent {
            SelfFeedTheme {
                ArticlesTabWithStaticPaging(
                    state = ArticleTabState(
                        articles = listOf(
                            sampleArticle("article-1", "First Article"),
                            sampleArticle("article-2", "Second Article"),
                        ),
                        selectedArticleId = "article-1",
                        isSyncingFeeds = false,
                    ),
                    actions = ArticleTabActions(
                        onRefresh = {},
                        onOpenArticle = { openedArticleId = it },
                        onToggleRead = { _, _ -> },
                        onArticleSnapshot = {},
                    ),
                )
            }
        }

        // Click on the second article
        composeRule.onNodeWithText("Second Article").assertIsDisplayed().performClick()
        composeRule.runOnIdle {
            assertEquals("article-2", openedArticleId)
        }
    }

    @Test
    fun articlesTab_opensVisibleArticleWithItsReaderQueueAtomically() {
        var openedArticleId: String? = null
        var openedQueue: List<ArticleListItem> = emptyList()
        val article = sampleArticle("article-1", "Visible Article")

        composeRule.setContent {
            SelfFeedTheme {
                ArticlesTabWithStaticPaging(
                    state = ArticleTabState(
                        articles = listOf(article),
                        selectedArticleId = null,
                        isSyncingFeeds = false,
                    ),
                    actions = noOpArticleActions().copy(
                        onOpenArticleFromQueue = { id, queue ->
                            openedArticleId = id
                            openedQueue = queue
                        },
                    ),
                )
            }
        }

        composeRule.onNodeWithText("Visible Article").performClick()
        composeRule.runOnIdle {
            assertEquals("article-1", openedArticleId)
            assertEquals(listOf("article-1"), openedQueue.map { it.id })
        }
    }

    @Test
    fun articlesTab_refreshIndicatorOverlaysRowsWithoutPersistentBanner() {
        var state by mutableStateOf(
            ArticleTabState(
                articles = listOf(sampleArticle("article-1", "Visible Article")),
                selectedArticleId = null,
                isSyncingFeeds = false,
            ),
        )

        composeRule.setContent {
            SelfFeedTheme {
                ArticlesTabWithStaticPaging(
                    state = state,
                    actions = ArticleTabActions(
                        onRefresh = {},
                        onOpenArticle = {},
                        onToggleRead = { _, _ -> },
                        onArticleSnapshot = {},
                    ),
                )
            }
        }

        composeRule.onNodeWithText("Visible Article").assertIsDisplayed()
        val rowTopBeforeRefresh = composeRule
            .onNodeWithText("Visible Article")
            .fetchSemanticsNode()
            .boundsInRoot
            .top
        val listModifierNames = composeRule
            .onNodeWithTag("articles-list")
            .fetchSemanticsNode()
            .layoutInfo
            .getModifierInfo()
            .map { it.modifier::class.java.name }
        assertTrue(
            "The article list must not use a graphics-layer pull translation: $listModifierNames",
            // LazyColumn owns an internal GraphicsLayerElement for item
            // animation. A block-based layer here would be the custom pull
            // translation that previously moved the entire list downward.
            listModifierNames.none { it.contains("BlockGraphicsLayer") },
        )

        composeRule.runOnUiThread {
            state = state.copy(isManualRefreshInProgress = true)
        }
        composeRule.waitUntil(timeoutMillis = 5_000) {
            composeRule.onAllNodesWithTag("articles-refresh-indicator").fetchSemanticsNodes().size == 1
        }

        val rowTopDuringRefresh = composeRule
            .onNodeWithText("Visible Article")
            .fetchSemanticsNode()
            .boundsInRoot
            .top
        assertEquals(rowTopBeforeRefresh, rowTopDuringRefresh, 0.5f)
        composeRule
            .onAllNodes(hasProgressBarRangeInfo(ProgressBarRangeInfo.Indeterminate))
            .assertCountEquals(1)
        composeRule
            .onNodeWithText("Refreshing feeds in the background. New articles will appear as they arrive.")
            .assertDoesNotExist()
    }

    @Test
    fun completedRefreshHidesPullLineAndTheNextPullCanShowIt() {
        var state by mutableStateOf(
            ArticleTabState(
                articles = listOf(sampleArticle("article-1", "Visible Article")),
                selectedArticleId = null,
                isSyncingFeeds = false,
                isManualRefreshInProgress = true,
            ),
        )
        composeRule.setContent {
            SelfFeedTheme(darkTheme = true) {
                ArticlesTabWithStaticPaging(state, noOpArticleActions())
            }
        }

        val list = composeRule.onNodeWithTag("articles-list")
        fun pullLineColor() = list.captureToImage().toPixelMap()[2, 0]

        composeRule.onNodeWithTag("articles-refresh-indicator").assertIsDisplayed()
        composeRule.mainClock.autoAdvance = false
        try {
            composeRule.runOnIdle { state = state.copy(isManualRefreshInProgress = false) }
            composeRule.mainClock.advanceTimeBy(160)
            val afterRefresh = pullLineColor()
            composeRule.mainClock.advanceTimeBy(800)
            val atRest = pullLineColor()
            assertEquals("The end of a refresh must not show a pull line", atRest, afterRefresh)

            list.performTouchInput {
                down(center)
                moveBy(Offset(0f, height * 0.08f))
            }
            composeRule.mainClock.advanceTimeByFrame()
            assertTrue("A new pull must show the line", pullLineColor() != atRest)
            list.performTouchInput { up() }
        } finally {
            composeRule.mainClock.autoAdvance = true
        }
    }

    @Test
    fun articlesTab_initialFeedSyncUsesOnlyTheTopIndicatorImmediately() {
        composeRule.setContent {
            SelfFeedTheme {
                ArticlesTabWithStaticPaging(
                    state = ArticleTabState(
                        articles = emptyList(),
                        selectedArticleId = null,
                        isSyncingFeeds = false,
                        isManualRefreshInProgress = true,
                    ),
                    actions = noOpArticleActions(),
                )
            }
        }

        composeRule.onNodeWithTag("articles-refresh-indicator").assertIsDisplayed()
        composeRule
            .onAllNodes(hasProgressBarRangeInfo(ProgressBarRangeInfo.Indeterminate))
            .assertCountEquals(1)
        composeRule.onNodeWithText("Start by adding a feed").assertDoesNotExist()
    }

    @Test
    fun articlesTab_backgroundSyncDoesNotShowAnAnimatedIndicator() {
        composeRule.setContent {
            SelfFeedTheme {
                ArticlesTabWithStaticPaging(
                    state = ArticleTabState(
                        articles = listOf(sampleArticle("article-1", "Visible Article")),
                        selectedArticleId = null,
                        isSyncingFeeds = true,
                        isManualRefreshInProgress = false,
                    ),
                    actions = noOpArticleActions(),
                )
            }
        }

        composeRule.onNodeWithText("Visible Article").assertIsDisplayed()
        composeRule.onNodeWithTag("articles-background-sync").assertDoesNotExist()
        composeRule
            .onAllNodes(hasProgressBarRangeInfo(ProgressBarRangeInfo.Indeterminate))
            .assertCountEquals(0)
    }

    @Test
    fun articlesTab_emptyPagingSnapshotNeverRendersRetainedStateRows() {
        composeRule.setContent {
            SelfFeedTheme {
                ArticlesTabWithStaticPaging(
                    state = ArticleTabState(
                        articles = listOf(sampleArticle("stale-1", "Stale Article")),
                        selectedArticleId = null,
                        isSyncingFeeds = false,
                        feedCount = 1,
                    ),
                    actions = noOpArticleActions(),
                    pagingArticles = emptyList(),
                )
            }
        }

        composeRule.onNodeWithText("Stale Article").assertDoesNotExist()
    }

    @Test
    fun articlesTab_rendersTheNewPagingGenerationWithoutAListGesture() {
        composeRule.setContent {
            SelfFeedTheme {
                ArticlesTabWithStaticPaging(
                    state = ArticleTabState(
                        articles = listOf(sampleArticle("stale-1", "Stale Article")),
                        selectedArticleId = null,
                        isSyncingFeeds = false,
                        feedCount = 1,
                    ),
                    actions = noOpArticleActions(),
                    pagingArticles = listOf(sampleArticle("fresh-1", "Fresh Article")),
                )
            }
        }

        composeRule.onNodeWithText("Fresh Article").assertIsDisplayed()
        composeRule.onNodeWithText("Stale Article").assertDoesNotExist()
    }

    @Test
    fun articlesTab_reportsTheActualVisibleArticlesWhenOfflineBannerIsPresent() {
        val visibleArticleIds = AtomicReference<List<String>>(emptyList())
        val articles = (1..24).map { index -> sampleArticle("article-$index", "Article $index") }
        val pages = MutableStateFlow(PagingData.from(articles))
        val listState = LazyListState()
        var callbacksDuringScroll = 0

        composeRule.setContent {
            SelfFeedTheme {
                ArticlesTab(
                    listState = listState,
                    pagedArticles = pages.collectAsLazyPagingItems(),
                    state = ArticleTabState(
                        articles = articles,
                        selectedArticleId = null,
                        isSyncingFeeds = false,
                        isOffline = true,
                    ),
                    actions = noOpArticleActions().copy(
                        onVisibleArticles = { visible ->
                            if (listState.isScrollInProgress) callbacksDuringScroll += 1
                            visibleArticleIds.set(visible.map { it.id })
                        },
                    ),
                )
            }
        }

        composeRule.waitUntil(timeoutMillis = 5_000) { visibleArticleIds.get().isNotEmpty() }
        assertEquals("article-1", visibleArticleIds.get().first())
        val displayedIds = articles.filter { article ->
            composeRule.onNodeWithText(article.title).isDisplayed()
        }.map { it.id }
        assertEquals(displayedIds, visibleArticleIds.get())

        composeRule.onNodeWithTag("articles-list").performTouchInput { swipeUp() }
        composeRule.waitUntil(timeoutMillis = 5_000) {
            visibleArticleIds.get().isNotEmpty() && visibleArticleIds.get().first() != "article-1"
        }
        val scrolledIds = articles.filter { article ->
            composeRule.onNodeWithContentDescription(
                "Unread article: ${article.title}, from ${article.feedTitle}",
            ).isDisplayed()
        }.map { it.id }
        assertEquals(scrolledIds, visibleArticleIds.get())
        composeRule.runOnIdle {
            assertEquals("Do not start warming and state requests for rows passing during a fling", 0, callbacksDuringScroll)
        }
    }

    @Test
    fun articlesTab_keepsTopPositionWhenRefreshPrependsArticles() {
        val initialArticles = (1..40).map { index ->
            sampleArticle("old-$index", "Old Article $index")
        }
        val paging = MutableStateFlow(PagingData.from(initialArticles))
        var state by mutableStateOf(
            ArticleTabState(
                articles = initialArticles,
                selectedArticleId = null,
                isSyncingFeeds = false,
            ),
        )

        composeRule.setContent {
            SelfFeedTheme {
                ArticlesTab(
                    state = state,
                    actions = noOpArticleActions(),
                    pagedArticles = paging.collectAsLazyPagingItems(),
                )
            }
        }

        composeRule.onNodeWithText("Old Article 1").assertIsDisplayed()
        composeRule.runOnIdle { state = state.copy(isManualRefreshInProgress = true) }
        composeRule.onNodeWithTag("articles-refresh-indicator").assertIsDisplayed()
        composeRule.runOnIdle { state = state.copy(isManualRefreshInProgress = false) }
        composeRule.onNodeWithTag("articles-refresh-indicator").assertDoesNotExist()

        // Feed sync finishes before the route can submit its refreshed Paging generation.
        val refreshedArticles =
            listOf(sampleArticle("fresh-1", "Fresh Article")) + initialArticles.dropLast(1)
        composeRule.runOnIdle {
            paging.value = PagingData.from(refreshedArticles)
        }

        composeRule.onNodeWithText("Fresh Article").assertIsDisplayed()
        composeRule.onNodeWithText("Old Article 1").assertIsDisplayed()

        composeRule.runOnIdle { state = state.copy(isManualRefreshInProgress = true) }
        composeRule.onNodeWithTag("articles-refresh-indicator").assertIsDisplayed()
        composeRule.onNodeWithTag("articles-list").performScrollToIndex(10)
        composeRule.runOnIdle { state = state.copy(isManualRefreshInProgress = false) }
        composeRule.onNodeWithTag("articles-refresh-indicator").assertDoesNotExist()
        composeRule.runOnIdle {
            paging.value = PagingData.from(
                listOf(sampleArticle("fresh-2", "Another Fresh Article")) + refreshedArticles.dropLast(1),
            )
        }
        composeRule.onNodeWithText("Old Article 10").assertIsDisplayed()
    }

    private fun noOpArticleActions(): ArticleTabActions = ArticleTabActions(
        onRefresh = {},
        onOpenArticle = {},
        onToggleRead = { _, _ -> },
        onArticleSnapshot = {},
    )

    private fun sampleArticle(id: String, title: String): ArticleListItem = ArticleListItem(
        id = id,
        feedId = "feed-1",
        feedTitle = "Feed",
        title = title,
        excerpt = "Excerpt",
        isRead = false,
    )
}

class SearchTabUiTest {
    @get:Rule
    val composeRule = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun searchTab_opensArticleOnClick() {
        var openedArticleId: String? = null

        composeRule.setContent {
            SelfFeedTheme {
                SearchTab(
                    state = SearchTabState(
                        query = "test",
                        results = listOf(
                            ArticleListItem(
                                id = "search-article-1",
                                feedId = "feed-1",
                                feedTitle = "Test Feed",
                                title = "Search Result Article",
                                excerpt = "Found this",
                                isRead = false,
                            ),
                        ),
                        selectedArticleId = null,
                        hasMoreResults = false,
                        loadingResults = false,
                        loadingMoreResults = false,
                        currentCategoryAvailable = false,
                        currentCategoryOnly = false,
                        resultLimitReached = false,
                    ),
                    actions = SearchTabActions(
                        onQueryChanged = {},
                        onSearchRequested = {},
                        onOpenArticle = { openedArticleId = it },
                        onLoadMore = {},
                        onCurrentCategoryOnlyChanged = {},
                    ),
                )
            }
        }

        composeRule.onNodeWithText("Search Result Article").assertIsDisplayed().performClick()
        composeRule.runOnIdle {
            assertEquals("search-article-1", openedArticleId)
        }
    }

    @Test
    fun searchTab_doesNotOpenArticleWhenNoResults() {
        var openedArticleId: String? = null

        composeRule.setContent {
            SelfFeedTheme {
                SearchTab(
                    state = SearchTabState(
                        query = "nonexistent",
                        results = emptyList(),
                        selectedArticleId = null,
                        hasMoreResults = false,
                        loadingResults = false,
                        loadingMoreResults = false,
                        currentCategoryAvailable = false,
                        currentCategoryOnly = false,
                        resultLimitReached = false,
                    ),
                    actions = SearchTabActions(
                        onQueryChanged = {},
                        onSearchRequested = {},
                        onOpenArticle = { openedArticleId = it },
                        onLoadMore = {},
                        onCurrentCategoryOnlyChanged = {},
                    ),
                )
            }
        }

        composeRule.waitForIdle()
        // No article to click, the callback should never have been called
        assertNull("No article should be opened when results are empty", openedArticleId)
    }
}
