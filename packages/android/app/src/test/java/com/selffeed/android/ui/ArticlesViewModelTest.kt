package com.selffeed.android.ui

import androidx.lifecycle.SavedStateHandle
import com.selffeed.android.data.repository.LocalArticleState
import com.selffeed.android.data.repository.SavedStateRejection
import com.selffeed.android.data.repository.ReadStateRejection
import com.selffeed.android.R
import kotlinx.coroutines.withContext
import kotlinx.coroutines.NonCancellable

import com.selffeed.android.data.repository.BulkReadReconciliation
import com.selffeed.android.data.AppResult
import androidx.paging.PagingData
import com.selffeed.android.data.repository.ArticleMutationReceipt
import kotlinx.coroutines.flow.map
import com.selffeed.android.data.repository.ArticleRepository
import com.selffeed.android.network.ArticleDetail
import com.selffeed.android.network.ArticleListItem
import com.selffeed.android.network.ArticleMedia
import com.selffeed.android.network.ArticleReadStateChangedEvent
import com.selffeed.android.network.ArticlesMarkedReadEvent
import com.selffeed.android.network.ArticlesNewEvent
import com.selffeed.android.network.MarkAllReadResponse
import com.selffeed.android.network.ReadStateSyncEvent
import com.selffeed.android.network.ReadStateScope
import com.selffeed.android.ui.articles.ArticleWarmingManager
import com.selffeed.android.ui.articles.EnrichmentManager
import com.selffeed.android.ui.articles.ReadStateManager
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.just
import io.mockk.mockk
import io.mockk.verify
import io.mockk.runs
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ArticlesViewModelTest {
    private lateinit var repository: ArticleRepository
    private lateinit var readStateManager: ReadStateManager
    private lateinit var enrichmentManager: EnrichmentManager
    private lateinit var articleWarmingManager: ArticleWarmingManager
    private val testDispatcher = UnconfinedTestDispatcher()
    private val storedFlags = kotlinx.coroutines.flow.MutableStateFlow<Map<String, LocalArticleState>>(emptyMap())

    @Before
    fun setup() {
        Dispatchers.setMain(testDispatcher)
        repository = mockk()
        storedFlags.value = emptyMap()
        every { repository.observeArticleStates(any()) } answers {
            val ids = firstArg<Set<String>>()
            storedFlags.map { values -> AppResult.Success(values.filterKeys { it in ids }) }
        }
        coEvery { repository.refreshArticleStates(any()) } returns AppResult.Success(Unit)
        coEvery { repository.localArticleState(any()) } returns AppResult.Success(
            LocalArticleState(false, false),
        )
        coEvery { repository.article(any(), any()) } returns AppResult.Success(sampleDetail("a1"))
        coEvery { repository.markRead(any(), any(), any()) } coAnswers {
            val id = firstArg<String>()
            val receipt = ArticleMutationReceipt(java.util.UUID.randomUUID().toString())
            val old = storedFlags.value[id] ?: LocalArticleState(null, null)
            storedFlags.value += id to old.copy(isRead = secondArg(), lastReadMutationId = receipt.mutationId)
            AppResult.Success(receipt)
        }
        coEvery { repository.updateCachedReadState(any(), any(), any()) } answers {
            val id = firstArg<String>()
            val old = storedFlags.value[id] ?: LocalArticleState(null, null)
            storedFlags.value += id to old.copy(isRead = secondArg())
            secondArg<Boolean>()
        }
        coEvery { repository.updateCachedSavedState(any(), any(), any()) } answers {
            val id = firstArg<String>()
            val old = storedFlags.value[id] ?: LocalArticleState(null, null)
            storedFlags.value += id to old.copy(isSaved = secondArg())
        }
        coEvery { repository.setSaved(any(), any()) } coAnswers {
            val id = firstArg<String>()
            val receipt = ArticleMutationReceipt(java.util.UUID.randomUUID().toString())
            val old = storedFlags.value[id] ?: LocalArticleState(null, null)
            storedFlags.value += id to old.copy(isSaved = secondArg(), lastSavedMutationId = receipt.mutationId)
            AppResult.Success(receipt)
        }
        coEvery { repository.markAllRead(any(), any()) } returns AppResult.Success(
            MarkAllReadResponse(markedCount = 0),
        )
        coEvery { repository.enrichArticle(any(), any()) } returns AppResult.Success(
            com.selffeed.android.network.EnrichArticleResponse(success = false),
        )
        coEvery { repository.prefetchArticle(any()) } answers {
            AppResult.Success(sampleDetail(firstArg()))
        }
        coEvery { repository.refreshArticleDetail(any()) } returns AppResult.Success(sampleDetail("a2"))
        every { repository.cachedArticleDetail(any()) } returns null
        every { repository.articlePagingData(any()) } returns flowOf(PagingData.empty())
        every { repository.prefetchHeroImages(any()) } just runs
        every { repository.readStateRejections() } returns kotlinx.coroutines.flow.emptyFlow()
        every { repository.savedStateRejections() } returns kotlinx.coroutines.flow.emptyFlow()
        every { repository.readStateEvents() } returns kotlinx.coroutines.flow.flowOf()
        every { repository.clientId() } returns "test-client"
        coEvery { repository.invalidateReadStateCaches(any()) } just runs
        coEvery { repository.invalidateArticleContentCaches(any()) } just runs
        coEvery { repository.markCachedArticlesReadByFeeds(any()) } returns BulkReadReconciliation()

        // Create real managers with mocked repository
        readStateManager = ReadStateManager(repository)
        enrichmentManager = EnrichmentManager(repository)
        articleWarmingManager = ArticleWarmingManager(repository)
    }

    @After
    fun teardown() {
        Dispatchers.resetMain()
    }

    private fun createViewModel(): ArticlesViewModel {
        // Need to set scope before using managers
        val scope = CoroutineScope(testDispatcher)
        readStateManager.setScope(scope)
        enrichmentManager.setScope(scope)
        articleWarmingManager.setScope(scope)
        return ArticlesViewModel(
            repository,
            readStateManager,
            enrichmentManager,
            articleWarmingManager,
            SavedStateHandle(),
        )
    }

    @Test
    fun `failed article load remains actionable and retry clears its error`() = runTest {
        val model = createViewModel()
        primeArticleQueue(model)
        coEvery { repository.article("a1", false) } returns AppResult.Error("Connection unavailable")
        model.openArticle("a1")
        runCurrent()
        assertEquals(PresentationText.dynamic("Connection unavailable"), model.state.value.articleLoadError)
        assertEquals(null, model.state.value.errorMessage)
        coEvery { repository.article("a1", false) } returns AppResult.Success(sampleDetail("a1"))
        model.openArticle("a1")
        runCurrent()
        assertEquals(null, model.state.value.articleLoadError)
    }

    @Test
    fun `reconnect retries the selected article that could not load offline`() = runTest {
        val events = MutableSharedFlow<ReadStateSyncEvent>()
        every { repository.readStateEvents() } returns events
        val model = createViewModel()
        primeArticleQueue(model)
        coEvery { repository.article("a1", false) } returns AppResult.Error("Offline")
        model.openArticle("a1")
        runCurrent()
        val foreground = backgroundScope.launch { model.observeReadStateSync() }
        runCurrent()
        coEvery { repository.article("a1", true) } returns AppResult.Success(sampleDetail("a1"))
        events.emit(com.selffeed.android.network.RealtimeConnectedEvent())
        runCurrent()
        coVerify(exactly = 1) { repository.article("a1", true) }
        assertEquals(null, model.state.value.articleLoadError)
        foreground.cancel()
    }

    @Test
    fun `unrelated body events do not restart read-state reconciliation`() = runTest {
        val events = MutableSharedFlow<ReadStateSyncEvent>()
        every { repository.readStateEvents() } returns events
        val model = createViewModel()
        primeArticleQueue(model)
        val foreground = backgroundScope.launch { model.observeReadStateSync() }
        runCurrent()
        io.mockk.clearMocks(repository, answers = false, recordedCalls = true)
        repeat(40) { index ->
            events.emit(com.selffeed.android.network.ArticleUpdatedEvent(
                eventId = "update-$index", articleId = "unrelated-$index", feedId = "other",
                contentStatus = "failed", contentVersion = 2, updatedAt = "",
            ))
        }
        runCurrent()
        coVerify(exactly = 0) { repository.refreshArticleStates(any()) }
        coVerify(exactly = 0) { repository.refreshArticleDetail(any()) }
        foreground.cancel()
    }

    @Test
    fun `foreground reader renders committed Room flags without a payload event`() = runTest {
        val flags = kotlinx.coroutines.flow.MutableStateFlow<AppResult<Map<String, LocalArticleState>>>(
            AppResult.Success(mapOf("a1" to LocalArticleState(false, false))),
        )
        every { repository.observeArticleStates(any()) } returns flags
        coEvery { repository.refreshArticleStates(any()) } returns AppResult.Success(Unit)
        val viewModel = createViewModel()
        viewModel.updateArticleQueueSnapshot(listOf(sampleArticle("a1")))
        val foreground = backgroundScope.launch(testDispatcher) { viewModel.observeReadStateSync() }
        runCurrent()
        flags.value = AppResult.Success(mapOf("a1" to LocalArticleState(true, true, readRevision = 8, savedRevision = 9)))
        runCurrent()
        assertEquals(true, viewModel.state.value.articleStates["a1"]?.isRead)
        assertEquals(true, viewModel.state.value.articleStates["a1"]?.isSaved)
        foreground.cancel()
    }

    @Test
    fun `pending changes remain unknown until durable count arrives and retry keeps the count`() = runTest {
        val counts = MutableSharedFlow<Int>()
        every { repository.observePendingArticleChanges() } returns counts
        coEvery { repository.retryPendingArticleChanges() } returns Unit
        val viewModel = createViewModel()
        val observed = mutableListOf<Int>()
        backgroundScope.launch(testDispatcher) { viewModel.pendingArticleChanges.collect { observed += it } }
        runCurrent()
        assertTrue(observed.isEmpty())
        counts.emit(3)
        viewModel.retryPendingArticleChanges()
        coVerify(exactly = 1) { repository.retryPendingArticleChanges() }
        assertEquals(listOf(3), observed)
        counts.emit(0)
        assertEquals(listOf(3, 0), observed)
    }

    @Test
    fun `closing reader rejects an article response even when cancellation is ignored`() = runTest {
        assertReaderRequestInvalidated({ it.closeArticle() }, AppResult.Success(sampleDetail("a1")))
    }

    @Test
    fun `changing feed rejects a late detail response`() = runTest {
        assertReaderRequestInvalidated({ it.setScope("another-feed", null) }, AppResult.Success(sampleDetail("a1")))
    }

    @Test
    fun `changing to saved rejects a late detail error`() = runTest {
        assertReaderRequestInvalidated({ it.setSavedOnly(true) }, AppResult.Error("Old request failed"))
    }

    @Test
    fun `late automatic read failure cannot reopen reader after Back`() = runTest {
        assertLateReadFailureKeepsSelection({ it.closeArticle() }, null)
    }

    @Test
    fun `late automatic read failure cannot restore the previous feed reader`() = runTest {
        assertLateReadFailureKeepsSelection({ it.setScope("another-feed", null) }, null)
    }

    @Test
    fun `late automatic read failure cannot replace the next article`() = runTest {
        assertLateReadFailureKeepsSelection({ it.openArticle("a2") }, "a2")
    }

    private fun assertLateReadFailureKeepsSelection(navigate: (ArticlesViewModel) -> Unit, expectedId: String?) {
        val response = CompletableDeferred<AppResult<ArticleMutationReceipt>>()
        coEvery { repository.markRead("a1", true, any()) } coAnswers { response.await() }
        coEvery { repository.article(any(), any()) } answers { AppResult.Success(sampleDetail(firstArg())) }
        val viewModel = createViewModel()
        viewModel.updateArticleQueueSnapshot(listOf(sampleArticle("a1"), sampleArticle("a2")))
        viewModel.openArticle("a1")
        viewModel.onReadingFinished("a1")
        navigate(viewModel)

        response.complete(AppResult.Error("Read failed"))

        assertEquals(expectedId, viewModel.state.value.selectedArticle?.id)
    }

    private suspend fun assertReaderRequestInvalidated(
        invalidate: (ArticlesViewModel) -> Unit,
        result: AppResult<ArticleDetail>,
    ) {
        val response = CompletableDeferred<AppResult<ArticleDetail>>()
        val cancelled = CompletableDeferred<Unit>()
        coEvery { repository.article("a1", any()) } coAnswers {
            try {
                response.await()
            } catch (error: kotlinx.coroutines.CancellationException) {
                cancelled.complete(Unit)
                kotlinx.coroutines.withContext(kotlinx.coroutines.NonCancellable) { response.await() }
            }
        }
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        viewModel.openArticle("a1")
        assertNotNull(viewModel.state.value.selectedArticle)

        invalidate(viewModel)
        response.complete(result)

        assertNull(viewModel.state.value.selectedArticle)
        assertNull(viewModel.state.value.errorMessage)
        assertTrue(viewModel.state.value.readerQueue.isEmpty())
        assertTrue("The active network coroutine must also be cancelled", cancelled.isCompleted)
    }

    @Test
    fun `setScope clears the retained visible queue`() = runTest {
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        viewModel.setScope(feedId = "f-1", categoryId = null)
        assertEquals("f-1", viewModel.state.value.selectedFeedId)
        assertNull(viewModel.state.value.selectedCategoryId)
        assertTrue(viewModel.state.value.items.isEmpty())
    }

    @Test
    fun `selecting the current scope again preserves the list session`() = runTest {
        val viewModel = createViewModel()
        viewModel.setScope(feedId = "f-1", categoryId = null)
        primeArticleQueue(viewModel)
        val collection = backgroundScope.launch { viewModel.articlePagingData.collect {} }
        runCurrent()

        viewModel.setScope(feedId = "f-1", categoryId = null)
        runCurrent()

        assertEquals(listOf("a1"), viewModel.state.value.items.map { it.id })
        verify(exactly = 1) { repository.articlePagingData(any()) }
        collection.cancel()
    }

    @Test
    fun `empty settled paging snapshot clears stale visible articles`() = runTest {
        val viewModel = createViewModel()
        viewModel.updateArticleQueueSnapshot(
            listOf(sampleArticle("old-article", title = "Stale Article")),
        )

        viewModel.updateArticleQueueSnapshot(emptyList())

        assertTrue(viewModel.state.value.items.isEmpty())
    }

    @Test
    fun `empty visible snapshot does not discard the open reader queue`() = runTest {
        val viewModel = createViewModel()
        viewModel.updateArticleQueueSnapshot(
            listOf(
                sampleArticle("a1", title = "First Article"),
                sampleArticle("a2", title = "Second Article"),
            ),
        )
        viewModel.openArticle("a1")
        runCurrent()

        viewModel.updateArticleQueueSnapshot(emptyList())

        assertTrue(viewModel.state.value.items.isEmpty())
        assertEquals(listOf("a1", "a2"), viewModel.state.value.readerQueue.map { it.id })
        assertEquals("a1", viewModel.state.value.selectedArticle?.id)
    }

    @Test
    fun `opening leaves an article unread until that article is finished`() = runTest {
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        viewModel.openArticle("a1")
        runCurrent()
        viewModel.onReadingFinished("a2")
        assertEquals(false, viewModel.state.value.selectedArticle?.isRead)
        coVerify(exactly = 0) { repository.markRead(any(), any(), any()) }

        viewModel.onReadingFinished("a1")
        runCurrent()
        assertEquals(true, viewModel.state.value.articleStates["a1"]?.isRead)
        assertEquals(true, viewModel.state.value.selectedArticle?.isRead)
        coVerify(exactly = 1) { repository.markRead("a1", true, "auto_open") }
    }

    @Test
    fun `manual mode keeps a finished article unread until explicitly marked`() = runTest {
        val viewModel = createViewModel()
        viewModel.setAutoMarkReadMode("disabled")
        primeArticleQueue(viewModel)
        viewModel.openArticle("a1")
        viewModel.onReadingFinished("a1")
        runCurrent()
        assertEquals(false, viewModel.state.value.selectedArticle?.isRead)
        coVerify(exactly = 0) { repository.markRead(any(), any(), any()) }
        viewModel.markRead("a1", true)
        runCurrent()
        coVerify { repository.markRead("a1", true, "manual") }
    }

    @Test
    fun `openArticle selects retained row immediately while detail fetch is pending`() = runTest {
        val detailResult = CompletableDeferred<AppResult<ArticleDetail>>()
        coEvery { repository.article("a2", false) } coAnswers { detailResult.await() }
        val viewModel = createViewModel()
        viewModel.updateArticleQueueSnapshot(
            listOf(
                sampleArticle("a1", title = "First Article"),
                sampleArticle("a2", title = "Second Article"),
            ),
        )

        viewModel.openArticle("a2")
        runCurrent()

        assertEquals("a2", viewModel.state.value.selectedArticle?.id)
        assertEquals("Second Article", viewModel.state.value.selectedArticle?.title)
        coVerify(exactly = 0) { repository.markRead("a2", true, "auto_open") }

        detailResult.complete(
            AppResult.Success(
                sampleDetail(
                    "a2",
                    title = "Fetched Second Article"
                )
            )
        )
        runCurrent()

        assertEquals("a2", viewModel.state.value.selectedArticle?.id)
        assertEquals("Fetched Second Article", viewModel.state.value.selectedArticle?.title)
        coVerify(exactly = 0) { repository.markRead("a2", true, "auto_open") }
    }

    @Test
    fun `warmed article detail is retained and selected without a loading content swap`() =
        runTest {
            val queue = listOf(
                sampleArticle("a1", title = "First Article"),
                sampleArticle("a2", title = "Second Article"),
                sampleArticle("a3", title = "Third Article"),
            )
            coEvery { repository.prefetchArticle(any()) } answers {
                val id = firstArg<String>()
                AppResult.Success(
                    sampleDetail(
                        id = id,
                        title = "Warmed $id",
                        contentText = "Complete prefetched body for $id",
                        contentVersion = 2,
                    ),
                )
            }
            val pendingDetail = CompletableDeferred<AppResult<ArticleDetail>>()
            coEvery { repository.article("a2", false) } coAnswers { pendingDetail.await() }
            val viewModel = createViewModel()
            viewModel.updateArticleQueueSnapshot(queue)

            viewModel.warmVisibleArticles(queue)
            runCurrent()
            assertEquals(
                "Complete prefetched body for a2",
                viewModel.state.value.readerDetails["a2"]?.contentText
            )

            viewModel.openArticle("a2")
            runCurrent()

            assertEquals("a2", viewModel.state.value.selectedArticle?.id)
            assertEquals(
                "Complete prefetched body for a2",
                viewModel.state.value.selectedArticle?.contentText
            )
            pendingDetail.complete(AppResult.Success(sampleDetail("a2", title = "Fetched a2")))
        }

    @Test
    fun `openArticleFromQueue publishes tapped article before canonical detail work starts`() =
        runTest {
            val detailResult = CompletableDeferred<AppResult<ArticleDetail>>()
            lateinit var viewModel: ArticlesViewModel
            var selectedWhenDetailFetchStarted: ArticleDetail? = null
            coEvery { repository.article("a2", false) } coAnswers {
                selectedWhenDetailFetchStarted = viewModel.state.value.selectedArticle
                detailResult.await()
            }
            viewModel = createViewModel()
            val tappedArticle = sampleArticle("a2", title = "Visible during reconciliation")

            viewModel.updateArticleQueueSnapshot(emptyList())
            viewModel.openArticleFromQueue("a2", listOf(tappedArticle))

            assertEquals("a2", viewModel.state.value.selectedArticle?.id)
            assertEquals(
                "Visible during reconciliation",
                viewModel.state.value.selectedArticle?.title
            )
            assertEquals("a2", selectedWhenDetailFetchStarted?.id)
            assertEquals("Visible during reconciliation", selectedWhenDetailFetchStarted?.title)
            detailResult.complete(AppResult.Success(sampleDetail("a2")))
        }

    @Test
    fun `openArticle ignores stale detail response from an older tap`() = runTest {
        val firstDetailResult = CompletableDeferred<AppResult<ArticleDetail>>()
        coEvery { repository.article("a1", false) } coAnswers { firstDetailResult.await() }
        coEvery { repository.article("a2", false) } returns AppResult.Success(
            sampleDetail(
                "a2",
                title = "Fetched Second"
            )
        )
        val viewModel = createViewModel()
        viewModel.updateArticleQueueSnapshot(
            listOf(
                sampleArticle("a1", title = "First Article"),
                sampleArticle("a2", title = "Second Article"),
            ),
        )

        viewModel.openArticle("a1")
        runCurrent()
        viewModel.openArticle("a2")
        runCurrent()
        firstDetailResult.complete(AppResult.Success(sampleDetail("a1", title = "Fetched First")))
        runCurrent()

        assertEquals("a2", viewModel.state.value.selectedArticle?.id)
        assertEquals("Fetched Second", viewModel.state.value.selectedArticle?.title)
    }

    @Test
    fun `late partial detail refresh does not regress the open reader content`() = runTest {
        val complete = sampleDetail(
            "a1",
            contentText = "The complete article body must remain visible while refreshes finish.",
            media = listOf(sampleMedia("hero")),
            contentVersion = 2,
        )
        val partial = sampleDetail(
            "a1",
            contentText = "The complete article body",
            media = emptyList(),
            contentVersion = 1,
        )
        coEvery { repository.article("a1", false) } returns AppResult.Success(complete)
        coEvery { repository.article("a1", true) } returns AppResult.Success(partial)
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)

        viewModel.openArticle("a1")
        runCurrent()
        viewModel.openArticle("a1", forceRefresh = true)
        runCurrent()

        val displayed = viewModel.state.value.selectedArticle
        assertEquals(complete.contentText, displayed?.contentText)
        assertEquals(listOf("hero"), displayed?.media?.map { it.id })
        assertEquals(2, displayed?.contentVersion)
    }

    @Test
    fun `openAdjacentArticle uses retained article queue`() = runTest {
        coEvery { repository.article("a1", false) } returns AppResult.Success(
            sampleDetail(
                "a1",
                title = "First Article"
            )
        )
        coEvery { repository.article("a2", false) } returns AppResult.Success(
            sampleDetail(
                "a2",
                title = "Second Article"
            )
        )
        val viewModel = createViewModel()
        viewModel.updateArticleQueueSnapshot(
            listOf(
                sampleArticle("a1", title = "First Article"),
                sampleArticle("a2", title = "Second Article"),
            ),
        )

        viewModel.openArticle("a1")
        runCurrent()
        viewModel.openAdjacentArticle(1)
        runCurrent()

        assertEquals("a2", viewModel.state.value.selectedArticle?.id)
        assertEquals("Second Article", viewModel.state.value.selectedArticle?.title)
    }

    @Test
    fun `paging append extends an open feed reader beyond the original page`() = runTest {
        coEvery { repository.article(any(), false) } answers {
            val id = firstArg<String>()
            AppResult.Success(sampleDetail(id, title = "Detail $id"))
        }
        val firstPage = (1..30).map { index ->
            sampleArticle("a$index", title = "Article $index")
        }
        val secondPage = (31..60).map { index ->
            sampleArticle("a$index", title = "Article $index")
        }
        val viewModel = createViewModel()
        viewModel.updateArticleQueueSnapshot(firstPage)
        viewModel.openArticleFromQueue(
            id = "a30",
            queue = firstPage,
            tracksPaging = true,
        )
        runCurrent()

        viewModel.updateArticleQueueSnapshot(firstPage + secondPage)
        viewModel.openAdjacentArticle(1)
        runCurrent()

        assertEquals(60, viewModel.state.value.readerQueue.size)
        assertEquals("a31", viewModel.state.value.selectedArticle?.id)
        assertEquals("Detail a31", viewModel.state.value.selectedArticle?.title)
    }

    @Test
    fun `paging snapshots do not contaminate a search reader queue`() = runTest {
        val searchQueue = listOf(
            sampleArticle("search-1", title = "Search One"),
            sampleArticle("search-2", title = "Search Two"),
        )
        val viewModel = createViewModel()
        viewModel.updateArticleQueueSnapshot(listOf(sampleArticle("feed-1")))
        viewModel.openArticleFromQueue("search-1", searchQueue)

        viewModel.updateArticleQueueSnapshot(
            listOf(sampleArticle("feed-1"), sampleArticle("feed-2")),
        )

        assertEquals(searchQueue.map { it.id }, viewModel.state.value.readerQueue.map { it.id })
        assertEquals(false, viewModel.state.value.readerQueueTracksPaging)
    }

    @Test
    fun `visible reader page tracks the current feed immediately in both directions`() = runTest {
        val viewModel = createViewModel()
        viewModel.updateArticleQueueSnapshot(
            listOf(
                sampleArticle("a1", title = "First Article", feedTitle = "First Feed"),
                sampleArticle("a2", title = "Second Article", feedTitle = "Second Feed"),
            ),
        )
        viewModel.openArticle("a1")
        runCurrent()

        viewModel.onReaderPageChanged("a2")
        assertEquals("a2", viewModel.state.value.visibleReaderArticleId)
        assertEquals("Second Feed", viewModel.state.value.currentReaderFeedTitle())

        viewModel.onReaderPageChanged("a1")
        assertEquals("a1", viewModel.state.value.visibleReaderArticleId)
        assertEquals("First Feed", viewModel.state.value.currentReaderFeedTitle())
    }

    @Test
    fun `search article opens from its own queue without flashing the previous reader`() = runTest {
        coEvery { repository.article("search-1", false) } returns
                AppResult.Success(sampleDetail("search-1", title = "Fetched Search One"))
        coEvery { repository.article("search-2", false) } returns
                AppResult.Success(sampleDetail("search-2", title = "Fetched Search Two"))
        val viewModel = createViewModel()
        viewModel.updateArticleQueueSnapshot(
            listOf(
                sampleArticle(
                    "feed-article",
                    title = "Feed Article"
                )
            )
        )
        viewModel.openArticle("feed-article")
        val searchQueue = listOf(
            sampleArticle("search-1", title = "Search One"),
            sampleArticle("search-2", title = "Search Two"),
        )

        viewModel.openArticleFromQueue("search-1", searchQueue)
        assertEquals("search-1", viewModel.state.value.selectedArticle?.id)
        assertEquals(searchQueue.map { it.id }, viewModel.state.value.readerQueue.map { it.id })

        viewModel.openAdjacentArticle(1)
        assertEquals("search-2", viewModel.state.value.selectedArticle?.id)
    }

    @Test
    fun `closeArticle clears the selected article`() = runTest {
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        viewModel.openArticle("a1")
        viewModel.closeArticle()
        assertNull(viewModel.state.value.selectedArticle)
    }

    @Test
    fun `reading and closing an article preserves the active paging generation`() = runTest {
        val viewModel = createViewModel()
        val collection = backgroundScope.launch { viewModel.articlePagingData.collect {} }
        runCurrent()
        primeArticleQueue(viewModel)

        viewModel.openArticle("a1")
        viewModel.onReadingFinished("a1")
        viewModel.closeArticle()
        runCurrent()

        assertEquals(listOf("a1"), viewModel.state.value.items.map { it.id })
        assertEquals(true, viewModel.state.value.articleStates["a1"]?.isRead)
        verify(exactly = 1) { repository.articlePagingData(any()) }
        collection.cancel()
    }

    @Test
    fun `background article availability does not replace the active paging generation`() =
        runTest {
            val remoteEvents = MutableSharedFlow<ReadStateSyncEvent>()
            every { repository.readStateEvents() } returns remoteEvents
            val viewModel = createViewModel()
            val collection = backgroundScope.launch { viewModel.articlePagingData.collect {} }
            runCurrent()
            primeArticleQueue(viewModel)
            val realtime = backgroundScope.launch { viewModel.observeReadStateSync() }
            runCurrent()

            remoteEvents.emit(
                ArticlesNewEvent(
                    eventId = "new-1",
                    feedId = "f-1",
                    articleIds = listOf("a-new"),
                    count = 1,
                    updatedAt = "2026-07-14T00:00:00.000Z",
                ),
            )
            runCurrent()

            assertEquals(listOf("a1"), viewModel.state.value.items.map { it.id })
            verify(exactly = 1) { repository.articlePagingData(any()) }
            coVerify { repository.invalidateArticleContentCaches() }
            realtime.cancel()
            collection.cancel()
        }

    @Test
    fun `markRead updates the local list optimistically`() = runTest {
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        viewModel.markRead("a1", true)
        val s = viewModel.state.value
        assertTrue(s.articleStates["a1"]?.isRead == true)
    }

    @Test
    fun `navigating and marking articles read under hideRead preserves the session list until refresh`() = runTest {
        coEvery { repository.article(any(), false) } answers {
            AppResult.Success(sampleDetail(firstArg()))
        }
        val viewModel = createViewModel()
        val collection = backgroundScope.launch { viewModel.articlePagingData.collect {} }
        runCurrent()
        viewModel.setFilter(sort = null, hideRead = true)
        runCurrent()
        viewModel.updateArticleQueueSnapshot(
            listOf(
                sampleArticle("a1", title = "First"),
                sampleArticle("a2", title = "Second"),
                sampleArticle("a3", title = "Third"),
            ),
        )

        viewModel.openArticle("a1")
        runCurrent()
        viewModel.onReadingFinished("a1")
        viewModel.openAdjacentArticle(1)
        runCurrent()
        viewModel.onReadingFinished("a2")
        runCurrent()
        viewModel.closeArticle()
        runCurrent()

        // Both read articles stay marked read in the active paging generation (initial + setFilter = 2).
        assertEquals(true, viewModel.state.value.articleStates["a1"]?.isRead)
        assertEquals(true, viewModel.state.value.articleStates["a2"]?.isRead)
        assertEquals(listOf("a1", "a2", "a3"), viewModel.state.value.items.map { it.id })
        verify(exactly = 2) { repository.articlePagingData(any()) }

        // Explicit list refresh starts a new paging generation to drop read items.
        viewModel.refreshArticles()
        runCurrent()
        verify(exactly = 3) { repository.articlePagingData(any()) }
        collection.cancel()
    }

    @Test
    fun `manual unread is preserved when opening the article again`() = runTest {
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)

        viewModel.markRead("a1", false)
        runCurrent()
        viewModel.openArticle("a1")
        viewModel.onReadingFinished("a1")
        runCurrent()

        assertEquals(false, viewModel.state.value.selectedArticle?.isRead)
        assertEquals(false, viewModel.state.value.articleStates["a1"]?.isRead)
        coVerify(exactly = 0) { repository.markRead("a1", true, "auto_open") }
    }

    @Test
    fun `markRead failure rolls back the visible override`() = runTest {
        coEvery { repository.markRead(any(), any(), any()) } returns AppResult.Error("nope")
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)

        viewModel.markRead("a1", true)
        runCurrent()

        assertEquals(false, viewModel.state.value.articleStates["a1"]?.isRead)
    }

    @Test
    fun `remote read event updates local article state and published overrides`() = runTest {
        val remoteEvents = MutableSharedFlow<ReadStateSyncEvent>()
        every { repository.readStateEvents() } returns remoteEvents
        val event = ArticleReadStateChangedEvent(
            eventId = "event-1",
            articleId = "a1",
            feedId = "f-1",
            isRead = true,
            source = "manual",
            clientId = "other-client",
            updatedAt = "2026-06-21T00:00:00.000Z",
        )
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)

        val realtime = backgroundScope.launch { viewModel.observeReadStateSync() }
        runCurrent()
        remoteEvents.emit(event)
        runCurrent()
        realtime.cancel()

        assertEquals(true, viewModel.state.value.articleStates["a1"]?.isRead)
        coVerify { repository.updateCachedReadState("a1", true) }
    }

    @Test
    fun `remote mark-all event greys retained rows without refreshing them away`() = runTest {
        val remoteEvents = MutableSharedFlow<ReadStateSyncEvent>()
        every { repository.readStateEvents() } returns remoteEvents
        val event = ArticlesMarkedReadEvent(
            eventId = "event-1",
            feedIds = listOf("f-1"),
            scope = ReadStateScope(feedId = "f-1"),
            markedCount = 1,
            clientId = "other-client",
            updatedAt = "2026-06-21T00:00:00.000Z",
        )
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)

        val realtime = backgroundScope.launch { viewModel.observeReadStateSync() }
        runCurrent()
        remoteEvents.emit(event)
        storedFlags.value = mapOf("a1" to LocalArticleState(true, false))
        runCurrent()
        realtime.cancel()

        assertEquals(listOf("a1"), viewModel.state.value.items.map { it.id })
        assertEquals(true, viewModel.state.value.articleStates["a1"]?.isRead)
    }

    @Test
    fun `markAllRead marks loaded articles without reloading`() = runTest {
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        val foreground = backgroundScope.launch { viewModel.observeReadStateSync() }
        viewModel.markAllRead()
        storedFlags.value = mapOf("a1" to LocalArticleState(true, false))
        runCurrent()
        val s = viewModel.state.value
        assertTrue(s.articleStates["a1"]?.isRead == true)
        foreground.cancel()
        coVerify { repository.markAllRead(null, null) }
    }

    @Test
    fun `openUnreadShortcut preserves hideRead across bootstrap preference application`() = runTest {
        val viewModel = createViewModel()
        viewModel.openUnreadShortcut()
        assertEquals(true, viewModel.state.value.hideRead)
        assertEquals(false, viewModel.state.value.savedOnly)

        // Bootstrap preferences with hideRead=false must not override the shortcut destination.
        viewModel.applyPreferences(defaultSort = "latest", hideRead = false, autoMarkReadMode = "on_open")
        assertEquals(true, viewModel.state.value.hideRead)
        assertEquals(AutoMarkReadPreference.WHEN_FINISHED, viewModel.state.value.autoMarkReadMode)

        // Subsequent explicit preference updates from Settings still apply normally.
        viewModel.applyPreferences(defaultSort = "oldest", hideRead = false, autoMarkReadMode = "disabled")
        assertEquals(false, viewModel.state.value.hideRead)
        assertEquals("oldest", viewModel.state.value.sort)
    }

    @Test
    fun `setFilter updates state and invalidates the Room-backed pager`() = runTest {
        val viewModel = createViewModel()

        viewModel.setFilter(sort = "oldest", hideRead = true)

        assertEquals("oldest", viewModel.state.value.sort)
        assertEquals(true, viewModel.state.value.hideRead)
    }

    @Test
    fun `saved destination uses an exclusive saved-only paging scope`() = runTest {
        val viewModel = createViewModel()
        viewModel.setScope(feedId = "f-1", categoryId = null)
        viewModel.setSavedOnly(true)
        val collection = backgroundScope.launch { viewModel.articlePagingData.collect {} }
        runCurrent()

        assertTrue(viewModel.state.value.savedOnly)
        assertNull(viewModel.state.value.selectedFeedId)
        assertNull(viewModel.state.value.selectedCategoryId)
        verify { repository.articlePagingData(match { it.savedOnly }) }
        collection.cancel()
    }

    @Test
    fun `an older read acceptance cannot replace the latest local unread action`() = runTest {
        val firstStarted = CompletableDeferred<Unit>()
        val releaseFirst = CompletableDeferred<Unit>()
        coEvery { repository.markRead("a1", true, any()) } coAnswers {
            firstStarted.complete(Unit)
            kotlinx.coroutines.withContext(kotlinx.coroutines.NonCancellable) { releaseFirst.await() }
            AppResult.Success(ArticleMutationReceipt("test-choice"))
        }
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        viewModel.markRead("a1", true)
        runCurrent()
        assertTrue(firstStarted.isCompleted)
        viewModel.markRead("a1", false)
        runCurrent()
        releaseFirst.complete(Unit)
        runCurrent()
        assertEquals(false, viewModel.state.value.articleStates["a1"]?.isRead)
        assertEquals(false, readStateManager.knownArticleReadStates()["a1"])
    }

    @Test
    fun `a rejected older save cannot roll back a later accepted bookmark`() = runTest {
        val releaseFirst = CompletableDeferred<Unit>()
        var saves = 0
        coEvery { repository.setSaved("a1", true) } coAnswers {
            if (++saves == 1) {
                kotlinx.coroutines.withContext(kotlinx.coroutines.NonCancellable) { releaseFirst.await() }
                AppResult.Error("older failure")
            } else AppResult.Success(ArticleMutationReceipt("test-choice"))
        }
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        var failures = 0
        viewModel.setSaved("a1", true) { failures++ }
        runCurrent()
        viewModel.setSaved("a1", false)
        viewModel.setSaved("a1", true)
        runCurrent()
        releaseFirst.complete(Unit)
        runCurrent()
        assertEquals(true, viewModel.state.value.articleStates["a1"]?.isSaved)
        assertEquals(0, failures)
        assertNull(viewModel.state.value.errorMessage)
    }

    @Test
    fun `local unread during a suspended remote receipt keeps the latest visible choice`() = runTest {
        val remoteEvents = MutableSharedFlow<ReadStateSyncEvent>()
        every { repository.readStateEvents() } returns remoteEvents
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        coEvery { repository.updateCachedReadState("a1", true, any()) } coAnswers {
            started.complete(Unit)
            release.await()
            true
        }
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        val realtime = backgroundScope.launch { viewModel.observeReadStateSync() }
        runCurrent()
        remoteEvents.emit(ArticleReadStateChangedEvent(
            eventId = "delayed", articleId = "a1", feedId = "f-1", isRead = true,
            source = "manual", clientId = "other", updatedAt = "2026-09-12T00:00:00Z", revision = 10,
        ))
        runCurrent()
        assertTrue(started.isCompleted)
        viewModel.markRead("a1", false)
        runCurrent()
        release.complete(Unit)
        runCurrent()
        assertEquals(false, viewModel.state.value.articleStates["a1"]?.isRead)
        realtime.cancel()
    }

    @Test
    fun `own bulk completion preserves a newer pending unread action`() = runTest {
        val release = CompletableDeferred<Unit>()
        coEvery { repository.markAllRead(null, null) } coAnswers {
            release.await()
            AppResult.Success(MarkAllReadResponse(markedCount = 1, feedIds = listOf("f-1")))
        }
        coEvery { repository.markCachedArticlesReadByFeeds(setOf("f-1")) } returns
            BulkReadReconciliation(unreadArticleFeeds = mapOf("a1" to "f-1"))
        coEvery { repository.updateCachedReadState("a1", true, any()) } returns false
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        viewModel.markAllRead()
        runCurrent()
        viewModel.markRead("a1", false)
        release.complete(Unit)
        runCurrent()
        assertEquals(false, viewModel.state.value.articleStates["a1"]?.isRead)
    }

    @Test
    fun `an action that fails after receipt admission cannot reappear when that receipt resumes`() = runTest {
        val events = MutableSharedFlow<ReadStateSyncEvent>()
        every { repository.readStateEvents() } returns events
        val failAction = CompletableDeferred<Unit>()
        val releaseReceipt = CompletableDeferred<Unit>()
        coEvery { repository.markRead("a1", false, any()) } coAnswers {
            failAction.await()
            AppResult.Error("write failed")
        }
        coEvery { repository.localArticleState("a1") } returns AppResult.Success(
            LocalArticleState(true, false),
        )
        coEvery { repository.updateCachedReadState("a1", true, any()) } coAnswers {
            releaseReceipt.await()
            true
        }
        storedFlags.value = mapOf("a1" to LocalArticleState(true, false))
        val viewModel = createViewModel()
        viewModel.updateArticleQueueSnapshot(listOf(sampleArticle("a1").copy(isRead = true)))
        viewModel.markRead("a1", false)
        val realtime = backgroundScope.launch { viewModel.observeReadStateSync() }
        runCurrent()
        events.emit(ArticleReadStateChangedEvent(
            eventId = "receipt", articleId = "a1", feedId = "f-1", isRead = true,
            source = "manual", clientId = "other", updatedAt = "2026-09-12T00:00:00Z", revision = 10,
        ))
        runCurrent()
        failAction.complete(Unit)
        runCurrent()
        assertEquals(true, viewModel.state.value.articleStates["a1"]?.isRead)
        releaseReceipt.complete(Unit)
        runCurrent()
        assertEquals(true, viewModel.state.value.articleStates["a1"]?.isRead)
        realtime.cancel()
    }

    @Test
    fun `marking an empty category read never reconciles the all-feeds scope`() = runTest {
        val viewModel = createViewModel()
        viewModel.setScope(null, "empty-category")
        viewModel.markAllRead()
        runCurrent()
        coVerify(exactly = 0) { repository.markCachedArticlesReadByFeeds(any()) }
    }

    @Test
    fun `local failure after successful mark-all is recoverable`() = runTest {
        io.mockk.mockkStatic(android.util.Log::class)
        every { android.util.Log.w(any(), any<String>(), any<Throwable>()) } returns 0
        try {
            coEvery { repository.markCachedArticlesReadByFeeds(any()) } throws java.io.IOException("disk unavailable")
            val viewModel = createViewModel()
            primeArticleQueue(viewModel)
            viewModel.markAllRead()
            runCurrent()
            assertNotNull(viewModel.state.value.errorMessage)
            assertNull(viewModel.state.value.statusMessage)
        } finally { io.mockk.unmockkStatic(android.util.Log::class) }
    }

    @Test
    fun `a reader response cannot overwrite a bookmark awaiting durable acceptance`() = runTest {
        val detail = CompletableDeferred<Unit>()
        val save = CompletableDeferred<Unit>()
        coEvery { repository.article("a1", any()) } coAnswers {
            detail.await()
            AppResult.Success(sampleDetail("a1"))
        }
        coEvery { repository.setSaved("a1", true) } coAnswers {
            save.await()
            AppResult.Success(ArticleMutationReceipt("test-choice"))
        }
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        viewModel.openArticle("a1")
        runCurrent()
        viewModel.setSaved("a1", true)
        detail.complete(Unit)
        runCurrent()
        assertEquals(true, viewModel.state.value.selectedArticle?.isSaved)
        assertEquals(true, viewModel.state.value.readerDetails["a1"]?.isSaved)
        save.complete(Unit)
        runCurrent()
        assertEquals(true, viewModel.state.value.selectedArticle?.isSaved)
    }

    @Test
    fun `superseded local read completion only publishes the latest action`() = runTest {
        val release = CompletableDeferred<Unit>()
        coEvery { repository.markRead("a1", true, any()) } coAnswers {
            kotlinx.coroutines.withContext(kotlinx.coroutines.NonCancellable) { release.await() }
            AppResult.Success(ArticleMutationReceipt("test-choice"))
        }
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        val published = mutableListOf<Boolean>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) {
            viewModel.state.collect { state ->
                state.articleStates["a1"]?.isRead?.let { published += it }
            }
        }
        viewModel.markRead("a1", true)
        runCurrent()
        viewModel.markRead("a1", false)
        release.complete(Unit)
        runCurrent()
        assertEquals(false, published.last())
        assertEquals(false, viewModel.state.value.articleStates["a1"]?.isRead)
    }

    @Test
    fun `completed save survives older reader content and a newer remote unsave still applies`() = runTest {
        val response = CompletableDeferred<AppResult<ArticleDetail>>()
        coEvery { repository.article("a1", false) } coAnswers { response.await() }
        var storedSaved = false
        coEvery { repository.localArticleState("a1") } coAnswers {
            AppResult.Success(LocalArticleState(false, storedSaved))
        }
        coEvery { repository.setSaved("a1", true) } coAnswers {
            storedSaved = true
            storedFlags.value = mapOf("a1" to LocalArticleState(false, true, lastSavedMutationId = "test-choice"))
            AppResult.Success(ArticleMutationReceipt("test-choice"))
        }
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        backgroundScope.launch(testDispatcher) { viewModel.observeReadStateSync() }
        viewModel.openArticle("a1")
        runCurrent()
        viewModel.setSaved("a1", true)
        runCurrent()
        response.complete(AppResult.Success(sampleDetail("a1").copy(contentText = "Richer reader content", isSaved = false)))
        runCurrent()
        assertEquals(true, viewModel.state.value.selectedArticle?.isSaved)
        assertEquals("Richer reader content", viewModel.state.value.selectedArticle?.contentText)
        storedSaved = false
        storedFlags.value = mapOf("a1" to LocalArticleState(false, false, lastSavedMutationId = "test-choice"))
        coEvery { repository.article("a1", true) } returns AppResult.Success(sampleDetail("a1").copy(isSaved = false))
        viewModel.openArticle("a1", forceRefresh = true)
        runCurrent()
        assertEquals(false, viewModel.state.value.selectedArticle?.isSaved)
    }

    @Test
    fun `save completed during final reader state lookup cannot be overwritten`() = runTest {
        val stateLookup = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        var storedSaved = false
        var reads = 0
        coEvery { repository.localArticleState("a1") } coAnswers {
            val captured = storedSaved
            if (reads++ == 0) { stateLookup.complete(Unit); release.await() }
            AppResult.Success(LocalArticleState(false, captured))
        }
        coEvery { repository.setSaved("a1", true) } coAnswers { storedSaved = true; AppResult.Success(ArticleMutationReceipt("test-choice")) }
        val viewModel = createViewModel()
        viewModel.openArticle("a1")
        stateLookup.await()
        viewModel.setSaved("a1", true)
        runCurrent()
        release.complete(Unit)
        runCurrent()
        assertEquals(true, viewModel.state.value.selectedArticle?.isSaved)
        assertTrue(reads >= 2)
    }

    @Test
    fun `reader close cancels the final stored-state projection`() = runTest {
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        coEvery { repository.localArticleState("a1") } coAnswers {
            withContext(NonCancellable) { started.complete(Unit); release.await() }
            AppResult.Success(LocalArticleState(false, false))
        }
        val viewModel = createViewModel()
        viewModel.openArticle("a1")
        started.await()
        viewModel.closeArticle()
        release.complete(Unit)
        runCurrent()
        assertNull(viewModel.state.value.selectedArticle)
        assertTrue(viewModel.state.value.readerDetails.isEmpty())
    }

    @Test
    fun `late prefetch preserves a completed bookmark while accepting richer content`() = runTest {
        val release = CompletableDeferred<AppResult<ArticleDetail>>()
        coEvery { repository.prefetchArticle("a1") } coAnswers { release.await() }
        var storedSaved = false
        coEvery { repository.localArticleState("a1") } coAnswers {
            AppResult.Success(LocalArticleState(false, storedSaved))
        }
        coEvery { repository.setSaved("a1", true) } coAnswers { storedSaved = true; AppResult.Success(ArticleMutationReceipt("test-choice")) }
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        viewModel.warmVisibleArticles(viewModel.state.value.items)
        viewModel.setSaved("a1", true)
        runCurrent()
        release.complete(AppResult.Success(sampleDetail("a1").copy(contentText = "Warmed content", isSaved = false)))
        runCurrent()
        assertEquals(true, viewModel.state.value.readerDetails["a1"]?.isSaved)
        assertEquals("Warmed content", viewModel.state.value.readerDetails["a1"]?.contentText)
    }

    @Test
    fun `late enrichment preserves a completed bookmark`() = runTest {
        val old = sampleDetail("a1").copy(canonicalUrl = "https://example.invalid/article", isEnriched = false)
        coEvery { repository.article("a1", false) } returns AppResult.Success(old)
        val response = CompletableDeferred<AppResult<ArticleDetail>>()
        coEvery { repository.article("a1", true) } coAnswers { response.await() }
        var storedSaved = false
        coEvery { repository.localArticleState("a1") } coAnswers {
            AppResult.Success(LocalArticleState(false, storedSaved))
        }
        coEvery { repository.setSaved("a1", true) } coAnswers { storedSaved = true; AppResult.Success(ArticleMutationReceipt("test-choice")) }
        val viewModel = createViewModel()
        viewModel.openArticle("a1")
        runCurrent()
        testScheduler.advanceTimeBy(600)
        runCurrent()
        viewModel.setSaved("a1", true)
        runCurrent()
        response.complete(AppResult.Success(old.copy(contentText = "Enriched content", isEnriched = true)))
        runCurrent()
        assertEquals(true, viewModel.state.value.selectedArticle?.isSaved)
        assertEquals("Enriched content", viewModel.state.value.selectedArticle?.contentText)
    }

    @Test
    fun `delayed rejection ignores an acknowledged newer bookmark and uses current state for a matching rejection`() = runTest {
        val rejections = MutableSharedFlow<SavedStateRejection>()
        every { repository.savedStateRejections() } returns rejections
        var current = LocalArticleState(false, true, lastSavedMutationId = "new")
        coEvery { repository.localArticleState("a1") } coAnswers { AppResult.Success(current) }
        storedFlags.value = mapOf("a1" to current)
        val viewModel = createViewModel()
        backgroundScope.launch(testDispatcher) { viewModel.observeReadStateSync() }
        viewModel.openArticle("a1")
        runCurrent()
        rejections.emit(SavedStateRejection("a1", false, "old"))
        runCurrent()
        assertEquals(true, viewModel.state.value.selectedArticle?.isSaved)
        assertNull(viewModel.state.value.errorMessage)
        current = current.copy(isSaved = false)
        storedFlags.value = mapOf("a1" to current)
        rejections.emit(SavedStateRejection("a1", true, "new"))
        runCurrent()
        assertEquals(false, viewModel.state.value.selectedArticle?.isSaved)
        assertEquals(PresentationText.resource(R.string.article_update_saved_failed), viewModel.state.value.errorMessage)
    }

    @Test
    fun `save completed during a rejection lookup makes the old notification obsolete`() = runTest {
        val rejections = MutableSharedFlow<SavedStateRejection>()
        every { repository.savedStateRejections() } returns rejections
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        var current = LocalArticleState(false, false, lastSavedMutationId = "old")
        var reads = 0
        coEvery { repository.localArticleState("a1") } coAnswers {
            val captured = current
            if (reads++ == 0) { started.complete(Unit); release.await() }
            AppResult.Success(captured)
        }
        coEvery { repository.setSaved("a1", true) } coAnswers {
            current = current.copy(isSaved = true, lastSavedMutationId = "new")
            AppResult.Success(ArticleMutationReceipt("test-choice"))
        }
        val viewModel = createViewModel()
        val notification = backgroundScope.launch { rejections.emit(SavedStateRejection("a1", false, "old")) }
        started.await()
        viewModel.setSaved("a1", true)
        runCurrent()
        release.complete(Unit)
        notification.join()
        runCurrent()
        assertNull(viewModel.state.value.errorMessage)
        assertTrue(reads >= 2)
    }

    @Test
    fun `a rejected read reports its failure and ignores a later stale rejection`() = runTest {
        val rejections = MutableSharedFlow<ReadStateRejection>()
        every { repository.readStateRejections() } returns rejections
        var current = LocalArticleState(false, false, lastReadMutationId = "first")
        coEvery { repository.localArticleState("a1") } coAnswers { AppResult.Success(current) }
        coEvery { repository.markRead("a1", true, any()) } coAnswers {
            storedFlags.value = mapOf("a1" to current.copy(isRead = true))
            AppResult.Success(ArticleMutationReceipt("first"))
        }
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        backgroundScope.launch(testDispatcher) { viewModel.observeReadStateSync() }
        viewModel.markRead("a1", true)
        runCurrent()
        storedFlags.value = mapOf("a1" to current)
        rejections.emit(ReadStateRejection("a1", "first"))
        runCurrent()
        assertEquals(false, viewModel.state.value.articleStates["a1"]?.isRead)
        assertEquals(PresentationText.resource(R.string.article_update_read_failed), viewModel.state.value.errorMessage)
        viewModel.clearMessages()
        current = current.copy(lastReadMutationId = "second")
        storedFlags.value = mapOf("a1" to current)
        rejections.emit(ReadStateRejection("a1", "first"))
        runCurrent()
        assertNull(viewModel.state.value.errorMessage)
    }

    @Test
    fun `failed final state lookup preserves the displayed bookmark and accepts richer content`() = runTest {
        val response = CompletableDeferred<AppResult<ArticleDetail>>()
        coEvery { repository.article("a1", false) } coAnswers { response.await() }
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        viewModel.openArticle("a1")
        runCurrent()
        viewModel.setSaved("a1", true)
        runCurrent()
        coEvery { repository.localArticleState("a1") } returns AppResult.Error("Temporary storage error")
        response.complete(AppResult.Success(sampleDetail("a1").copy(contentText = "New body", isSaved = false)))
        runCurrent()
        assertEquals(true, viewModel.state.value.selectedArticle?.isSaved)
        assertEquals("New body", viewModel.state.value.selectedArticle?.contentText)
    }

    @Test
    fun `a newer reader state publication supersedes an older rejection lookup`() = runTest {
        val rejections = MutableSharedFlow<SavedStateRejection>()
        every { repository.savedStateRejections() } returns rejections
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        var current = LocalArticleState(false, false, lastSavedMutationId = "mutation")
        var reads = 0
        coEvery { repository.localArticleState("a1") } coAnswers {
            val captured = current
            if (reads++ == 0) { started.complete(Unit); release.await() }
            AppResult.Success(captured)
        }
        val viewModel = createViewModel()
        val notification = backgroundScope.launch { rejections.emit(SavedStateRejection("a1", false, "mutation")) }
        started.await()
        current = current.copy(isSaved = true)
        viewModel.openArticle("a1")
        runCurrent()
        assertEquals(true, viewModel.state.value.selectedArticle?.isSaved)
        release.complete(Unit)
        notification.join()
        runCurrent()
        assertEquals(true, viewModel.state.value.selectedArticle?.isSaved)
        assertTrue(reads >= 3)
    }

    @Test
    fun `setSaved updates the list and reader optimistically`() = runTest {
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        viewModel.openArticle("a1")
        runCurrent()

        viewModel.setSaved("a1", true)
        runCurrent()

        assertEquals(true, viewModel.state.value.articleStates["a1"]?.isSaved)
        assertTrue(viewModel.state.value.selectedArticle?.isSaved == true)
        coVerify { repository.setSaved("a1", true) }
    }

    @Test
    fun `refreshArticles refreshes the Room-backed pager`() = runTest {
        val viewModel = createViewModel()

        viewModel.refreshArticles()
    }

    @Test
    fun `manual refresh and reconnect reopen a failed observer without a retry loop`() = runTest {
        val events = MutableSharedFlow<ReadStateSyncEvent>()
        every { repository.readStateEvents() } returns events
        var observations = 0
        var available = false
        every { repository.observeArticleStates(setOf("a1")) } answers {
            observations++
            if (available) flowOf(AppResult.Success(mapOf("a1" to LocalArticleState(true, true))))
            else flowOf(AppResult.Error("Storage unavailable"))
        }
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        backgroundScope.launch(testDispatcher) { viewModel.observeReadStateSync() }
        runCurrent()
        assertEquals(1, observations)
        testScheduler.advanceTimeBy(1_000)
        runCurrent()
        assertEquals(1, observations)
        viewModel.refreshArticles()
        runCurrent()
        assertEquals(2, observations)
        available = true
        events.emit(com.selffeed.android.network.RealtimeConnectedEvent())
        runCurrent()
        assertEquals(3, observations)
        assertEquals(true, viewModel.state.value.articleStates["a1"]?.isRead)
        assertEquals(true, viewModel.state.value.articleStates["a1"]?.isSaved)
    }

    @Test
    fun `same account restoration retains observation and foreground restart catches missed state`() = runTest {
        coEvery { repository.readCachedArticleDetail(any()) } returns null
        val viewModel = createViewModel()
        viewModel.restoreReadingSession("account")
        primeArticleQueue(viewModel)
        viewModel.updateSearchArticleIds(setOf("search-only"))
        var foreground = backgroundScope.launch(testDispatcher) { viewModel.observeReadStateSync() }
        runCurrent()
        viewModel.restoreReadingSession("account")
        viewModel.refreshArticles()
        runCurrent()
        verify(atLeast = 1) { repository.observeArticleStates(setOf("a1", "search-only")) }
        storedFlags.value = mapOf("a1" to LocalArticleState(false, false))
        runCurrent()
        foreground.cancel()
        runCurrent()
        storedFlags.value = mapOf("a1" to LocalArticleState(true, true))
        runCurrent()
        assertEquals(false, viewModel.state.value.articleStates["a1"]?.isRead)
        foreground = backgroundScope.launch(testDispatcher) { viewModel.observeReadStateSync() }
        runCurrent()
        assertEquals(true, viewModel.state.value.articleStates["a1"]?.isRead)
        foreground.cancel()
    }

    @Test
    fun `refreshes coalesce while a lookup runs and the successor uses the latest bounded window`() = runTest {
        val release = CompletableDeferred<Unit>()
        val requests = mutableListOf<Set<String>>()
        coEvery { repository.refreshArticleStates(any()) } coAnswers {
            requests += firstArg<Set<String>>()
            if (requests.size == 1) release.await()
            AppResult.Success(Unit)
        }
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        backgroundScope.launch(testDispatcher) { viewModel.observeReadStateSync() }
        runCurrent()
        assertEquals(listOf(setOf("a1")), requests)
        viewModel.updateArticleQueueSnapshot((1..2_000).map { sampleArticle("row-$it") })
        viewModel.updateSearchArticleIds((1..90).map { "search-$it" }.toSet())
        repeat(10) { viewModel.refreshArticles(); runCurrent() }
        assertEquals(1, requests.size)
        release.complete(Unit)
        runCurrent()
        assertEquals(2, requests.size)
        assertEquals(180, requests.last().size)
        assertTrue("row-100" in requests.last())
        assertTrue("row-101" !in requests.last())
        assertTrue("search-80" in requests.last())
        assertTrue("search-81" !in requests.last())
    }

    @Test
    fun `late reader content cannot replace settled flags when its local lookup fails`() = runTest {
        storedFlags.value = mapOf("a1" to LocalArticleState(true, true))
        coEvery { repository.localArticleState("a1") } returns AppResult.Error("Storage unavailable")
        val viewModel = createViewModel()
        viewModel.setAutoMarkReadMode("disabled")
        primeArticleQueue(viewModel)
        backgroundScope.launch(testDispatcher) { viewModel.observeReadStateSync() }
        runCurrent()
        viewModel.openArticle("a1")
        runCurrent()
        assertEquals(true, viewModel.state.value.selectedArticle?.isRead)
        assertEquals(true, viewModel.state.value.selectedArticle?.isSaved)
    }

    @Test
    fun `read acceptance during a delayed reader lookup cannot restore its captured old flags`() = runTest {
        val lookup = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val choice = CompletableDeferred<Unit>()
        coEvery { repository.localArticleState("a1") } coAnswers {
            lookup.complete(Unit)
            release.await()
            AppResult.Success(LocalArticleState(false, false))
        }
        coEvery { repository.markRead("a1", true, any()) } coAnswers {
            choice.await()
            storedFlags.value = mapOf("a1" to LocalArticleState(true, false, lastReadMutationId = "choice"))
            AppResult.Success(ArticleMutationReceipt("choice"))
        }
        val viewModel = createViewModel()
        viewModel.setAutoMarkReadMode("disabled")
        primeArticleQueue(viewModel)
        backgroundScope.launch(testDispatcher) { viewModel.observeReadStateSync() }
        viewModel.markRead("a1", true)
        viewModel.openArticle("a1")
        lookup.await()
        choice.complete(Unit)
        runCurrent()
        release.complete(Unit)
        runCurrent()
        assertEquals(true, viewModel.state.value.selectedArticle?.isRead)
        assertEquals(true, viewModel.state.value.readerDetails["a1"]?.isRead)
    }

    @Test
    fun `queue failure releases each optimistic field to a newer observed value without a rollback lookup`() = runTest {
        val read = CompletableDeferred<AppResult<ArticleMutationReceipt>>()
        val saved = CompletableDeferred<AppResult<ArticleMutationReceipt>>()
        coEvery { repository.markRead("a1", true, any()) } coAnswers { read.await() }
        coEvery { repository.setSaved("a1", true) } coAnswers { saved.await() }
        storedFlags.value = mapOf("a1" to LocalArticleState(false, false))
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        backgroundScope.launch(testDispatcher) { viewModel.observeReadStateSync() }
        viewModel.markRead("a1", true)
        viewModel.setSaved("a1", true)
        storedFlags.value = mapOf("a1" to LocalArticleState(true, true))
        runCurrent()
        read.complete(AppResult.Error("Read submission failed"))
        saved.complete(AppResult.Error("Save submission failed"))
        runCurrent()
        assertEquals(true, viewModel.state.value.articleStates["a1"]?.isRead)
        assertEquals(true, viewModel.state.value.articleStates["a1"]?.isSaved)
        coVerify(exactly = 0) { repository.localArticleState(any()) }
    }

    @Test
    fun `matching unknown rejections request fresh state without relying on another visible window`() = runTest {
        val reads = MutableSharedFlow<ReadStateRejection>()
        val saves = MutableSharedFlow<SavedStateRejection>()
        every { repository.readStateRejections() } returns reads
        every { repository.savedStateRejections() } returns saves
        var unknown = LocalArticleState(null, null, lastReadMutationId = "read", lastSavedMutationId = "saved")
        coEvery { repository.localArticleState("a1") } coAnswers { AppResult.Success(unknown) }
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        backgroundScope.launch(testDispatcher) { viewModel.observeReadStateSync() }
        runCurrent()
        var lookups = 0
        coEvery { repository.refreshArticleStates(setOf("a1")) } coAnswers {
            lookups++
            storedFlags.value = mapOf("a1" to unknown.copy(isRead = false, isSaved = false))
            AppResult.Success(Unit)
        }
        reads.emit(ReadStateRejection("a1", "read"))
        runCurrent()
        assertEquals(1, lookups)
        assertEquals(false, viewModel.state.value.articleStates["a1"]?.isRead)
        saves.emit(SavedStateRejection("a1", null, "saved"))
        runCurrent()
        assertEquals(2, lookups)
        assertEquals(false, viewModel.state.value.articleStates["a1"]?.isSaved)
    }

    @Test
    fun `unversioned realtime flag is a catchup hint rather than authoritative state`() = runTest {
        val events = MutableSharedFlow<ReadStateSyncEvent>()
        every { repository.readStateEvents() } returns events
        storedFlags.value = mapOf("a1" to LocalArticleState(false, false, readRevision = 3))
        coEvery { repository.updateCachedReadState("a1", true, null) } returns false
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        backgroundScope.launch(testDispatcher) { viewModel.observeReadStateSync() }
        runCurrent()
        val release = CompletableDeferred<Unit>()
        var refreshes = 0
        coEvery { repository.refreshArticleStates(setOf("a1")) } coAnswers {
            refreshes++
            release.await()
            storedFlags.value = mapOf("a1" to LocalArticleState(true, false, readRevision = 4))
            AppResult.Success(Unit)
        }
        events.emit(ArticleReadStateChangedEvent(
            eventId = "legacy", articleId = "a1", feedId = "f-1", isRead = true,
            source = "manual", clientId = "another-client", updatedAt = "2026-09-12T00:00:00Z",
        ))
        runCurrent()
        assertEquals(1, refreshes)
        assertEquals(false, viewModel.state.value.articleStates["a1"]?.isRead)
        release.complete(Unit)
        runCurrent()
        assertEquals(true, viewModel.state.value.articleStates["a1"]?.isRead)
    }

    @Test
    fun `manual unread survives leaving the observation window and revisiting`() = runTest {
        val viewModel = createViewModel()
        primeArticleQueue(viewModel)
        viewModel.markRead("a1", false)
        viewModel.updateArticleQueueSnapshot(listOf(sampleArticle("a2")))
        viewModel.warmVisibleArticles(listOf(sampleArticle("a2")))
        runCurrent()
        viewModel.updateArticleQueueSnapshot(listOf(sampleArticle("a1")))
        viewModel.warmVisibleArticles(listOf(sampleArticle("a1")))
        viewModel.openArticle("a1")
        runCurrent()
        coVerify(exactly = 0) { repository.markRead("a1", true, "auto_open") }
        assertEquals(false, viewModel.state.value.selectedArticle?.isRead)
    }

    private fun primeArticleQueue(viewModel: ArticlesViewModel) {
        viewModel.updateArticleQueueSnapshot(listOf(sampleArticle("a1")))
    }

    private fun sampleArticle(
        id: String,
        feedId: String = "f-1",
        title: String = "T",
        feedTitle: String = "F",
    ): ArticleListItem = ArticleListItem(
        id = id,
        feedId = feedId,
        feedTitle = feedTitle,
        title = title,
        isRead = false,
    )

    private fun sampleDetail(
        id: String,
        title: String = "T",
        contentText: String? = null,
        media: List<ArticleMedia> = emptyList(),
        contentVersion: Int = 1,
    ): ArticleDetail = ArticleDetail(
        id = id,
        feedId = "f-1",
        guid = id,
        canonicalUrl = null,
        title = title,
        author = null,
        excerpt = null,
        contentHtml = null,
        contentText = contentText,
        heroImageUrl = null,
        publishedAt = null,
        fetchedAt = null,
        hash = id,
        feedTitle = "F",
        feedFaviconUrl = null,
        feedSiteUrl = null,
        media = media,
        isRead = false,
        isEnriched = contentVersion > 1,
        contentVersion = contentVersion,
    )

    private fun sampleMedia(id: String) = ArticleMedia(
        id = id,
        articleId = "a1",
        type = "image",
        provider = "unknown",
        url = "https://example.com/$id.jpg",
        position = 0,
    )
}
