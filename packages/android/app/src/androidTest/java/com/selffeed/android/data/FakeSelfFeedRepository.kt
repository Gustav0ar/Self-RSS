package com.selffeed.android.data

import com.selffeed.android.network.ReadingPosition
import com.selffeed.android.network.HistoryEntry
import com.selffeed.android.network.UndoReadResult
import com.selffeed.android.network.OlderReadRequest
import com.selffeed.android.network.OlderReadResult
import com.selffeed.android.network.PositionResult
import com.selffeed.android.data.repository.ArticleMutationReceipt
import com.selffeed.android.data.repository.LocalArticleState
import kotlinx.coroutines.flow.map

import com.selffeed.android.data.repository.AccountAccess
import com.selffeed.android.data.repository.AuthenticatedSession
import com.selffeed.android.data.repository.BulkReadReconciliation
import androidx.paging.PagingData
import com.selffeed.android.data.repository.SelfFeedRepository
import com.selffeed.android.network.ApiListResponse
import com.selffeed.android.network.AppSettingsResponse
import com.selffeed.android.network.ArticleDetail
import com.selffeed.android.network.ArticleListItem
import com.selffeed.android.network.ArticleMedia
import com.selffeed.android.network.AuthSession
import com.selffeed.android.network.CategoryWithCounts
import com.selffeed.android.network.EnrichArticleResponse
import com.selffeed.android.network.FeedWithCounts
import com.selffeed.android.network.FeedSyncHistoryResponse
import com.selffeed.android.network.FeedSyncAllStatus
import com.selffeed.android.network.MarkAllReadResponse
import com.selffeed.android.network.ReadStateSyncEvent
import com.selffeed.android.network.RealtimeConnectedEvent
import com.selffeed.android.network.RegistrationStatusResponse
import com.selffeed.android.network.StatsResponse
import com.selffeed.android.network.SyncResponse
import com.selffeed.android.network.UpdatePreferencesRequest
import com.selffeed.android.network.User
import com.selffeed.android.network.UserPreferences
import com.selffeed.android.network.normalizeApiServerHost
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flowOf
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class FakeSelfFeedRepository @Inject constructor() : SelfFeedRepository {
    override fun countRefreshRequests(): Flow<Unit> = flowOf(Unit)
    override fun libraryCounts(): Flow<com.selffeed.android.data.repository.LibraryCounts> = emptyFlow()
    private val stateVersion = MutableStateFlow(0L)
    private val readReceipts = mutableMapOf<String, String>()
    private val savedReceipts = mutableMapOf<String, String>()
    override fun observeArticleStates(articleIds: Set<String>): Flow<AppResult<Map<String, LocalArticleState>>> = stateVersion.map {
        AppResult.Success(articleIds.associateWith(::articleState))
    }
    override suspend fun refreshArticleStates(articleIds: Set<String>): AppResult<Unit> {
        articleStateRefreshRequests++
        return AppResult.Success(Unit)
    }
    override suspend fun localArticleState(articleId: String) = AppResult.Success(articleState(articleId))
    private fun articleState(id: String): LocalArticleState = LocalArticleState(
        articleReadStates[id] ?: fakeArticles.firstOrNull { it.id == id }?.isRead,
        articleSavedStates[id] ?: fakeArticles.firstOrNull { it.id == id }?.isSaved,
        lastReadMutationId = readReceipts[id], lastSavedMutationId = savedReceipts[id],
    )
    var logoutResult: kotlinx.coroutines.CompletableDeferred<AppResult<Boolean>>? = null
    var detailGate: ReviewRequestGate<String, AppResult<ArticleDetail>>? = null
    var readGate: ReviewRequestGate<Pair<String, Boolean>, AppResult<Boolean>>? = null
    var savedGate: ReviewRequestGate<Pair<String, Boolean>, AppResult<Boolean>>? = null
    var healthGate: ReviewRequestGate<Unit, AppResult<List<FeedWithCounts>>>? = null
    var syncStatusGate: ReviewRequestGate<Unit, AppResult<FeedSyncAllStatus>>? = null
    var subscriptionTitle = "Injected Feed"
    private val online = MutableStateFlow(true)
    private val readStateSyncEvents = MutableSharedFlow<ReadStateSyncEvent>(extraBufferCapacity = 1)
    private var apiBaseUrl = "10.0.2.2:3000"
    private var session = ApiSession(0, apiBaseUrl, java.util.UUID.randomUUID().toString())
    private var authenticated = true
    private var preferences = defaultPreferences
    private var preferenceFailuresRemaining = 0
    private var articleDetailDelayMs = 0L
    private val articleReadStates = mutableMapOf<String, Boolean>()
    private val articleSavedStates = mutableMapOf<String, Boolean>()
    private val articleDetailOverrides = mutableMapOf<String, ArticleDetail>()
    var restoreRequests = 0
        private set
    var categoryRequests = 0
        private set
    var feedRequests = 0
        private set
    var articleStateRefreshRequests = 0
        private set
    var articlePagingRequests = 0
        private set
    var statsRequests = 0
        private set
    var preferenceRequests = 0
        private set
    var readStateInvalidations = 0
        private set
    private val initialArticles = listOf(
        ArticleListItem(
            id = "article-1",
            feedId = "feed-1",
            feedTitle = "Injected Feed",
            title = "Injected Article",
            excerpt = "Rendered from the Hilt test repository",
            isRead = false,
        ),
        ArticleListItem(
            id = "article-2",
            feedId = "feed-1",
            feedTitle = "Injected Feed",
            title = "Injected Article 2",
            excerpt = "Second rendered article from the Hilt test repository",
            isRead = false,
        ),
        ArticleListItem(
            id = "article-3",
            feedId = "feed-1",
            feedTitle = "Injected Feed",
            title = "Injected Article 3",
            excerpt = "Third rendered article from the Hilt test repository",
            isRead = false,
        ),
    )

    private var fakeArticles = initialArticles

    fun addArticleWithoutRealtimeEvent(article: ArticleListItem) {
        fakeArticles = listOf(article) + fakeArticles
    }

    override fun isCurrentSession(session: ApiSession): Boolean = session == this.session

    override fun accountAccess(ownerId: String): AccountAccess = object : AccountAccess {
        override val ownerId = ownerId
        override fun isCurrent() = ownerId == session.ownerId
        override suspend fun <T> withAccount(block: suspend () -> T): T = kotlinx.coroutines.coroutineScope {
            if (!isCurrent()) throw kotlinx.coroutines.CancellationException("Account changed")
            block().also {
                if (!isCurrent()) throw kotlinx.coroutines.CancellationException("Account changed")
            }
        }
    }

    override suspend fun registrationStatus(): AppResult<RegistrationStatusResponse> =
        AppResult.Success(RegistrationStatusResponse(registrationEnabled = true))

    override fun getApiBaseUrl(): String = apiBaseUrl
    override suspend fun setApiBaseUrl(rawBaseUrl: String): AppResult<String> {
        val normalized = normalizeApiServerHost(rawBaseUrl)
        if (normalized != apiBaseUrl) {
            apiBaseUrl = normalized
            replaceSession()
        }
        return AppResult.Success(apiBaseUrl)
    }

    fun reset(
        authenticated: Boolean = true,
        hideRead: Boolean = false,
        preferenceFailures: Int = 0,
    ) {
        this.authenticated = authenticated
        fakeArticles = initialArticles
        restoreRequests = 0
        online.value = true
        logoutResult = null
        detailGate = null
        readGate = null
        savedGate = null
        healthGate = null
        syncStatusGate = null
        subscriptionTitle = "Injected Feed"
        apiBaseUrl = "10.0.2.2:3000"
        replaceSession()
        preferences = defaultPreferences.copy(hideRead = hideRead)
        preferenceFailuresRemaining = preferenceFailures
        articleDetailDelayMs = 0L
        articleReadStates.clear()
        articleSavedStates.clear()
        readReceipts.clear()
        savedReceipts.clear()
        stateVersion.value++
        articleDetailOverrides.clear()
        categoryRequests = 0
        feedRequests = 0
        articlePagingRequests = 0
        articleStateRefreshRequests = 0
        statsRequests = 0
        preferenceRequests = 0
        readStateInvalidations = 0
    }

    fun delayArticleDetailsBy(delayMs: Long) {
        articleDetailDelayMs = delayMs
    }

    fun setOnline(value: Boolean) { online.value = value }

    suspend fun emitReadState(event: ReadStateSyncEvent) { readStateSyncEvents.emit(event) }

    fun overrideArticleDetail(
        articleId: String,
        contentHtml: String?,
        contentText: String?,
        media: List<ArticleMedia>,
    ) {
        val base = fakeArticleDetail(articleId)
        articleDetailOverrides[articleId] = base.copy(
            contentHtml = contentHtml,
            contentText = contentText,
            media = media,
            fetchedAt = "2026-06-21T00:00:00.000Z",
            contentStatus = "full_ready",
            isEnriched = true,
        )
    }

    private fun replaceSession() {
        session = ApiSession(session.generation + 1, apiBaseUrl, java.util.UUID.randomUUID().toString())
    }

    override suspend fun login(email: String, password: String): AppResult<AuthenticatedSession.Verified> {
        replaceSession()
        authenticated = true
        return AppResult.Success(AuthenticatedSession.Verified(session, fakeUser))
    }

    override suspend fun register(email: String, password: String): AppResult<AuthenticatedSession.Verified> =
        login(email, password)

    override suspend fun changePassword(
        currentPassword: String,
        newPassword: String
    ): AppResult<User> =
        AppResult.Success(fakeUser)

    override suspend fun restoreSession(): AppResult<AuthenticatedSession> {
        restoreRequests++
        return if (authenticated) AppResult.Success(AuthenticatedSession.Verified(session, fakeUser))
        else AppResult.Error("No saved session")
    }

    override suspend fun logout(): AppResult<Boolean> {
        val result = logoutResult?.await()
        if (result is AppResult.Error) return result
        replaceSession()
        authenticated = false
        return AppResult.Success(true)
    }

    override suspend fun me(): AppResult<User> = AppResult.Success(fakeUser)
    override fun isLoggedIn(): Boolean = authenticated
    override fun authEvents(): Flow<String> = emptyFlow()

    override fun categoryUpdates(): Flow<AppResult<List<CategoryWithCounts>>> = flow {
        when (val result = categories()) {
            is AppResult.Success -> emit(AppResult.Success(result.data))
            is AppResult.Error -> emit(result)
        }
    }

    override fun feedUpdates(): Flow<AppResult<List<FeedWithCounts>>> = flow {
        when (val stored = feeds(null)) {
            is AppResult.Success -> emit(AppResult.Success(stored.data))
            is AppResult.Error -> emit(stored)
        }
        val refreshed = refreshFeeds(null)
        if (refreshed is AppResult.Success) emit(AppResult.Success(refreshed.data))
    }

    override suspend fun categories(): AppResult<List<CategoryWithCounts>> {
        categoryRequests++
        return AppResult.Success(
            listOf(
                CategoryWithCounts(
                    id = "category-1",
                    name = "Injected Category",
                    slug = "injected-category",
                    sortOrder = 0,
                    feedCount = 1,
                    unreadCount = unreadCount(),
                ),
            )
        )
    }

    override suspend fun createCategory(
        name: String,
        parentCategoryId: String?
    ): AppResult<CategoryWithCounts> =
        AppResult.Error("Not supported in fake")

    override suspend fun updateCategory(
        id: String,
        name: String?,
        parentCategoryId: String?,
    ): AppResult<CategoryWithCounts> = AppResult.Error("Not supported in fake")

    override suspend fun reorderCategories(updates: List<com.selffeed.android.network.CategoryOrderUpdate>): AppResult<Unit> =
        AppResult.Error("Not supported in fake")

    override suspend fun deleteCategory(id: String): AppResult<Boolean> =
        AppResult.Error("Not supported in fake")

    override suspend fun feeds(categoryId: String?): AppResult<List<FeedWithCounts>> {
        feedRequests++
        return AppResult.Success(
            listOf(
                FeedWithCounts(
                    id = "feed-1",
                    categoryId = "category-1",
                    title = subscriptionTitle,
                    feedUrl = "https://example.com/feed.xml",
                    pollingIntervalMinutes = 60,
                    syncStatus = "idle",
                    unreadCount = unreadCount(),
                ),
            )
        )
    }

    override suspend fun refreshFeeds(categoryId: String?): AppResult<List<FeedWithCounts>> =
        healthGate?.await(Unit) ?: if (online.value) feeds(categoryId) else AppResult.Error("Offline")

    override suspend fun createFeed(
        feedUrl: String,
        categoryId: String,
        title: String?
    ): AppResult<FeedWithCounts> =
        AppResult.Error("Not supported in fake")

    override suspend fun updateFeed(
        id: String,
        feedUrl: String?,
        categoryId: String?,
        title: String?,
        pollingIntervalMinutes: Int?,
    ): AppResult<FeedWithCounts> = AppResult.Error("Not supported in fake")

    override suspend fun deleteFeed(id: String): AppResult<Boolean> =
        AppResult.Error("Not supported in fake")

    override suspend fun syncFeed(id: String): AppResult<SyncResponse> =
        AppResult.Success(SyncResponse(syncedFeeds = 1))

    override suspend fun syncAllFeeds(
        feedId: String?,
        categoryId: String?
    ): AppResult<SyncResponse> =
        AppResult.Success(SyncResponse(syncedFeeds = 1))

    override suspend fun syncAllFeedsStatus(requestId: String?): AppResult<FeedSyncAllStatus> =
        syncStatusGate?.await(Unit) ?: AppResult.Success(
            FeedSyncAllStatus(
                queued = false,
                running = false,
                active = false,
                stale = false,
            ),
        )

    override suspend fun feedSyncHistory(feedId: String): AppResult<FeedSyncHistoryResponse> =
        AppResult.Success(FeedSyncHistoryResponse(runs = emptyList()))

    override suspend fun selectDiscoveryCandidate(candidateId: String): AppResult<FeedWithCounts> =
        AppResult.Error("Not supported in fake")

    override suspend fun cancelFeedReplacement(feedId: String): AppResult<FeedWithCounts> =
        AppResult.Error("Not supported in fake")

    override suspend fun importOpml(fileName: String, fileBytes: ByteArray) =
        AppResult.Error("Not supported in fake")

    override suspend fun exportOpml(): AppResult<String> = AppResult.Success("")

    override fun articlePagingData(
        query: ArticlePageQuery,
    ): Flow<PagingData<ArticleListItem>> {
        articlePagingRequests++
        return stateVersion.map {
            PagingData.from(currentArticles(query.unreadOnly, query.savedOnly))
        }
    }

    override suspend fun article(
        articleId: String,
        forceRefresh: Boolean
    ): AppResult<ArticleDetail> {
        detailGate?.let { return it.await(articleId) }
        if (articleDetailDelayMs > 0L) {
            delay(articleDetailDelayMs)
        }
        return AppResult.Success(fakeArticleDetail(articleId))
    }

    override fun cachedArticleDetail(articleId: String): ArticleDetail? = null
    override suspend fun readCachedArticleDetail(articleId: String): ArticleDetail? = cachedArticleDetail(articleId)

    override suspend fun prefetchArticle(articleId: String): AppResult<ArticleDetail> =
        AppResult.Success(fakeArticleDetail(articleId))

    override suspend fun refreshArticleDetail(articleId: String): AppResult<ArticleDetail> =
        AppResult.Success(fakeArticleDetail(articleId))

    override fun prefetchHeroImages(imageUrls: Iterable<String?>) = Unit
    override suspend fun enrichArticle(
        articleId: String,
        invalidateCaches: Boolean
    ): AppResult<EnrichArticleResponse> =
        AppResult.Success(EnrichArticleResponse(success = true))

    override suspend fun markRead(articleId: String, read: Boolean, source: String): AppResult<ArticleMutationReceipt> {
        val result = readGate?.await(articleId to read) ?: AppResult.Success(read)
        return when (result) {
            is AppResult.Error -> result
            is AppResult.Success -> {
                val receipt = ArticleMutationReceipt(java.util.UUID.randomUUID().toString())
                articleReadStates[articleId] = result.data
                readReceipts[articleId] = receipt.mutationId
                stateVersion.value++
                AppResult.Success(receipt)
            }
        }
    }

    override suspend fun setSaved(articleId: String, saved: Boolean, listItem: ArticleListItem?): AppResult<ArticleMutationReceipt> {
        val result = savedGate?.await(articleId to saved) ?: AppResult.Success(saved)
        return when (result) {
            is AppResult.Error -> result
            is AppResult.Success -> {
                val receipt = ArticleMutationReceipt(java.util.UUID.randomUUID().toString())
                articleSavedStates[articleId] = result.data
                savedReceipts[articleId] = receipt.mutationId
                stateVersion.value++
                AppResult.Success(receipt)
            }
        }
    }

    override suspend fun position(id: String, position: ReadingPosition?) = AppResult.Success(PositionResult(position))
    override suspend fun readingHistory() = AppResult.Success(emptyList<HistoryEntry>())
    override suspend fun undoRead(id: String) = AppResult.Success(UndoReadResult(0))
    override suspend fun olderRead(request: OlderReadRequest) = AppResult.Success(OlderReadResult(0, 1, "review"))
    override fun savedCoverage() = kotlinx.coroutines.flow.flowOf(com.selffeed.android.data.repository.SavedCoverage(emptySet(), 0))
    override fun retrySavedDownloads() = Unit

    override suspend fun markAllRead(
        feedId: String?,
        categoryId: String?
    ): AppResult<MarkAllReadResponse> {
        val unreadBefore = unreadCount()
        fakeArticles.forEach { articleReadStates[it.id] = true }
        stateVersion.value++
        return AppResult.Success(
            MarkAllReadResponse(
                markedCount = unreadBefore,
                feedIds = listOf("feed-1")
            )
        )
    }

    override fun clientId(): String = "android-test-client"
    override fun readStateEvents(): Flow<ReadStateSyncEvent> = readStateSyncEvents
    override suspend fun invalidateReadStateCaches(articleId: String?) {
        readStateInvalidations++
    }

    override suspend fun invalidateArticleContentCaches(articleId: String?) = Unit
    override suspend fun updateCachedReadState(articleId: String, read: Boolean, revision: Int?): Boolean {
        articleReadStates[articleId] = read
        stateVersion.value++
        return read
    }

    override suspend fun updateCachedSavedState(articleId: String, saved: Boolean, revision: Int?) {
        articleSavedStates[articleId] = saved
        stateVersion.value++
    }

    override suspend fun markCachedArticlesReadByFeeds(feedIds: Set<String>): BulkReadReconciliation {
        fakeArticles
            .filter { feedIds.isEmpty() || it.feedId in feedIds }
            .forEach { articleReadStates[it.id] = true }
        stateVersion.value++
        return BulkReadReconciliation()
    }

    override suspend fun search(query: String, categoryId: String?, cursor: String?) =
        AppResult.Success(ApiListResponse(data = currentArticles(), cursor = null, hasMore = false))

    override fun observePreferences() = kotlinx.coroutines.flow.emptyFlow<UserPreferences?>()

    override suspend fun preferences(): AppResult<UserPreferences> {
        preferenceRequests++
        if (preferenceFailuresRemaining > 0) {
            preferenceFailuresRemaining--
            return AppResult.Error("Settings request failed")
        }
        return AppResult.Success(preferences)
    }

    override suspend fun updatePreferences(request: UpdatePreferencesRequest): AppResult<UserPreferences> {
        preferences = preferences.copy(
            reading = request.reading ?: preferences.reading,
            theme = request.theme ?: preferences.theme,
            fontFamily = request.fontFamily ?: preferences.fontFamily,
            textSize = request.textSize ?: preferences.textSize,
            density = request.density ?: preferences.density,
            defaultSort = request.defaultSort ?: preferences.defaultSort,
            hideRead = request.hideRead ?: preferences.hideRead,
            keyboardShortcutsEnabled = request.keyboardShortcutsEnabled
                ?: preferences.keyboardShortcutsEnabled,
            autoMarkReadMode = request.autoMarkReadMode ?: preferences.autoMarkReadMode,
        )
        return AppResult.Success(preferences)
    }

    override suspend fun stats(): AppResult<StatsResponse> {
        statsRequests++
        return AppResult.Success(
            StatsResponse(
                totalUnread = unreadCount(),
                totalRead = fakeArticles.size - unreadCount(),
                totalFeeds = 1,
                totalCategories = 1,
            ),
        )
    }

    fun hasReadStateSubscriber(): Boolean = readStateSyncEvents.subscriptionCount.value > 0
    fun readStateSubscriberCount(): Int = readStateSyncEvents.subscriptionCount.value

    fun emitRealtimeConnected(): Boolean = readStateSyncEvents.tryEmit(RealtimeConnectedEvent())

    override suspend fun authSessions(): AppResult<List<AuthSession>> =
        AppResult.Success(listOf(fakeSession))

    override suspend fun revokeAuthSession(id: String): AppResult<Boolean> = AppResult.Success(true)

    override suspend fun adminSettings(): AppResult<AppSettingsResponse> =
        AppResult.Success(AppSettingsResponse(registrationLocked = false))

    override suspend fun updateAdminSettings(registrationLocked: Boolean): AppResult<AppSettingsResponse> =
        AppResult.Success(AppSettingsResponse(registrationLocked = registrationLocked))

    override suspend fun adminUsers(): AppResult<List<User>> = AppResult.Success(listOf(fakeUser))

    override suspend fun adminCreateUser(
        email: String,
        password: String,
        role: String
    ): AppResult<User> =
        AppResult.Success(
            User(
                id = "created-user",
                email = email,
                role = role,
                isActive = true,
            ),
        )

    override suspend fun adminUpdateUser(
        id: String,
        role: String?,
        isActive: Boolean?
    ): AppResult<User> =
        AppResult.Success(
            fakeUser.copy(
                id = id,
                role = role ?: fakeUser.role,
                isActive = isActive ?: fakeUser.isActive,
            ),
        )

    override suspend fun adminResetPassword(id: String, password: String): AppResult<User> =
        AppResult.Success(fakeUser.copy(id = id))

    override fun getDebugResilienceSnapshot(): Map<String, Long> = emptyMap()
    override fun resetDebugResilienceMetrics() = Unit
    override fun isOnline(): Boolean = online.value
    override fun observeOnline(): Flow<Boolean> = online
    override fun trimMemoryCaches() = Unit

    private fun currentArticles(
        unreadOnly: Boolean? = null,
        savedOnly: Boolean? = null,
    ): List<ArticleListItem> =
        fakeArticles
            .map { article ->
                article.copy(
                    isRead = articleReadStates[article.id] ?: article.isRead,
                    isSaved = articleSavedStates[article.id] ?: article.isSaved,
                )
            }
            .filter { article -> unreadOnly != true || !article.isRead }
            .filter { article -> savedOnly != true || article.isSaved }

    private fun unreadCount(): Int = fakeArticles.count { articleReadStates[it.id] != true }

    private fun fakeArticleDetail(articleId: String): ArticleDetail {
        articleDetailOverrides[articleId]?.let { detail ->
            return detail.copy(
                isRead = articleReadStates[articleId] ?: detail.isRead,
                isSaved = articleSavedStates[articleId] ?: detail.isSaved,
            )
        }

        val article = fakeArticles.firstOrNull { it.id == articleId }
        return ArticleDetail(
            id = articleId,
            feedId = article?.feedId ?: "feed-1",
            guid = articleId,
            canonicalUrl = "https://example.com/articles/$articleId",
            title = article?.title ?: "Injected Article",
            excerpt = article?.excerpt,
            contentText = article?.excerpt ?: "Body",
            heroImageUrl = article?.heroImageUrl,
            publishedAt = article?.publishedAt,
            hash = "hash-$articleId",
            feedTitle = article?.feedTitle ?: "Injected Feed",
            feedFaviconUrl = article?.feedFaviconUrl,
            media = emptyList(),
            isRead = articleReadStates[articleId] ?: article?.isRead ?: false,
            isSaved = articleSavedStates[articleId] ?: article?.isSaved ?: false,
            isEnriched = false,
        )
    }

    private companion object {
        val fakeUser =
            User(id = "user-1", email = "reader@example.com", role = "user", isActive = true)
        val fakeSession = AuthSession(
            id = "session-1",
            deviceName = "Android test device",
            ipAddress = "127.0.0.1",
            createdAt = "2026-06-21T00:00:00.000Z",
            lastSeenAt = "2026-06-21T00:00:00.000Z",
            current = true,
        )
        val defaultPreferences = UserPreferences(
            theme = "system",
            fontFamily = "system",
            textSize = 16,
            density = "comfortable",
            defaultSort = "newest",
            hideRead = false,
            keyboardShortcutsEnabled = true,
            autoMarkReadMode = "on_open",
        )
    }
}
