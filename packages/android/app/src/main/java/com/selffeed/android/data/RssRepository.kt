package com.selffeed.android.data

import com.selffeed.android.network.HistoryEntry
import com.selffeed.android.network.UndoReadResult
import com.selffeed.android.network.ReadingSettings
import com.selffeed.android.network.ReadingPosition
import com.selffeed.android.network.PositionResult
import com.selffeed.android.network.OlderReadRequest
import com.selffeed.android.data.repository.ArticleMutationReceipt
import com.selffeed.android.data.repository.LocalArticleState
import com.selffeed.android.data.repository.LibraryCounts
import com.selffeed.android.data.repository.AuthenticatedSession
import com.selffeed.android.data.repository.AccountAccess
import com.selffeed.android.di.ApplicationCoroutineScope
import com.selffeed.android.data.repository.BulkReadReconciliation
import android.content.Context
import androidx.paging.ExperimentalPagingApi
import androidx.paging.Pager
import androidx.paging.PagingConfig
import androidx.paging.PagingData
import androidx.paging.map
import com.selffeed.android.data.local.LocalOwnerEntity
import com.selffeed.android.data.local.LocalStore
import com.selffeed.android.data.local.OfflineMediaCache
import com.selffeed.android.data.local.OfflineReadStore
import com.selffeed.android.data.local.extractArticleMediaUrls
import com.selffeed.android.data.remote.ArticleRemoteDataSource
import com.selffeed.android.data.remote.AuthRemoteDataSource
import com.selffeed.android.data.remote.FeedRemoteDataSource
import com.selffeed.android.data.remote.SearchRemoteDataSource
import com.selffeed.android.data.remote.SettingsRemoteDataSource
import com.selffeed.android.data.repository.ReadStateStreamClient
import com.selffeed.android.data.repository.RepositoryRuntime
import com.selffeed.android.data.repository.SavedStateRejection
import com.selffeed.android.data.repository.ReadStateRejection
import com.selffeed.android.data.repository.SelfFeedRepository
import com.selffeed.android.network.ApiListResponse
import com.selffeed.android.network.ArticleDetail
import com.selffeed.android.network.ArticleListItem
import com.selffeed.android.network.EnrichArticleResponse
import com.selffeed.android.network.CategoryOrderUpdate
import com.selffeed.android.network.CategoryWithCounts
import com.selffeed.android.network.FeedWithCounts
import com.selffeed.android.network.NetworkMonitor
import com.selffeed.android.network.ReadStateSyncEvent
import com.selffeed.android.network.RecordProductAnalyticsEventsRequest
import com.selffeed.android.network.SessionRefreshCoordinator
import com.selffeed.android.network.SessionRefreshResult
import com.selffeed.android.network.UpdatePreferencesRequest
import kotlinx.serialization.json.Json
import coil3.ImageLoader
import coil3.request.CachePolicy
import coil3.request.ImageRequest
import coil3.size.Scale
import com.selffeed.android.R
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import java.util.concurrent.atomic.AtomicBoolean
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.RequestBody.Companion.toRequestBody
import retrofit2.HttpException
import java.io.IOException
import java.util.concurrent.atomic.AtomicLong
import javax.inject.Inject
import javax.inject.Singleton

sealed interface AppResult<out T> {
    data class Success<T>(val data: T) : AppResult<T>
    data class Error(val message: String, val cause: Throwable? = null) : AppResult<Nothing>
}

@Singleton
class RssRepository @Inject constructor(
    private val authRemote: AuthRemoteDataSource,
    private val feedRemote: FeedRemoteDataSource,
    private val articleRemote: ArticleRemoteDataSource,
    private val searchRemote: SearchRemoteDataSource,
    private val settingsRemote: SettingsRemoteDataSource,
    private val sessionStore: SessionStore,
    private val sessionRefreshCoordinator: SessionRefreshCoordinator,
    okHttpClient: OkHttpClient,
    json: Json,
    private val localStore: LocalStore,
    private val offlineReadStore: OfflineReadStore,
    private val imageRequestContext: Context,
    private val imageLoader: ImageLoader,
    private val networkMonitor: NetworkMonitor,
    @param:ApplicationCoroutineScope private val refreshScope: CoroutineScope,
    private val offlineMediaCache: OfflineMediaCache,
) : SelfFeedRepository {
    internal constructor(
        authRemote: AuthRemoteDataSource,
        feedRemote: FeedRemoteDataSource,
        articleRemote: ArticleRemoteDataSource,
        searchRemote: SearchRemoteDataSource,
        settingsRemote: SettingsRemoteDataSource,
        sessionStore: SessionStore,
        sessionRefreshCoordinator: SessionRefreshCoordinator,
        okHttpClient: OkHttpClient,
        json: Json,
        localStore: LocalStore,
        offlineReadStore: OfflineReadStore,
        imageRequestContext: Context,
        imageLoader: ImageLoader,
        networkMonitor: NetworkMonitor,
        refreshScope: CoroutineScope,
    ) : this(
        authRemote = authRemote,
        feedRemote = feedRemote,
        articleRemote = articleRemote,
        searchRemote = searchRemote,
        settingsRemote = settingsRemote,
        sessionStore = sessionStore,
        sessionRefreshCoordinator = sessionRefreshCoordinator,
        okHttpClient = okHttpClient,
        json = json,
        localStore = localStore,
        offlineReadStore = offlineReadStore,
        imageRequestContext = imageRequestContext,
        imageLoader = imageLoader,
        networkMonitor = networkMonitor,
        refreshScope = refreshScope,
        offlineMediaCache = OfflineMediaCache(imageRequestContext),
    )
    private class ArticleLoad(val result: Deferred<ArticleDetail>, var readers: Int = 0)
    private val articleLoadsLock = Any()
    private val articleLoads = mutableMapOf<Pair<ApiSession, String>, ArticleLoad>()
    // Only cached articles need an invalidation hint; successful reads retire it.
    private val staleArticleDetails = mutableSetOf<String>()
    private val preferencesMutex = Mutex()
    private val feedReadMutex = Mutex()
    private val categoryReadMutex = Mutex()
    private val statsReadMutex = Mutex()
    private val runtime = RepositoryRuntime(
        json = json,
        maxMemoryCacheEntries = MAX_MEMORY_CACHE_ENTRIES,
        logTag = "RssRepository",
        apiBaseUrl = sessionStore::getApiBaseUrl,
        cacheEpoch = { localStore.articleStateRetentionEpoch },
        isOnline = { networkMonitor.online.value },
    )
    private val readStateStreamClient = ReadStateStreamClient(
        okHttpClient = okHttpClient,
        json = json,
        runtime = runtime,
    )

    private val savedStateRejectionEvents = MutableSharedFlow<SessionEvent<SavedStateRejection>>(extraBufferCapacity = 32)
    private val readStateRejectionEvents = MutableSharedFlow<SessionEvent<ReadStateRejection>>(extraBufferCapacity = 32)
    private val authLostEvents = MutableSharedFlow<SessionEvent<String>>(extraBufferCapacity = 1)
    private val analyticsSessionLock = Any()
    private val categoryCacheMutex = Mutex()
    private val libraryMetadataRevision = AtomicLong()
    private val libraryCacheKeyVersions = ConcurrentHashMap<String, Long>()
    private val completedArticleIds = mutableSetOf<String>()
    private var appOpenRecordedOn: String? = null
    private val account = AccountSessionBoundary(sessionStore, localStore, ::clearSessionMemory)
    private val articleStateFlushMutex = Mutex()
    private val articleStateProjectionMutex = Mutex()
    @Volatile private var offlineSettings: ReadingSettings? = null
    private val budgetMutex = Mutex()
    private val pendingBodyBytes = java.util.concurrent.atomic.AtomicLong(0)
    @Volatile private var offlineBulk: Pair<String, Map<String, String>>? = null
    @Volatile private var historyCache = emptyList<HistoryEntry>()
    private val offlineContentSyncMutex = Mutex()
    private val lastOfflineSyncCompletedAtMs = AtomicLong(0L)
    // An in-memory continuation is only a hint. Room owns the downloaded content.

    init {
        refreshScope.launch {
            networkMonitor.wifiChanges.collect { connected ->
                if (connected && offlineSettings?.downloadPolicy == "wifi") resumeDownloads()
            }
        }
        refreshScope.launch {
            networkMonitor.online.collect { online ->
                if (online) {
                    try {
                        flushProductAnalyticsEvents()
                        if (isLoggedIn()) scheduleOfflineContentSync()
                    } catch (_: SessionChangedException) {
                        // A departing account cancels its flush, not this process-wide observer.
                    }
                }
            }
        }
    }

    override fun accountAccess(ownerId: String): AccountAccess = object : AccountAccess {
        override val ownerId = ownerId

        override fun isCurrent(): Boolean = sessionStore.loadedSession()?.ownerId == ownerId

        override suspend fun <T> withAccount(block: suspend () -> T): T {
            val expected = sessionStore.loadedSession()?.takeIf { it.ownerId == ownerId }
                ?: throw SessionChangedException()
            return account.withSession(expected) { block() }
        }
    }

    override fun isCurrentSession(session: ApiSession): Boolean = sessionStore.isCurrentSession(session)

    override fun getApiBaseUrl(): String = sessionStore.getApiBaseUrl()

    override suspend fun setApiBaseUrl(rawBaseUrl: String) = runtime.safeCall {
        account.replace { sessionStore.setApiBaseUrl(rawBaseUrl) }.also {
            refreshScope.launch { runCatching { offlineMediaCache.clearAll() } }
        }
    }

    override suspend fun registrationStatus() = safePublicCall { session ->
        authRemote.registrationStatus(session)
    }

    override suspend fun login(email: String, password: String) = authenticate { session ->
        authRemote.login(email, password, session)
    }

    override suspend fun register(email: String, password: String) = authenticate { session ->
        authRemote.register(email, password, session)
    }

    private suspend fun authenticate(
        request: suspend (ApiSession) -> com.selffeed.android.network.AuthResponse,
    ): AppResult<AuthenticatedSession.Verified> = runtime.safeCall {
        val session = account.replace { sessionStore.beginAuthentication() }
        account.withSession(session) {
            val response = request(session)
            account.commit(session) {
                check(sessionStore.setAccessTokenIfCurrent(session, response.tokens.accessToken)) { "Session changed" }
                bindVerifiedUser(session, response.user.id)
                sessionStore.recordAuthenticated()
            }
            recordAppOpen(session)
            flushProductAnalyticsEvents(session)
            AuthenticatedSession.Verified(session, response.user)
        }
    }

    // Called only inside the local commit boundary after a verified server response.
    private suspend fun bindVerifiedUser(session: ApiSession, userId: String) {
        localStore.switchOwner(LocalOwnerEntity(ownerId = session.ownerId, apiBaseUrl = session.apiBaseUrl, userId = userId))
    }

    override suspend fun restoreSession(): AppResult<AuthenticatedSession> = safeCall { session ->
        val (hasRefreshCookie, hasAccessToken) = account.commit(session) {
            !sessionStore.getRefreshCookie().isNullOrBlank() to !sessionStore.getAccessToken().isNullOrBlank()
        }
        check(hasRefreshCookie || hasAccessToken) { "No saved session" }
        val user = try {
            val refreshedUser = if (!hasAccessToken && hasRefreshCookie) {
                when (val refreshed = sessionRefreshCoordinator.refresh(session)) {
                    is SessionRefreshResult.Success -> refreshed.user
                    SessionRefreshResult.Rejected -> throw AuthenticationLostException()
                    is SessionRefreshResult.Unavailable -> throw IllegalStateException(
                        "Unable to refresh session. Please check your connection.",
                    )
                }
            } else null
            // Reuse the verified user from POST /auth/refresh when present, eliminating
            // a redundant serial GET /auth/me round-trip on cold startup.
            refreshedUser ?: withRetry(session) { authRemote.me(session) }
        } catch (error: Exception) {
            return@safeCall restoreOfflineSession(session, error)
        }
        val renewalFailure = account.commit(session) {
            // Identity violations must propagate, never become offline admission.
            bindVerifiedUser(session, user.id)
            try {
                sessionStore.recordAuthenticated()
                null
            } catch (error: java.io.IOException) {
                error
            }
        }
        if (renewalFailure != null) return@safeCall restoreOfflineSession(session, renewalFailure)
        recordAppOpen(session)
        flushProductAnalyticsEvents(session)
        AuthenticatedSession.Verified(session, user)
    }

    private suspend fun restoreOfflineSession(session: ApiSession, error: Exception): AuthenticatedSession.Offline {
        if (error is CancellationException || isAuthenticationLost(error)) throw error
        val allowed = account.commit(session) {
            isLoggedIn() && sessionStore.hasValidOfflineAccessLease()
        }
        if (!allowed) throw error
        recordOfflineRestore(session)
        return AuthenticatedSession.Offline(session)
    }

    override suspend fun logout(): AppResult<Boolean> = runtime.safeCall {
        val credentials = account.replace {
            Triple(sessionStore.currentSession(), sessionStore.getAccessToken(), sessionStore.getRefreshCookie())
                .also { sessionStore.clear() }
        }
        // Revocation carries the departed owner's explicit credentials and server.
        // It cannot delay local logout or acquire the next account's credentials.
        refreshScope.launch {
            runCatching { offlineMediaCache.clearAll() }
            runCatching { authRemote.logout(credentials.second, credentials.third, credentials.first) }
                .onFailure { runtime.debugLog("Remote logout could not be confirmed; local session was cleared") }
        }
        true
    }

    suspend fun prepareSession() {
        loadDownloads(account.prepare())
    }

    /** Keeps one account owner across worker admission, delivery and polling. */
    internal suspend fun <T> withAuthenticatedAccount(block: suspend () -> T): T? = account.withSession {
        if (isLoggedIn()) block() else null
    }

    override suspend fun me() = safeReadCall { session ->
        runtime.cachedGet(key = "me", ttlMs = USER_TTL_MS) { withRetry(session) { authRemote.me(session = session) } }
    }

    override suspend fun changePassword(currentPassword: String, newPassword: String) = safeCall { session ->
        val response = authRemote.changePassword(currentPassword, newPassword, session = session)
        account.commit(session) {
            check(sessionStore.setAccessTokenIfCurrent(session, response.tokens.accessToken)) { "Session changed" }
            runtime.invalidateByPrefix("auth:sessions")
        }
        response.user
    }

    override fun categoryUpdates(): Flow<AppResult<List<CategoryWithCounts>>> = cachedReadUpdates(
        readCached = { session -> account.commit(session) { offlineReadStore.readCategories().takeIf { it.isNotEmpty() } } },
        fetch = ::fetchCategories,
    )

    override fun feedUpdates(): Flow<AppResult<List<FeedWithCounts>>> = cachedReadUpdates(
        readCached = { session -> account.commit(session) { offlineReadStore.readFeeds().takeIf { it.isNotEmpty() } } },
        fetch = { session -> fetchFeeds(null, session) },
    )

    override fun libraryCounts(): Flow<LibraryCounts> = flow {
        account.withSession { session ->
            localStore.observeLibraryCounts().collect { counts ->
                account.requireCurrent(session)
                emit(counts)
            }
        }
    }.catch { error ->
        if (error is CancellationException) throw error
        runtime.debugLog("Stored count observation unavailable")
    }

    override fun countRefreshRequests(): Flow<Unit> = flow {
        account.withSession { session ->
            localStore.observeCountRefreshRequests().collect {
                account.requireCurrent(session)
                emit(Unit)
            }
        }
    }.catch { error ->
        if (error is CancellationException) throw error
        runtime.debugLog("Stored count freshness unavailable")
        emit(Unit)
    }

    /** Stored content is usable while the collector awaits or cancels freshness work. */
    private fun <T : Any> cachedReadUpdates(
        readCached: suspend (ApiSession) -> T?,
        fetch: suspend (ApiSession) -> T,
    ): Flow<AppResult<T>> = flow {
        account.withSession { session ->
            val stored = (safeReadCall(session, readCached) as? AppResult.Success)?.data
            if (stored != null) emit(AppResult.Success(stored))
            val fresh = safeReadCall(session, fetch)
            when (fresh) {
                is AppResult.Success -> {
                    emit(AppResult.Success(fresh.data))
                }
                is AppResult.Error -> if (stored == null) emit(fresh)
            }
        }
    }

    override suspend fun categories() = safeReadCall { session ->
        if (offlineReadStore === localStore) {
            val version = localStore.categoriesSnapshotVersion()
            runtime.getCached<List<CategoryWithCounts>>("categories")?.let { cached ->
                if (libraryCacheKeyVersions["categories"] == version &&
                    localStore.categoriesSnapshotVersion() == version &&
                    sessionStore.isCurrentSession(session)
                ) {
                    runtime.recordCacheHit()
                    return@safeReadCall cached
                }
            }
        }
        categoryCacheMutex.withLock {
            runtime.getCached<List<CategoryWithCounts>>("categories")?.let { cached ->
                runtime.recordCacheHit()
                val version = localStore.categoriesSnapshotVersion()
                if (offlineReadStore === localStore &&
                    libraryCacheKeyVersions["categories"] == version &&
                    sessionStore.isCurrentSession(session)
                ) {
                    return@safeReadCall cached
                }
                return@safeReadCall account.commit(session) {
                    val currentVersion = localStore.categoriesSnapshotVersion()
                    offlineReadStore.readCategories().also { fresh ->
                        if (offlineReadStore === localStore) {
                            runtime.putCached("categories", CATEGORIES_TTL_MS, fresh)
                            libraryCacheKeyVersions["categories"] = currentVersion
                        }
                    }
                }
            }

            val (cachedCategories, snapshotVersion) = account.commit(session) {
                val version = localStore.categoriesSnapshotVersion()
                offlineReadStore.readCategories() to version
            }
            if (cachedCategories.isNotEmpty()) {
                account.commit(session) {
                    runtime.putCached("categories", CATEGORIES_TTL_MS, cachedCategories)
                    if (offlineReadStore === localStore) {
                        libraryCacheKeyVersions["categories"] = snapshotVersion
                    }
                }
                refreshCategoriesInBackground(session)
                return@safeReadCall cachedCategories
            }
        }

        try {
            fetchCategories(session)
        } catch (e: Exception) {
            requireSessionForCachedRead(session, e)
            account.commit(session) { offlineReadStore.readCategories() }.takeIf { it.isNotEmpty() } ?: throw e
        }
    }

    private suspend fun fetchCategories(session: ApiSession): List<CategoryWithCounts> = categoryReadMutex.withLock {
        fetchCategorySnapshot(session)
    }

    private suspend fun fetchCategorySnapshot(session: ApiSession): List<CategoryWithCounts> {
        while (true) {
            val revision = libraryMetadataRevision.get()
            val ticket = account.commit(session) { localStore.captureCountSnapshot() }
            val categories = withRetry(session) { feedRemote.categories(session = session) }
            val accepted = categoryCacheMutex.withLock {
                account.commit(session) {
                    if (revision != libraryMetadataRevision.get()) null else {
                        localStore.writeRemoteCategories(categories, ticket).also {
                            val version = localStore.categoriesSnapshotVersion()
                            runtime.putCached("categories", CATEGORIES_TTL_MS, it)
                            libraryCacheKeyVersions["categories"] = version
                        }
                    }
                }
            }
            if (accepted != null) return accepted
        }
    }

    override suspend fun createCategory(name: String, parentCategoryId: String?) = safeCall { session ->
        feedRemote.createCategory(name, parentCategoryId, session = session).also {
            account.commit(session) {
                libraryMetadataRevision.incrementAndGet()
                runtime.invalidateByPrefix("categories")
                runtime.invalidateByPrefix("feeds")
            }
        }
    }

    override suspend fun updateCategory(id: String, name: String?, parentCategoryId: String?) =
        safeCall { session ->
            feedRemote.updateCategory(id, name, parentCategoryId, session = session).also {
                invalidateFeedAndArticleCaches(session)
            }
        }

    override suspend fun reorderCategories(updates: List<CategoryOrderUpdate>) = safeCall { session ->
        check(feedRemote.reorderCategories(updates, session = session) == updates.size) { "Category order was not fully saved" }
        categoryCacheMutex.withLock {
            account.commit(session) {
                libraryMetadataRevision.incrementAndGet()
                localStore.reorderCategories(updates)
                runtime.invalidateByPrefix("categories")
            }
        }
    }

    override suspend fun deleteCategory(id: String) = safeCall { session ->
        feedRemote.deleteCategory(id, session = session).also {
            invalidateFeedAndArticleCaches(session) { localStore.removeCategoryMetadata(id) }
        }
    }

    override suspend fun feeds(categoryId: String?) = safeReadCall { session ->
        val key = "feeds:${categoryId.orEmpty()}"
        runtime.getCached<List<FeedWithCounts>>(key)?.let { cached ->
            runtime.recordCacheHit()
            val version = localStore.feedsSnapshotVersion()
            if (offlineReadStore === localStore &&
                libraryCacheKeyVersions[key] == version &&
                sessionStore.isCurrentSession(session)
            ) {
                return@safeReadCall cached
            }
            val currentVersion = localStore.feedsSnapshotVersion()
            val fresh = filterCachedFeeds(account.commit(session) { offlineReadStore.readFeeds() }, categoryId, session)
            if (offlineReadStore === localStore) {
                account.commit(session) {
                    runtime.putCached(key, FEEDS_TTL_MS, fresh)
                    libraryCacheKeyVersions[key] = currentVersion
                }
            }
            return@safeReadCall fresh
        }

        val (cachedFeeds, snapshotVersion) = account.commit(session) {
            val version = localStore.feedsSnapshotVersion()
            offlineReadStore.readFeeds() to version
        }
        if (cachedFeeds.isNotEmpty()) {
            val filtered = filterCachedFeeds(cachedFeeds, categoryId, session)
            if (filtered.isNotEmpty()) {
                account.commit(session) {
                    runtime.putCached(key, FEEDS_TTL_MS, filtered)
                    if (offlineReadStore === localStore) {
                        libraryCacheKeyVersions[key] = snapshotVersion
                    }
                }
                refreshFeedsInBackground(categoryId, session)
                return@safeReadCall filtered
            }
        }

        try {
            runtime.cachedGet(key = key, ttlMs = FEEDS_TTL_MS) {
                fetchFeeds(categoryId, session)
            }
        } catch (e: Exception) {
            requireSessionForCachedRead(session, e)
            if (offlineReadStore === localStore &&
                cachedFeeds.isEmpty() &&
                localStore.feedsSnapshotVersion() == snapshotVersion
            ) {
                throw e
            }
            val cached = account.commit(session) { offlineReadStore.readFeeds() }
            val filtered = filterCachedFeeds(cached, categoryId, session)
            filtered.takeIf { it.isNotEmpty() } ?: throw e
        }
    }

    override suspend fun refreshFeeds(categoryId: String?) = safeReadCall { session ->
        fetchFeeds(categoryId, session)
    }

    override suspend fun createFeed(feedUrl: String, categoryId: String, title: String?) =
        safeCall { session ->
            feedRemote.createFeed(feedUrl, categoryId, title, session = session).also {
                invalidateFeedAndArticleCaches(session)
            }
        }

    override suspend fun updateFeed(
        id: String,
        feedUrl: String?,
        categoryId: String?,
        title: String?,
        pollingIntervalMinutes: Int?
    ) = safeCall { session ->
        feedRemote.updateFeed(id, feedUrl, categoryId, title, pollingIntervalMinutes, session = session).also {
            invalidateFeedAndArticleCaches(session)
        }
    }

    override suspend fun deleteFeed(id: String) = safeCall { session ->
        feedRemote.deleteFeed(id, session = session).also {
            invalidateFeedAndArticleCaches(session) { localStore.removeFeedMetadata(id) }
        }
    }

    override suspend fun syncFeed(id: String) = safeCall { session ->
        feedRemote.syncFeed(id, session = session).also {
            invalidateFeedAndArticleCaches(session)
        }
    }

    override suspend fun syncAllFeeds(feedId: String?, categoryId: String?) = safeCall { session ->
        val response = feedRemote.syncAllFeeds(feedId, categoryId, session = session)
        if (response.requestId != null) {
            account.commit(session) { sessionStore.setFeedRefreshRequestId(response.requestId) }
        }
        response
    }

    override suspend fun syncAllFeedsStatus(requestId: String?) = safeReadCall { session ->
        runtime.requireNetwork()
        val trackedRequestId =
            requestId ?: sessionStore.getFeedRefreshRequestId()?.takeIf(String::isNotBlank)
        val trackedStatus = feedRemote.syncAllFeedsStatus(trackedRequestId, session = session)
        val status = if (trackedRequestId != null && trackedStatus.requestId != trackedRequestId) {
            account.commit(session) { sessionStore.setFeedRefreshRequestId(null) }
            feedRemote.syncAllFeedsStatus(null, session = session)
        } else trackedStatus
        if (status.active && status.requestId != null) {
            account.commit(session) { sessionStore.setFeedRefreshRequestId(status.requestId) }
        }
        if (!status.active && trackedRequestId != null) {
            account.commit(session) { sessionStore.setFeedRefreshRequestId(null) }
            invalidateFeedAndArticleRuntimeCaches(session)
            scheduleOfflineContentSync(force = true)
        }
        status
    }

    override suspend fun feedSyncHistory(feedId: String) = safeReadCall { session ->
        runtime.requireNetwork()
        feedRemote.feedSyncHistory(feedId, session = session)
    }

    override suspend fun selectDiscoveryCandidate(candidateId: String) = safeCall { session ->
        val selection = feedRemote.selectDiscoveryCandidate(candidateId, session = session)
        account.commit(session) { sessionStore.setFeedRefreshRequestId(selection.requestId) }
        feedRemote.feeds(null, session = session).first { it.id == selection.feedId }.also {
            invalidateFeedAndArticleCaches(session)
        }
    }

    override suspend fun cancelFeedReplacement(feedId: String) = safeCall { session ->
        feedRemote.cancelFeedReplacement(feedId, session = session).also { invalidateFeedAndArticleCaches(session) }
    }

    override suspend fun importOpml(fileName: String, fileBytes: ByteArray) = safeCall { session ->
        val body = fileBytes.toRequestBody("application/xml".toMediaType())
        val part = MultipartBody.Part.createFormData("file", fileName, body)
        feedRemote.importOpml(part, session = session).also {
            invalidateFeedAndArticleCaches(session)
        }
    }

    override suspend fun exportOpml() = safeReadCall { session ->
        runtime.cachedGet(key = "opml:export", ttlMs = OPML_EXPORT_TTL_MS) {
            val response = withRetry(session) { feedRemote.exportOpml(session = session) }
            if (!response.isSuccessful) throw HttpException(response)
            response.body()?.string().orEmpty()
        }
    }

    @OptIn(ExperimentalPagingApi::class)
    override fun articlePagingData(
        query: ArticlePageQuery,
    ): Flow<PagingData<ArticleListItem>> {
        val queryKey = query.remoteKey()
        val expected = sessionStore.loadedSession()
        return flow {
            account.withSession(expected) { session ->
                emitAll(
                    Pager(
                        config = PagingConfig(
                            pageSize = ARTICLE_PAGE_SIZE,
                            initialLoadSize = ARTICLE_PAGE_SIZE,
                            prefetchDistance = ARTICLE_PAGING_PREFETCH_DISTANCE,
                            enablePlaceholders = false,
                        ),
                        remoteMediator = ArticleRemoteMediator(
                            forceInitialRefresh = query.generation > 0L,
                            readRemoteKey = { account.commit(session) { localStore.readArticleRemoteKey(queryKey) } },
                            onCompletedRefresh = {
                                if (query.savedOnly && networkMonitor.online.value) {
                                    reconcileSavedArticles(queryKey, session, query.unreadOnly)
                                } else AppResult.Success(Unit)
                            },
                            loadAndStorePage = { limit, cursor, clearExisting ->
                                safeReadCall(session) {
                                    if (!networkMonitor.online.value) {
                                        val feedIds = cachedScopeFeedIds(query.feedId, query.categoryId, session)
                                        account.commit(session) { localStore.writeOfflineArticleQuery(query, feedIds) }
                                        return@safeReadCall ApiListResponse<ArticleListItem>(emptyList(), null, false)
                                    }
                                    fetchArticleSnapshot(
                                        session,
                                        fetch = {
                                            withRetry(session) {
                                                articleRemote.articles(
                                                    feedId = query.feedId,
                                                    categoryId = query.categoryId,
                                                    unreadOnly = query.unreadOnly,
                                                    savedOnly = query.savedOnly,
                                                    sort = query.sort,
                                                    limit = limit,
                                                    cursor = cursor,
                                                    session = session,
                                                )
                                            }
                                        },
                                    ) { payload ->
                                        val effective = localStore.writeArticleRemotePage(queryKey, payload, clearExisting)
                                        effective.forEach(::applyProjectedStateToCachedDetail)
                                        payload
                                    }.also { payload ->
                                        if (clearExisting && payload.data.isNotEmpty()) scheduleOfflineContentSync()
                                    }
                                }
                            },
                        ),
                        pagingSourceFactory = {
                            if (query.savedOnly) {
                                localStore.savedArticlePagingSource(
                                    ownerId = session.ownerId,
                                    unreadOnly = query.unreadOnly,
                                    oldest = query.sort == "oldest",
                                    queryKey = queryKey,
                                )
                            } else localStore.articlePagingSource(queryKey, session.ownerId)
                        },
                    ).flow,
                )
            }
        }
    }

    /** Missing list membership needs confirmation because saved state can change between pages. */
    internal suspend fun reconcileSavedArticles(
        queryKey: String,
        expected: ApiSession? = sessionStore.loadedSession(),
        unreadOnly: Boolean = false,
    ): AppResult<Unit> = safeReadCall(expected) { session ->
        val missing = account.commit(session) { localStore.savedArticlesMissingFromQuery(queryKey, unreadOnly) }
        for (batch in missing.chunked(4)) {
            fetchArticleSnapshot(
                session,
                fetch = {
                    coroutineScope {
                        batch.map { snapshot ->
                            async {
                                val detail = try {
                                    withRetry(session) { articleRemote.article(snapshot.articleId, session = session) }
                                } catch (error: HttpException) {
                                    if (error.code() == 404) null else throw error
                                }
                                snapshot to detail
                            }
                        }.awaitAll()
                    }
                },
            ) { confirmed ->
                for ((snapshot, detail) in confirmed) {
                    if (detail == null) {
                        if (localStore.clearSavedStateIfUnchanged(snapshot)) {
                            val key = "article:${snapshot.articleId}"
                            runtime.getCached<ArticleDetail>(key)?.let { cached ->
                                runtime.putCached(key, ARTICLE_DETAIL_TTL_MS, cached.copy(isSaved = false))
                            }
                        }
                    } else {
                        localStore.updateArticleSavedState(snapshot.articleId, detail.isSaved, detail.savedRevision)
                        if (unreadOnly) localStore.updateArticleReadState(snapshot.articleId, detail.isRead, detail.readRevision)
                    }
                    projectCachedArticleState(snapshot.articleId)
                }
                runtime.invalidateByPrefix("search")
            }
        }
    }

    override suspend fun article(articleId: String, forceRefresh: Boolean) = safeReadCall { session ->
        if (forceRefresh) {
            return@safeReadCall try {
                fetchAndStoreArticle(articleId, session)
            } catch (error: Exception) {
                requireSessionForCachedRead(session, error)
                articleStateProjectionMutex.withLock {
                    account.commit(session) {
                        offlineReadStore.readArticleDetail(articleId)?.let { localStore.applyPendingArticleState(it) }
                            ?: runtime.getCached<ArticleDetail>("article:$articleId")
                    }
                } ?: throw error
            }
        }

        // Fast path: lock-free in-memory hit. ArticleDetail is immutable and MemoryCache is thread-safe.
        runtime.getCached<ArticleDetail>("article:$articleId")?.let { cached ->
            if (sessionStore.isCurrentSession(session)) {
                runtime.recordCacheHit()
                return@safeReadCall cached
            }
        }

        // Return durable content immediately without blocking on background sync writes;
        // SQLite WAL serves concurrent readers while writes hold articleStateProjectionMutex.
        val cachedEntry: Pair<ArticleDetail, Boolean>? = if (offlineReadStore === localStore) {
            val found = account.commit(session) {
                localStore.readArticleDetailWithFreshness(articleId, ARTICLE_DETAIL_TTL_MS)
            }
            if (found != null) {
                val isFresh = found.isFresh && synchronized(articleLoadsLock) { articleId !in staleArticleDetails }
                val stored = if (articleStateProjectionMutex.tryLock()) {
                    try {
                        runtime.getCached<ArticleDetail>("article:$articleId")
                            ?: found.detail.also { runtime.putCached("article:$articleId", ARTICLE_DETAIL_TTL_MS, it) }
                    } finally {
                        articleStateProjectionMutex.unlock()
                    }
                } else {
                    found.detail
                }
                stored to isFresh
            } else {
                null
            }
        } else {
            articleStateProjectionMutex.withLock {
                account.commit(session) {
                    offlineReadStore.readArticleDetail(articleId)?.let { cached ->
                        localStore.applyPendingArticleState(cached).also { projected ->
                            runtime.putCached("article:$articleId", ARTICLE_DETAIL_TTL_MS, projected)
                        }
                    }?.let { projected ->
                        val isFresh = localStore.isArticleDetailFresh(articleId, ARTICLE_DETAIL_TTL_MS) &&
                            synchronized(articleLoadsLock) { articleId !in staleArticleDetails }
                        projected to isFresh
                    }
                }
            }
        }
        if (cachedEntry != null) {
            val (cachedDetail, fresh) = cachedEntry
            if (!fresh && networkMonitor.online.value) {
                // An obsolete placeholder is not usable offline content. Wait for its
                // replacement so the caller receives the body, not another skeleton.
                if (cachedDetail.contentHtml.isNullOrBlank() && cachedDetail.contentText.isNullOrBlank()) {
                    return@safeReadCall fetchAndStoreArticle(articleId, session)
                }
                backgroundRefreshArticle(articleId, session = session)
            }
            return@safeReadCall cachedDetail
        }

        // Cold path: nothing in memory or durable storage. Hit the network.
        try {
            fetchAndStoreArticle(articleId, session)
        } catch (e: Exception) {
            requireSessionForCachedRead(session, e)
            account.commit(session) { offlineReadStore.readArticleDetail(articleId) } ?: throw e
        }
    }

    override fun observeArticleStates(articleIds: Set<String>): Flow<AppResult<Map<String, LocalArticleState>>> {
        val ids = articleIds.toSet()
        val expected = sessionStore.loadedSession()
        return flow<AppResult<Map<String, LocalArticleState>>> {
            account.withSession(expected) { session ->
                localStore.observeArticleStates(ids, session.ownerId).collect { states ->
                    account.requireCurrent(session)
                    emit(AppResult.Success(states))
                }
            }
        }.catch { error ->
            if (error is CancellationException) throw error
            emit(AppResult.Error("Stored article state unavailable", error))
        }
    }

    override suspend fun refreshArticleStates(articleIds: Set<String>): AppResult<Unit> {
        val batches = articleIds.toList().chunked(ArticleRemoteDataSource.STATE_LOOKUP_BATCH_SIZE)
        return safeReadCall { session ->
            batches.forEach { ids ->
                fetchArticleSnapshot(session, fetch = { withRetry(session) { articleRemote.articleStates(ids, session) } }) { response ->
                    localStore.reconcileArticleStates(response.states).forEach { projectCachedArticleState(it) }
                    // Missing IDs do not revoke cached content or discard pending user choices.
                }
            }
        }
    }

    override suspend fun localArticleState(articleId: String) = safeReadCall { session ->
        account.commit(session) { localStore.readArticleState(articleId) }
    }

    suspend fun article(articleId: String): AppResult<ArticleDetail> =
        article(articleId, forceRefresh = false)

    private fun backgroundRefreshArticle(articleId: String, cacheImages: Boolean = false, session: ApiSession) {
        refreshScope.launch {
            safeReadCall(session) {
                val detail = fetchAndStoreArticle(articleId, session)
                if (cacheImages) account.commit(session) { cacheArticleImages(detail) }
            }
        }
    }

    private fun refreshCategoriesInBackground(session: ApiSession) {
        refreshScope.launch { safeReadCall(session) { fetchCategories(session) } }
    }

    private fun refreshFeedsInBackground(categoryId: String?, session: ApiSession) {
        refreshScope.launch {
            safeReadCall(session) {
                fetchFeeds(categoryId, session)
            }
        }
    }

    private fun refreshPreferencesInBackground(session: ApiSession) {
        refreshScope.launch {
            safeReadCall(session) {
                preferencesMutex.withLock {
                    val preferences = withRetry(session) { settingsRemote.preferences(session) }
                    account.commit(session) {
                        localStore.writePreferences(preferences)
                        rememberDownloads(preferences.reading)
                        runtime.putCached("preferences", PREFERENCES_TTL_MS, preferences)
                    }
                }
            }
        }
    }

    override fun cachedArticleDetail(articleId: String): ArticleDetail? =
        account.readCurrentMemory { runtime.getCached("article:$articleId") }

    override suspend fun readCachedArticleDetail(articleId: String): ArticleDetail? = account.withSession { session ->
        account.commit(session) { localStore.readArticleDetail(articleId) }?.let { account.commit(session) { localStore.applyPendingArticleState(it) } }
    }

    private fun backgroundAllowed(): Boolean = when (offlineSettings?.downloadPolicy) {
        "wifi" -> networkMonitor.wifi
        "manual" -> false
        else -> true
    }

    private suspend fun applyBudget(settings: ReadingSettings) = budgetMutex.withLock {
        val limit = settings.cacheLimitMb.coerceIn(1, 2000) * 1024L * 1024L
        pendingBodyBytes.set(0)
        val textBytes = localStore.trimTemporaryBodies(limit)
        offlineMediaCache.setBudget(limit - textBytes)
    }

    private fun resumeDownloads() {
        scheduleOfflineContentSync(force = true)
        scheduleArticleStateDelivery(downloadSaved = true)
    }

    private suspend fun rememberDownloads(settings: ReadingSettings) {
        val previous = offlineSettings
        offlineSettings = settings
        if (previous?.cacheLimitMb != settings.cacheLimitMb) applyBudget(settings)
        if (previous != null && previous.downloadPolicy != settings.downloadPolicy && backgroundAllowed()) {
            resumeDownloads()
        }
    }

    private suspend fun loadDownloads(session: ApiSession) {
        if (offlineSettings == null) account.commit(session) {
            rememberDownloads(localStore.readPreferences()?.reading ?: ReadingSettings())
        }
    }

    override suspend fun prefetchArticle(articleId: String): AppResult<ArticleDetail> {
        if (offlineSettings == null) account.withSession { session -> loadDownloads(session) }
        if (!backgroundAllowed()) return AppResult.Error("Background downloads paused")
        return article(articleId)
    }

    override suspend fun refreshArticleDetail(articleId: String): AppResult<ArticleDetail> =
        safeReadCall { session ->
            fetchAndStoreArticle(articleId, session)
        }

    private suspend fun fetchAndStoreArticle(articleId: String, session: ApiSession): ArticleDetail {
        val key = session to articleId
        val load = synchronized(articleLoadsLock) {
            articleLoads.getOrPut(key) {
                ArticleLoad(refreshScope.async(start = CoroutineStart.LAZY) {
                    account.withSession(session) { fetchArticleDetail(articleId, session) }
                })
            }.also { it.readers++ }
        }
        try {
            return load.result.await()
        } finally {
            synchronized(articleLoadsLock) {
                if (--load.readers == 0) {
                    if (articleLoads[key] === load) articleLoads.remove(key)
                    load.result.cancel()
                }
            }
        }
    }

    private suspend fun fetchArticleDetail(articleId: String, session: ApiSession): ArticleDetail {
        return fetchArticleSnapshot(session, fetch = { withRetry(session) { articleRemote.article(articleId, session = session) } }) { remoteDetail ->
            offlineReadStore.writeArticleDetail(remoteDetail)
            offlineSettings?.let { settings ->
                // Amortize disk accounting across small writes. Full passes also trim on completion.
                val written = (remoteDetail.contentHtml.orEmpty().length.toLong() + remoteDetail.contentText.orEmpty().length) * 2 + 1024
                if (pendingBodyBytes.addAndGet(written) >= 256 * 1024) applyBudget(settings)
            }
            synchronized(articleLoadsLock) { staleArticleDetails.remove(articleId) }
            localStore.applyPendingArticleState(remoteDetail).also { detail ->
                runtime.putCached("article:$articleId", ARTICLE_DETAIL_TTL_MS, detail)
            }
        }
    }

    /** Evicting revision history also retires snapshots dispatched under that history. */
    private suspend fun <Remote, Result : Any> fetchArticleSnapshot(
        session: ApiSession,
        fetch: suspend () -> Remote,
        accept: suspend (Remote) -> Result,
    ): Result {
        repeat(3) {
            val epoch = localStore.articleStateRetentionEpoch
            val payload = fetch()
            val accepted = articleStateProjectionMutex.withLock {
                account.commit(session) {
                    localStore.acceptArticleSnapshot(epoch) { accept(payload) }
                }
            }
            if (accepted != null) return accepted
        }
        throw IOException("Article state changed while loading. Please try again.")
    }

    override fun prefetchHeroImages(imageUrls: Iterable<String?>) {
        if (offlineSettings == null || !backgroundAllowed() || !networkMonitor.unmetered.value) return
        val thumbnailPixels = imageRequestContext.resources.getDimensionPixelSize(R.dimen.article_thumbnail_size)
        imageUrls
            .asSequence()
            .mapNotNull { it?.trim()?.takeIf(String::isNotBlank) }
            .distinct()
            .take(ARTICLE_IMAGE_PREFETCH_LIMIT)
            .forEach { imageUrl ->
                val request = ImageRequest.Builder(imageRequestContext)
                    .data(imageUrl)
                    .size(thumbnailPixels)
                    .scale(Scale.FILL)
                    .memoryCachePolicy(CachePolicy.ENABLED)
                    .diskCachePolicy(CachePolicy.ENABLED)
                    .build()
                imageLoader.enqueue(request)
            }
    }

    private fun cacheArticleImages(detail: ArticleDetail, manual: Boolean = false) {
        if (!manual && !backgroundAllowed()) return
        val urls = extractArticleMediaUrls(detail, maxUrlsPerArticle = SAVED_ARTICLE_IMAGE_CACHE_LIMIT)
        urls.forEach { imageUrl ->
            imageLoader.enqueue(
                ImageRequest.Builder(imageRequestContext)
                    .data(imageUrl)
                    .memoryCachePolicy(CachePolicy.DISABLED)
                    .diskCachePolicy(CachePolicy.ENABLED)
                    .build(),
            )
        }
        refreshScope.launch {
            runCatching { offlineMediaCache.prefetchAll(urls, maxConcurrency = 3, allowed = { manual || backgroundAllowed() }) }
        }
    }

    private fun prefetchThumbnailsToDisk(imageUrls: Iterable<String?>, sizePx: Int, limit: Int) {
        if (!backgroundAllowed()) return
        imageUrls
            .asSequence()
            .mapNotNull { it?.trim()?.takeIf(String::isNotBlank) }
            .distinct()
            .take(limit)
            .forEach { imageUrl ->
                imageLoader.enqueue(
                    ImageRequest.Builder(imageRequestContext)
                        .data(imageUrl)
                        .size(sizePx)
                        .scale(Scale.FILL)
                        .memoryCachePolicy(CachePolicy.DISABLED)
                        .diskCachePolicy(CachePolicy.ENABLED)
                        .build(),
                )
            }
    }

    override suspend fun enrichArticle(articleId: String, invalidateCaches: Boolean) = safeCall { session ->
        runtime.requireNetwork()
        articleRemote.enrichArticle(articleId, session = session).also {
            if (it.success || it.reason == "already_enriched") {
                if (invalidateCaches) {
                    invalidateArticleDetailCache(articleId, session)
                } else {
                    invalidateArticleDetailCache(articleId, session)
                }
            }
        }
    }

    suspend fun enrichArticle(articleId: String): AppResult<EnrichArticleResponse> =
        enrichArticle(articleId, invalidateCaches = true)

    /** Returns the committed local choice; delivery and its transport IDs belong to the worker. */
    override suspend fun markRead(articleId: String, read: Boolean, source: String) = safeCall { session ->
        withContext(NonCancellable) {
            val receipt = articleStateProjectionMutex.withLock {
                account.commit(session) {
                    val pending = localStore.queueReadStateMutation(articleId, read, source)
                    val key = "article:$articleId"
                    runtime.getCached<ArticleDetail>(key)?.let { previous ->
                        runtime.putCached(key, ARTICLE_DETAIL_TTL_MS, previous.copy(isRead = read))
                    }
                    ArticleMutationReceipt(pending.mutationId)
                }
            }
            // Scheduling failure cannot turn a committed choice into an error.
            scheduleArticleStateDelivery()
            receipt
        }
    }

    suspend fun markRead(articleId: String, read: Boolean): AppResult<ArticleMutationReceipt> =
        markRead(articleId, read, source = "manual")

    override suspend fun position(id: String, position: ReadingPosition?) = safeCall { session ->
        if (position != null) {
            val stamped = position.copy(recordedAt = System.currentTimeMillis())
            account.commit(session) { sessionStore.storePosition(id, stamped, pending = true) }
            scheduleArticleStateDelivery(positions = true)
            PositionResult(stamped)
        } else {
            val cached = account.commit(session) { sessionStore.readingPositions()[id] }
            val at = System.currentTimeMillis()
            if (networkMonitor.online.value && cached?.pending != true) {
                try {
                    val response = articleRemote.position(id, null, session)
                    account.commit(session) { sessionStore.storePosition(id, response.position, pending = false) }
                    return@safeCall response
                } catch (_: IOException) {
                    // Preserve the open even if this article is never scrolled.
                } catch (error: HttpException) {
                    if (error.code() == 401) throw error
                }
            }
            account.commit(session) { sessionStore.recordOpen(id, at) }
            scheduleArticleStateDelivery(positions = true)
            PositionResult(cached?.position)
        }
    }

    private fun HttpException.deletedArticle(): Boolean = code() == 404 && runCatching {
        org.json.JSONObject(response()?.errorBody()?.string().orEmpty())
            .optJSONObject("error")?.optString("code") == "ARTICLE_NOT_FOUND"
    }.getOrDefault(false)

    suspend fun flushReadingActivity() = safeCall { session -> drainPositions(session) } is AppResult.Success

    private suspend fun drainPositions(session: ApiSession) {
        val rows = account.commit(session) { sessionStore.readingPositions() }
        for ((id, entry) in rows) {
            if (!entry.pending) continue
            val latest = try {
                articleRemote.position(id, entry.position, session).position
            } catch (error: HttpException) {
                when {
                    error.deletedArticle() -> null
                    error.code() == 404 -> continue // An older server may not have this route.
                    error.code() in setOf(401, 408, 425, 429) || error.code() >= 500 -> throw error
                    else -> entry.position // A rejected entry must not block independent articles.
                }
            }
            account.commit(session) {
                sessionStore.storePosition(id, latest, pending = false, expected = entry.position.recordedAt)
            }
        }
        for ((id, at) in account.commit(session) { sessionStore.pendingOpens() }) {
            try {
                articleRemote.recordOpen(id, at, session)
            } catch (error: HttpException) {
                if (error.code() in setOf(401, 408, 425, 429) || error.code() >= 500) throw error
                if (error.code() == 404 && !error.deletedArticle()) continue
            }
            account.commit(session) { sessionStore.recordOpen(id, at, delivered = true) }
        }
    }

    override fun savedCoverage() = localStore.savedCoverage()

    override fun retrySavedDownloads() {
        scheduleArticleStateDelivery(downloadSaved = true, retryFailed = true)
    }

    override suspend fun readingHistory() = safeReadCall { session ->
        val remote = if (networkMonitor.online.value) articleRemote.readingHistory(session) else null
        account.commit(session) {
            // A refresh can finish before the background worker delivers a completion.
            val positions = sessionStore.readingPositions()
            historyCache = (remote ?: historyCache).map { entry ->
                val local = positions[entry.id]
                if (local?.pending == true) entry.copy(position = local.position) else entry
            }
            historyCache
        }
    }

    override suspend fun undoRead(id: String) = safeCall { session ->
        val local = account.commit(session) { offlineBulk?.takeIf { it.first == id } }
        if (local != null) {
            val undone = articleStateProjectionMutex.withLock {
                account.commit(session) {
                    localStore.undoCachedRead(local.second).also { ids ->
                        ids.forEach { projectCachedArticleState(it) }
                        offlineBulk = null
                    }
                }
            }
            scheduleArticleStateDelivery()
            UndoReadResult(undone.size)
        } else {
            runtime.requireNetwork()
            articleRemote.undoRead(id, session).also { account.commit(session) { invalidateBulkRead() } }
        }
    }

    private suspend fun invalidateBulkRead() {
        localStore.invalidateCountSnapshots()
        localStore.clearAcknowledgedReadStateOverrides()
        runtime.invalidateByPrefix("feeds")
        runtime.invalidateByPrefix("categories")
        runtime.invalidateByPrefix("articles")
        runtime.invalidateByPrefix("article:")
        runtime.invalidateByPrefix("search")
    }

    override suspend fun olderRead(request: OlderReadRequest) = safeCall { session ->
        articleRemote.olderRead(request, session).also {
            if (!request.preview) account.commit(session) { invalidateBulkRead() }
        }
    }

    override suspend fun markAllRead(feedId: String?, categoryId: String?) = safeCall { session ->
        if (!networkMonitor.online.value) {
            return@safeCall withContext(NonCancellable) {
                val feedIds = cachedScopeFeedIds(feedId, categoryId, session)
                val undoId = java.util.UUID.randomUUID().toString()
                val marked = articleStateProjectionMutex.withLock {
                    account.commit(session) {
                        val receipt = mutableMapOf<String, String>()
                        localStore.queueCachedArticlesRead(feedIds, allFeeds = feedId == null && categoryId == null, receipt = receipt)
                            .also { offlineBulk = undoId to receipt }
                            .also { ids -> ids.forEach { projectCachedArticleState(it) } }
                    }
                }
                scheduleArticleStateDelivery()
                com.selffeed.android.network.MarkAllReadResponse(marked.size, feedIds, undoId.takeIf { marked.isNotEmpty() })
            }
        }
        articleRemote.markAllRead(feedId, categoryId, session = session).also {
            account.commit(session) { invalidateBulkRead() }
        }
    }

    override fun savedStateRejections(): Flow<SavedStateRejection> = savedStateRejectionEvents.mapNotNull { event ->
        event.value.takeIf { sessionStore.isCurrentSession(event.session) }
    }

    override fun readStateRejections(): Flow<ReadStateRejection> = readStateRejectionEvents.mapNotNull { event ->
        event.value.takeIf { sessionStore.isCurrentSession(event.session) }
    }

    override suspend fun setSaved(articleId: String, saved: Boolean, listItem: ArticleListItem?) = safeCall { session ->
        val (receipt, previous) = withContext(NonCancellable) {
            val committed = articleStateProjectionMutex.withLock {
                account.commit(session) {
                    val pending = localStore.queueSavedStateMutation(articleId, saved, listItem)
                    val key = "article:$articleId"
                    val cached = runtime.getCached<ArticleDetail>(key)?.also {
                        runtime.putCached(key, ARTICLE_DETAIL_TTL_MS, it.copy(isSaved = saved))
                    }
                    runtime.invalidateByPrefix("articles")
                    runtime.invalidateByPrefix("search")
                    ArticleMutationReceipt(pending.mutationId) to cached
                }
            }
            scheduleArticleStateDelivery(downloadSaved = saved)
            committed
        }
        if (saved && networkMonitor.online.value) loadDownloads(session)
        if (saved && networkMonitor.online.value && backgroundAllowed()) {
            if (previous == null) backgroundRefreshArticle(articleId, cacheImages = true, session = session)
            else refreshScope.launch {
                safeReadCall(session) {
                    account.commit(session) { cacheArticleImages(previous.copy(isSaved = true)) }
                }
            }
        }
        receipt
    }

    suspend fun markAllRead() = markAllRead(feedId = null, categoryId = null)

    override fun clientId(): String = sessionStore.getClientId()

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    override fun readStateEvents(): Flow<ReadStateSyncEvent> {
        val expected = sessionStore.loadedSession()
        return flow {
            account.withSession(expected) { session ->
                networkMonitor.online.flatMapLatest { online ->
                    if (online) readStateStreamClient.events(session, ::isLoggedIn) else emptyFlow()
                }.collect { event ->
                    account.requireCurrent(session)
                    emit(event)
                }
            }
        }
    }

    override suspend fun search(query: String, categoryId: String?, cursor: String?) =
        safeReadCall { session ->
            val cacheKey = if (cursor.isNullOrBlank()) "search:${query.trim().lowercase()}:${categoryId.orEmpty()}:" else null
            suspend fun fetch(): SearchSnapshot = fetchArticleSnapshot(
                session,
                fetch = { withRetry(session) { searchRemote.search(query, categoryId, cursor, session = session) } },
            ) { payload ->
                localStore.reconcileArticleSnapshots(payload.data)
                payload.data.forEach { projectCachedArticleState(it.id) }
                // Admission may prune older history. Its own result belongs to the resulting epoch.
                SearchSnapshot(payload, localStore.articleStateRetentionEpoch).also { snapshot ->
                    cacheKey?.let { runtime.putCached(it, SEARCH_TTL_MS, snapshot) }
                }
            }
            try {
                repeat(3) {
                    val snapshot = if (cacheKey == null) fetch() else {
                        runtime.cachedGet(key = cacheKey, ttlMs = SEARCH_TTL_MS) { fetch() }
                    }
                    val projected = articleStateProjectionMutex.withLock {
                        account.commit(session) {
                            localStore.acceptArticleSnapshot(snapshot.epoch) {
                                // Cached server facts are projected, never admitted as a fresh response.
                                snapshot.payload.copy(data = localStore.projectArticleSnapshots(snapshot.payload.data))
                            }
                        }
                    }
                    if (projected != null) return@safeReadCall projected
                }
                throw IOException("Article state changed while searching. Please try again.")
            } catch (error: Exception) {
                requireSessionForCachedRead(session, error)
                // A later page cannot restart the first local page under an old cursor.
                if (!cursor.isNullOrBlank()) throw error
                val categoryIds = categoryId?.let { cachedCategoryScope(it, session) }
                val cached = account.commit(session) { localStore.searchArticles(query, categoryIds) }
                if (cached.isEmpty() && networkMonitor.online.value) throw error
                ApiListResponse(data = cached, cursor = null, hasMore = false)
            }
        }

    suspend fun search(query: String): AppResult<ApiListResponse<ArticleListItem>> =
        search(query = query, categoryId = null, cursor = null)

    override fun observePreferences() = localStore.observePreferences()

    override suspend fun preferences() = safeReadCall { session ->
        preferencesMutex.withLock {
            account.commit(session) { localStore.readPreferences()?.also { rememberDownloads(it.reading) } }?.let { cached ->
                refreshPreferencesInBackground(session)
                return@withLock cached
            }
            runtime.cachedGet(key = "preferences", ttlMs = PREFERENCES_TTL_MS) {
                withRetry(session) { settingsRemote.preferences(session = session) }.also {
                    account.commit(session) {
                        localStore.writePreferences(it)
                        rememberDownloads(it.reading)
                    }
                }
            }
        }
    }

    override suspend fun updatePreferences(request: UpdatePreferencesRequest) = safeCall { session ->
        preferencesMutex.withLock {
            settingsRemote.updatePreferences(request, session = session).also {
                account.commit(session) {
                    localStore.writePreferences(it)
                    rememberDownloads(it.reading)
                    runtime.invalidateByPrefix("preferences")
                    runtime.invalidateByPrefix("articles")
                    runtime.invalidateByPrefix("search")
                }
            }
        }
    }

    override suspend fun stats() = safeReadCall { session -> statsReadMutex.withLock {
        val stored = account.commit(session) { localStore.readStats() }
        val ticket = account.commit(session) { localStore.captureCountSnapshot() }
        try {
            val remote = withRetry(session) { settingsRemote.stats(session = session) }
            account.commit(session) { localStore.writeRemoteStats(remote, ticket) }
                ?: throw IllegalStateException("Stats will be available after pending changes are synchronized")
        } catch (error: Exception) {
            requireSessionForCachedRead(session, error)
            account.commit(session) { localStore.readStats() } ?: stored ?: throw error
        }
    }

    }

    override suspend fun authSessions() = safeReadCall { session ->
        runtime.cachedGet(key = "auth:sessions", ttlMs = AUTH_SESSIONS_TTL_MS) {
            withRetry(session) { settingsRemote.authSessions(session = session) }
        }
    }

    override suspend fun revokeAuthSession(id: String) = safeCall { session ->
        settingsRemote.revokeAuthSession(id, session = session).also {
            account.commit(session) { runtime.invalidateByPrefix("auth:sessions") }
        }
    }

    override suspend fun adminSettings() = safeReadCall { session ->
        runtime.cachedGet(
            key = "admin:settings",
            ttlMs = ADMIN_SETTINGS_TTL_MS
        ) { withRetry(session) { settingsRemote.adminSettings(session = session) } }
    }

    override suspend fun updateAdminSettings(registrationLocked: Boolean) = safeCall { session ->
        settingsRemote.updateAdminSettings(registrationLocked, session = session).also {
            account.commit(session) { runtime.invalidateByPrefix("admin:settings") }
        }
    }

    override suspend fun adminUsers() = safeReadCall { session ->
        settingsRemote.adminUsers(session = session).users
    }

    override suspend fun adminCreateUser(email: String, password: String, role: String) = safeCall { session ->
        settingsRemote.adminCreateUser(email, password, role, session = session)
    }

    override suspend fun adminUpdateUser(id: String, role: String?, isActive: Boolean?) = safeCall { session ->
        settingsRemote.adminUpdateUser(id, role, isActive, session = session)
    }

    override suspend fun adminResetPassword(id: String, password: String) = safeCall { session ->
        settingsRemote.adminResetPassword(id, password, session = session)
    }

    override fun isLoggedIn(): Boolean =
        !sessionStore.getRefreshCookie().isNullOrBlank() || !sessionStore.getAccessToken()
            .isNullOrBlank()

    override fun authEvents(): Flow<String> = authLostEvents.mapNotNull { event ->
        event.value.takeIf { sessionStore.isCurrentSession(event.session) }
    }

    private suspend fun recordOfflineRestore(session: ApiSession) {
        runtime.safeCall {
            recordAppOpen(session)
            account.commit(session) { sessionStore.enqueueProductAnalyticsEvent("offline_restore") }
            flushProductAnalyticsEvents(session)
        }
    }

    override suspend fun recordArticleCompletion(articleId: String) {
        safePublicCall { session ->
            account.commit(session) {
                val alreadyRecorded = synchronized(analyticsSessionLock) { articleId in completedArticleIds }
                if (!alreadyRecorded) {
                    sessionStore.enqueueProductAnalyticsEvent("article_completed")
                    synchronized(analyticsSessionLock) { completedArticleIds.add(articleId) }
                }
            }
            flushProductAnalyticsEvents(session)
        }
    }

    override fun observePendingArticleChanges(): Flow<Int> {
        val expected = sessionStore.loadedSession()
        return flow {
            account.withSession(expected) { emitAll(localStore.observePendingArticleChanges()) }
        }
    }

    override fun observeArticleTextAvailability(articleId: String): Flow<Boolean> {
        val expected = sessionStore.loadedSession()
        return flow {
            account.withSession(expected) {
                emitAll(localStore.observeArticleTextAvailability(articleId))
            }
        }
    }

    override suspend fun retryPendingArticleChanges() {
        account.withSession { session ->
            val authenticated = account.commit(session) { isLoggedIn() }
            if (authenticated) ArticleStateSyncWorker.kickOnce(imageRequestContext)
        }
    }

    override fun isOnline(): Boolean = networkMonitor.online.value

    override fun observeOnline(): Flow<Boolean> = networkMonitor.online

    override fun getDebugResilienceSnapshot(): Map<String, Long> = runtime.snapshot() + synchronized(articleLoadsLock) {
        mapOf(
            "articleInFlightLoads" to articleLoads.size.toLong(),
            "articleInFlightReaders" to articleLoads.values.sumOf { it.readers }.toLong(),
        )
    }

    override fun resetDebugResilienceMetrics() = runtime.resetMetrics()

    /**
     * Drops in-memory caches (e.g. on [android.content.ComponentCallbacks2]
     * trim memory) to free up heap when the system is under pressure.
     */
    override fun trimMemoryCaches() {
        libraryCacheKeyVersions.clear()
        runtime.trimMemoryCaches()
    }

    private suspend fun <T> safeReadCall(
        expected: ApiSession? = sessionStore.loadedSession(),
        block: suspend (ApiSession) -> T,
    ): AppResult<T> = safeCall(expected, block)

    private suspend fun <T> safeCall(
        expected: ApiSession? = sessionStore.loadedSession(),
        block: suspend (ApiSession) -> T,
    ): AppResult<T> {
        var owner: ApiSession? = null
        val result = runtime.safeCall {
            account.withSession(expected) { session -> owner = session; block(session) }
        }
        if (result is AppResult.Error) {
            val session = owner ?: return result
            account.requireCurrent(session)
            if (isAuthenticationLost(result.cause)) {
                // Clearing retires the caller too. Publish before cancellation can
                // resume it out of Room's final transaction handoff.
                withContext(NonCancellable) {
                    account.clearIfCurrent(session)?.let { cleared ->
                        authLostEvents.tryEmit(SessionEvent(cleared, AUTH_LOST_MESSAGE))
                    }
                }
                return AppResult.Error(AUTH_LOST_MESSAGE, result.cause)
            }
            if ((result.cause as? HttpException)?.code() == 401) {
                return AppResult.Error(SESSION_REFRESH_UNAVAILABLE_MESSAGE, result.cause)
            }
        }
        return result
    }

    private fun requireSessionForCachedRead(session: ApiSession, error: Exception) {
        if (error is CancellationException || isAuthenticationLost(error)) throw error
        account.requireCurrent(session)
    }

    private fun isAuthenticationLost(cause: Throwable?): Boolean =
        cause is AuthenticationLostException ||
            ((cause as? HttpException)?.code() == 401 && sessionRefreshCoordinator.hasRecentRefreshRejection())

    private suspend fun <T> safePublicCall(
        expected: ApiSession? = sessionStore.loadedSession(),
        block: suspend (ApiSession) -> T,
    ): AppResult<T> = runtime.safeCall { account.withSession(expected, block) }

    private suspend fun <T> withRetry(session: ApiSession, block: suspend () -> T): T = runtime.withRetry(requestScope = "${session.apiBaseUrl}:${session.ownerId}") {
        currentCoroutineContext().ensureActive()
        account.requireCurrent(session)
        block().also {
            currentCoroutineContext().ensureActive()
            account.requireCurrent(session)
        }
    }

    private suspend fun flushProductAnalyticsEvents(expected: ApiSession? = sessionStore.loadedSession()) {
        if (!networkMonitor.online.value || !isLoggedIn()) return
        safeCall(expected) { session ->
            if (!networkMonitor.online.value || !isLoggedIn()) return@safeCall
            val pending = account.commit(session) { sessionStore.pendingProductAnalyticsEvents() }
            if (pending.isEmpty()) return@safeCall
            settingsRemote.recordProductAnalyticsEvents(RecordProductAnalyticsEventsRequest(pending), session)
            account.commit(session) { sessionStore.removeProductAnalyticsEvents(pending.mapTo(mutableSetOf()) { it.id }) }
        }
    }

    private suspend fun recordAppOpen(session: ApiSession) {
        runtime.safeCall {
            account.commit(session) {
                val today = java.time.LocalDate.now(java.time.ZoneOffset.UTC).toString()
                val alreadyRecorded = synchronized(analyticsSessionLock) { appOpenRecordedOn == today }
                if (!alreadyRecorded) {
                    sessionStore.enqueueProductAnalyticsEvent("app_opened")
                    synchronized(analyticsSessionLock) { appOpenRecordedOn = today }
                }
            }
        }
    }

    suspend fun invalidateArticleCaches(articleId: String) = account.withSession { session ->
        // Targeted invalidation for a single markRead. The SSE read-state
        // event handles the in-memory `state.articles` patch, so we
        // don't need to blow away every cached list here. We only drop
        // the article detail and the stats aggregate; feeds/categories
        // are refreshed lazily on the next unread-count read.
        invalidateArticleDetailCache(articleId, session)
    }

    private suspend fun invalidateArticleDetailCache(articleId: String, session: ApiSession) {
        account.commit(session) {
            runtime.invalidateByPrefix("article:$articleId")
            // A response dispatched before this content event cannot satisfy its refresh.
            synchronized(articleLoadsLock) { articleLoads.remove(session to articleId)?.result?.cancel() }
            if (localStore.articleDetailWrittenAt(articleId) != null) {
                synchronized(articleLoadsLock) { staleArticleDetails.add(articleId) }
            }
        }
        // Keep the durable copy as a stale fallback until a successful fetch
        // replaces it. Realtime invalidation is only a freshness hint and can
        // arrive immediately before connectivity is lost.
    }

    override suspend fun invalidateReadStateCaches(articleId: String?) = account.withSession { session ->
        // Bulk refreshes reconcile acknowledged flags while preserving pending local choices.
        account.commit(session) {
            if (articleId == null) {
                localStore.clearAcknowledgedReadStateOverrides()
                localStore.invalidateCountSnapshots()
            }
            runtime.invalidateByPrefix("feeds")
            runtime.invalidateByPrefix("categories")
        }
    }

    override suspend fun invalidateArticleContentCaches(articleId: String?) = account.withSession { session ->
        if (articleId != null) {
            invalidateArticleDetailCache(articleId, session)
            return@withSession
        } else {
            account.commit(session) { runtime.invalidateByPrefix("article:") }
        }
        account.commit(session) {
            runtime.invalidateByPrefix("articles")
            runtime.invalidateByPrefix("search")
            runtime.invalidateByPrefix("feeds")
            runtime.invalidateByPrefix("categories")
        }
        // Realtime availability is a hint for the next explicit refresh.
        // Clearing Room here invalidates the active PagingSource and briefly
        // replaces the user's queue with an empty list while they are reading.
        // The manual refresh RemoteMediator transaction will replace the
        // durable query rows atomically when the user asks for fresh content.
    }

    /** Called inside an account commit, after Room has reconciled the server response. */
    private fun applyProjectedStateToCachedDetail(item: ArticleListItem) {
        val key = "article:${item.id}"
        runtime.getCached<ArticleDetail>(key)?.let { cached ->
            if (cached.isRead != item.isRead ||
                cached.isSaved != item.isSaved ||
                cached.readRevision != item.readRevision ||
                cached.savedRevision != item.savedRevision
            ) {
                runtime.putCached(
                    key,
                    ARTICLE_DETAIL_TTL_MS,
                    cached.copy(
                        isRead = item.isRead,
                        isSaved = item.isSaved,
                        readRevision = item.readRevision,
                        savedRevision = item.savedRevision,
                    ),
                )
            }
        }
    }

    private suspend fun projectCachedArticleState(articleId: String) {
        val key = "article:$articleId"
        runtime.getCached<ArticleDetail>(key)?.let { cached ->
            runtime.putCached(key, ARTICLE_DETAIL_TTL_MS, localStore.applyPendingArticleState(cached))
        }
    }

    override suspend fun updateCachedReadState(articleId: String, read: Boolean, revision: Int?): Boolean? = account.withSession { session ->
        articleStateProjectionMutex.withLock {
            account.commit(session) {
                val visibleState = localStore.updateArticleReadState(articleId, read, revision)
                projectCachedArticleState(articleId)
                visibleState
            }
        }
    }

    override suspend fun updateCachedSavedState(articleId: String, saved: Boolean, revision: Int?) = account.withSession { session ->
        articleStateProjectionMutex.withLock {
            account.commit(session) {
                localStore.updateArticleSavedState(articleId, saved, revision)
                projectCachedArticleState(articleId)
                runtime.invalidateByPrefix("articles")
                runtime.invalidateByPrefix("search")
            }
        }
    }

    override suspend fun markCachedArticlesReadByFeeds(feedIds: Set<String>): BulkReadReconciliation = account.withSession { session ->
        val reconciliation = account.commit(session) {
            runtime.invalidateByPrefix("search")
            localStore.markArticlesReadByFeeds(feedIds).also { result ->
                result.affectedArticleIds.forEach { projectCachedArticleState(it) }
            }
        }
        reconciliation
    }

    private fun clearSessionMemory() {
        offlineSettings = null
        pendingBodyBytes.set(0)
        offlineBulk = null
        historyCache = emptyList()
        synchronized(analyticsSessionLock) {
            completedArticleIds.clear()
            appOpenRecordedOn = null
        }
        runtime.clearCache()
        libraryCacheKeyVersions.clear()
        lastOfflineSyncCompletedAtMs.set(0L)
        synchronized(articleLoadsLock) {
            articleLoads.values.forEach { it.result.cancel() }
            articleLoads.clear()
            staleArticleDetails.clear()
        }
    }

    private suspend fun invalidateFeedAndArticleCaches(session: ApiSession, updateMetadata: suspend () -> Unit = {}) {
        account.commit(session) {
            libraryMetadataRevision.incrementAndGet()
            updateMetadata()
            runtime.invalidateByPrefix("feeds")
            runtime.invalidateByPrefix("articles")
            runtime.invalidateByPrefix("search")
            runtime.invalidateByPrefix("categories")
            runtime.invalidateByPrefix("article:")
            // Keep unrelated count baselines and queued intents when membership changes.
            offlineReadStore.clearArticleLists()
        }
    }

    /**
     * Marks network-derived values stale without deleting the Room Paging
     * source currently on screen. A completed background sync is followed by
     * an explicit Pager refresh that replaces query rows transactionally.
     */
    private suspend fun invalidateFeedAndArticleRuntimeCaches(session: ApiSession) {
        account.commit(session) {
            runtime.invalidateByPrefix("feeds")
            runtime.invalidateByPrefix("articles")
            runtime.invalidateByPrefix("search")
            runtime.invalidateByPrefix("categories")
        }
    }

    private fun scheduleArticleStateDelivery(downloadSaved: Boolean = false, retryFailed: Boolean = false, positions: Boolean = false) {
        // The application owns scheduling after Room accepts the edit. A slow
        // WorkManager query must not hold the caller's durable receipt.
        refreshScope.launch {
            try {
                ArticleStateSyncWorker.kickOnce(imageRequestContext, positions = positions)
                if (downloadSaved) ArticleStateSyncWorker.kickOnce(imageRequestContext, downloadSaved = true, retryFailed = retryFailed)
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                runtime.debugLog("Outbox scheduling unavailable; durable intent will be recovered on startup")
            }
        }
    }

    // Explicit delivery joins one drain and uses normal authenticated error handling.
    suspend fun flushPendingArticleStateMutations(): Boolean = when (val result = safeCall { session ->
        articleStateFlushMutex.withLock {
            drainPendingArticleStateMutations(session)
        }
    }) {
        is AppResult.Success -> result.data
        is AppResult.Error -> false
    }

    private suspend fun pullOfflinePage(session: ApiSession, saved: Boolean, cursor: String?, manual: Boolean = false) = fetchArticleSnapshot(
        session,
        fetch = {
            if (!manual && !backgroundAllowed()) throw IOException("Background downloads paused")
            withRetry(session) {
                articleRemote.articles(
                    feedId = null,
                    categoryId = null,
                    unreadOnly = false,
                    savedOnly = saved,
                    sort = "latest",
                    limit = OFFLINE_SYNC_PAGE_SIZE,
                    cursor = cursor,
                    session = session,
                )
            }
        },
    ) { remotePage ->
        val effective = localStore.upsertOfflineArticles(remotePage.data)
        effective.forEach(::applyProjectedStateToCachedDetail)
        remotePage
    }

    override fun scheduleOfflineContentSync() {
        scheduleOfflineContentSync(force = false)
    }

    private fun scheduleOfflineContentSync(force: Boolean) {
        if (!force) {
            val completedAt = lastOfflineSyncCompletedAtMs.get()
            if (completedAt > 0L && System.currentTimeMillis() - completedAt < OFFLINE_SYNC_COOLDOWN_MS) {
                return
            }
        }
        refreshScope.launch {
            try {
                OfflineContentSyncWorker.kickOnce(imageRequestContext, appendIfRunning = force)
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                runtime.debugLog("Offline content sync scheduling unavailable; will retry on startup")
            }
        }
    }

    /**
     * Incrementally pulls recent article metadata across all synced feeds,
     * downloads missing full bodies into Room, and caches inline/hero media
     * into [OfflineMediaCache] and Coil's persistent disk cache.
     *
     * Adapts concurrency and byte budgets to unmetered vs. metered networks and
     * backs off cleanly on 429/5xx/disconnect so WorkManager can resume.
     */
    suspend fun syncOfflineContent(): Boolean = offlineContentSyncMutex.withLock {
        val result = safeReadCall { session ->
            runtime.requireNetwork()
            loadDownloads(session)
            // Keep Wi-Fi work durable if the process exits before the network changes.
            if (!backgroundAllowed()) return@safeReadCall offlineSettings?.downloadPolicy == "manual"
            val unmetered = networkMonitor.unmetered.value
            val maxListPages = if (unmetered) OFFLINE_SYNC_UNMETERED_LIST_PAGES else OFFLINE_SYNC_METERED_LIST_PAGES
            val maxDetails = if (unmetered) OFFLINE_SYNC_UNMETERED_DETAILS else OFFLINE_SYNC_METERED_DETAILS
            val detailConcurrency = if (unmetered) OFFLINE_SYNC_UNMETERED_CONCURRENCY else OFFLINE_SYNC_METERED_CONCURRENCY
            val mediaConcurrency = if (unmetered) OFFLINE_SYNC_UNMETERED_CONCURRENCY else OFFLINE_SYNC_METERED_CONCURRENCY
            val maxAssetBytes = if (unmetered) {
                OfflineMediaCache.DEFAULT_MAX_ASSET_BYTES
            } else {
                OfflineMediaCache.METERED_MAX_ASSET_BYTES
            }
            val maxMediaRunBytes = if (unmetered) {
                OFFLINE_SYNC_UNMETERED_MEDIA_BYTES
            } else {
                OFFLINE_SYNC_METERED_MEDIA_BYTES
            }
            val recentDetailsForMedia = if (unmetered) {
                OFFLINE_SYNC_UNMETERED_MEDIA_ARTICLES
            } else {
                OFFLINE_SYNC_METERED_MEDIA_ARTICLES
            }

            val maxMediaDurationMs = if (unmetered) {
                OFFLINE_SYNC_UNMETERED_MEDIA_MAX_MS
            } else {
                OFFLINE_SYNC_METERED_MEDIA_MAX_MS
            }

            // 1. Keep feeds/categories fresh (reusing fresh in-memory cache) and cache feed favicons.
            val feeds = runtime.getCached<List<FeedWithCounts>>("feeds:") ?: runCatching {
                fetchFeeds(null, session)
            }.getOrElse { error ->
                if (error is CancellationException || isAuthenticationLost(error)) throw error
                account.commit(session) { offlineReadStore.readFeeds() }
            }
            if (runtime.getCached<List<CategoryWithCounts>>("categories") == null) {
                runCatching { fetchCategories(session) }.onFailure { error ->
                    if (error is CancellationException || isAuthenticationLost(error)) throw error
                }
            }
            val faviconSizePx = (24f * imageRequestContext.resources.displayMetrics.density).toInt().coerceAtLeast(24)
            prefetchThumbnailsToDisk(feeds.map { it.faviconUrl }, faviconSizePx, OFFLINE_SYNC_FAVICON_LIMIT)

            // Refresh the head every time, then rotate through one older page per pass.
            // This reaches older bookmarks without downloading the entire library on startup.
            val pulledArticles = mutableListOf<ArticleListItem>()
            val savedPageFailed = try {
                val newestSaved = pullOfflinePage(session, saved = true, cursor = null)
                pulledArticles += newestSaved.data
                val firstCursor = newestSaved.cursor?.takeIf { newestSaved.hasMore && it.isNotBlank() }
                val nextCursor = if (firstCursor != null) {
                    val next = account.commit(session) { localStore.savedBackfillCursor() } ?: firstCursor
                    val older = pullOfflinePage(session, saved = true, cursor = next)
                    pulledArticles += older.data
                    older.cursor?.takeIf { older.hasMore && it.isNotBlank() && it != next }
                } else {
                    null
                }
                account.commit(session) { localStore.rememberSavedBackfill(nextCursor) }
                false
            } catch (error: Exception) {
                if (error is CancellationException || isAuthenticationLost(error)) throw error
                if (error is HttpException && error.code() in setOf(400, 409)) {
                    account.commit(session) { localStore.rememberSavedBackfill(null) }
                }
                // Retry saved metadata later while still preparing the normal reading queue.
                true
            }

            var cursor: String? = null
            for (page in 0 until maxListPages) {
                currentCoroutineContext().ensureActive()
                if (!networkMonitor.online.value) return@safeReadCall false
                val payload = pullOfflinePage(session, saved = false, cursor = cursor)
                pulledArticles += payload.data
                if (!payload.hasMore || payload.cursor.isNullOrBlank()) break
                cursor = payload.cursor
            }

            val thumbnailPixels = imageRequestContext.resources.getDimensionPixelSize(R.dimen.article_thumbnail_size)
            prefetchThumbnailsToDisk(
                pulledArticles.map { it.heroImageUrl },
                thumbnailPixels,
                if (unmetered) OFFLINE_SYNC_UNMETERED_THUMBNAIL_LIMIT else OFFLINE_SYNC_METERED_THUMBNAIL_LIMIT,
            )

            // 3. Incrementally fetch missing full bodies with bounded HTTP/2 concurrency.
            val missingIds = account.commit(session) { localStore.articleIdsNeedingOfflineDetails(maxDetails) }
            val fetchedDetails = java.util.Collections.synchronizedList(mutableListOf<ArticleDetail>())
            val hitTransientFailure = AtomicBoolean(false)

            if (missingIds.isNotEmpty()) {
                val semaphore = Semaphore(detailConcurrency)
                val rawFetched = java.util.Collections.synchronizedList(mutableListOf<ArticleDetail>())
                coroutineScope {
                    missingIds.map { articleId ->
                        async {
                            if (!backgroundAllowed() || hitTransientFailure.get() || !networkMonitor.online.value) return@async
                            semaphore.withPermit {
                                currentCoroutineContext().ensureActive()
                                if (!backgroundAllowed() || hitTransientFailure.get() || !networkMonitor.online.value) return@withPermit
                                try {
                                    rawFetched += withRetry(session) {
                                        articleRemote.article(articleId, session = session)
                                    }
                                } catch (error: CancellationException) {
                                    throw error
                                } catch (error: HttpException) {
                                    if (isAuthenticationLost(error)) throw error
                                    // Skip deleted/inaccessible articles permanently; pause on 429/5xx.
                                    if (error.code() != 404 && error.code() != 403) {
                                        hitTransientFailure.set(true)
                                    }
                                } catch (_: Exception) {
                                    hitTransientFailure.set(true)
                                }
                            }
                        }
                    }.awaitAll()
                }
                if (rawFetched.isNotEmpty()) {
                    val persisted = account.commit(session) {
                        localStore.writeArticleDetails(rawFetched.toList()).also { storedList ->
                            synchronized(articleLoadsLock) {
                                storedList.forEach { staleArticleDetails.remove(it.id) }
                            }
                            storedList.forEach { stored ->
                                runtime.putCached("article:${stored.id}", ARTICLE_DETAIL_TTL_MS, stored)
                            }
                        }
                    }
                    fetchedDetails += persisted
                }
            }

            // 4. Stream inline article media and hero images to OfflineMediaCache (zero bitmap decode).
            if (networkMonitor.online.value) {
                val recentCached = if (fetchedDetails.size >= recentDetailsForMedia) {
                    emptyList()
                } else {
                    account.commit(session) {
                        localStore.recentArticleDetailsForMediaCache(recentDetailsForMedia)
                    }
                }
                val detailsForMedia = (fetchedDetails.toList() + recentCached)
                    .distinctBy { it.id }
                    .sortedByDescending { it.isSaved }
                val mediaUrls = detailsForMedia.flatMap { detail ->
                    extractArticleMediaUrls(
                        detail = detail,
                        maxUrlsPerArticle = if (unmetered) {
                            OFFLINE_SYNC_UNMETERED_MEDIA_PER_ARTICLE
                        } else {
                            OFFLINE_SYNC_METERED_MEDIA_PER_ARTICLE
                        },
                    )
                }
                offlineMediaCache.prefetchAll(
                    urls = mediaUrls,
                    maxConcurrency = mediaConcurrency,
                    maxAssetBytes = maxAssetBytes,
                    maxTotalDownloadBytes = maxMediaRunBytes,
                    maxDurationMs = maxMediaDurationMs,
                    allowed = ::backgroundAllowed,
                )
            }

            account.commit(session) { offlineSettings?.let { applyBudget(it) } }
            val completed = backgroundAllowed() && !savedPageFailed && networkMonitor.online.value && !hitTransientFailure.get()
            if (completed) {
                lastOfflineSyncCompletedAtMs.set(System.currentTimeMillis())
            }
            completed
        }
        when (result) {
            is AppResult.Success -> result.data
            is AppResult.Error -> false
        }
    }

    /** Missing saved bodies are durable work derived from Room, including after a process restart. */
    suspend fun downloadMissingSavedArticles(retryFailed: Boolean = false): Boolean {
        val result = safeReadCall { session ->
            runtime.requireNetwork()
            loadDownloads(session)
            if (!retryFailed && !backgroundAllowed()) return@safeReadCall offlineSettings?.downloadPolicy == "manual"
            var complete = true
            if (retryFailed) {
                // Manual download includes bookmarks made on other devices, even on cellular.
                var cursor: String? = null
                val seen = mutableSetOf<String>()
                try {
                    do {
                        val page = pullOfflinePage(session, saved = true, cursor = cursor, manual = true)
                        cursor = page.cursor?.takeIf { page.hasMore && it.isNotBlank() && seen.add(it) }
                    } while (cursor != null)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: IOException) {
                    complete = false
                } catch (e: HttpException) {
                    complete = e.code() in 400..499 && e.code() !in setOf(401, 408, 429)
                }
            }
            val missing = account.commit(session) { localStore.savedArticleIdsWithoutText(retryFailed) }
            for (id in missing) {
                currentCoroutineContext().ensureActive()
                if (!retryFailed && !backgroundAllowed()) return@safeReadCall false
                if (account.commit(session) { localStore.readArticleState(id).isSaved } != true) continue
                try {
                    var detail = fetchAndStoreArticle(id, session)
                    if (retryFailed && detail.isSaved && detail.contentStatus == "failed" &&
                        detail.contentHtml.isNullOrBlank() && detail.contentText.isNullOrBlank()
                    ) {
                        val result = articleRemote.enrichArticle(id, session = session)
                        if (result.success || result.reason == "already_enriched") {
                            detail = fetchAndStoreArticle(id, session)
                        }
                    }
                    if (detail.isSaved) {
                        account.commit(session) { cacheArticleImages(detail, manual = retryFailed) }
                        if (detail.contentHtml.isNullOrBlank() && detail.contentText.isNullOrBlank() &&
                            detail.contentStatus != "failed"
                        ) complete = false
                    }
                } catch (error: HttpException) {
                    // A deleted/inaccessible article cannot be downloaded. Transient failures retain work.
                    if (error.code() != 404 && error.code() != 403) throw error
                }
            }
            account.commit(session) { offlineSettings?.let { applyBudget(it) } }
            complete
        }
        return when (result) {
            is AppResult.Success -> result.data
            is AppResult.Error -> false
        }
    }

    private suspend fun drainPendingArticleStateMutations(session: ApiSession): Boolean {
        if (!networkMonitor.online.value) return false
        var consecutiveConflicts = 0
        while (true) {
            currentCoroutineContext().ensureActive()
            val read = account.commit(session) { localStore.firstPendingReadStateMutation() }
            val saved = account.commit(session) { localStore.firstPendingSavedStateMutation() }
            if (read == null && saved == null) return true
            try {
                if (saved == null || (read != null && read.updatedAt <= saved.updatedAt)) {
                    val mutation = requireNotNull(read)
                    if (mutation.mutationId.isBlank()) {
                        account.commit(session) { localStore.rebaseReadStateMutation(mutation, mutation.baseRevision ?: 0) }
                        continue
                    }
                    val response = withRetry(session) {
                        articleRemote.markRead(
                            articleId = mutation.articleId,
                            read = mutation.read,
                            source = mutation.source,
                            mutationId = mutation.mutationId,
                            baseRevision = mutation.baseRevision,
                            session = session,
                        )
                    }
                    if (response.conflict) {
                        account.commit(session) {
                            localStore.rebaseReadStateMutation(mutation, response.revision, response.read)
                            projectCachedArticleState(mutation.articleId)
                        }
                        if (++consecutiveConflicts >= MAX_OUTBOX_CONFLICTS) return false
                    } else {
                        consecutiveConflicts = 0
                        val authoritative = response.read ?: mutation.read
                        articleStateProjectionMutex.withLock {
                            account.commit(session) {
                                localStore.acknowledgeReadStateMutation(mutation, authoritative, response.revision)
                                projectCachedArticleState(mutation.articleId)
                            }
                        }
                    }
                } else {
                    val mutation = saved
                    val response = withRetry(session) {
                        articleRemote.setSaved(
                            articleId = mutation.articleId,
                            saved = mutation.saved,
                            mutationId = mutation.mutationId,
                            baseRevision = mutation.baseRevision,
                            session = session,
                        )
                    }
                    if (response.conflict) {
                        account.commit(session) {
                            localStore.rebaseSavedStateMutation(mutation, response.revision, response.saved)
                            projectCachedArticleState(mutation.articleId)
                        }
                        if (++consecutiveConflicts >= MAX_OUTBOX_CONFLICTS) return false
                    } else {
                        consecutiveConflicts = 0
                        val authoritative = response.saved ?: mutation.saved
                        articleStateProjectionMutex.withLock {
                            account.commit(session) {
                                localStore.acknowledgeSavedStateMutation(mutation, authoritative, response.revision)
                                projectCachedArticleState(mutation.articleId)
                            }
                        }
                    }
                }
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                account.requireCurrent(session)
                val status = (error as? HttpException)?.code()
                if (status == 401) {
                    if (sessionRefreshCoordinator.hasRecentRefreshRejection()) throw error
                    runtime.debugLog("Offline mutation flush paused until session refresh is available")
                    return false
                }
                if (status != null && !isRetriableMutationStatus(status)) {
                    if (read != null && (saved == null || read.updatedAt <= saved.updatedAt)) {
                        articleStateProjectionMutex.withLock {
                            account.commit(session) {
                                val rejected = localStore.discardReadStateMutation(read)
                                if (rejected != null) {
                                    projectCachedArticleState(read.articleId)
                                    readStateRejectionEvents.tryEmit(SessionEvent(session, ReadStateRejection(read.articleId, rejected.mutationId)))
                                }
                            }
                        }
                    } else if (saved != null) {
                        articleStateProjectionMutex.withLock {
                            account.commit(session) {
                                val rejected = localStore.discardSavedStateMutation(saved)
                                if (rejected != null) {
                                    projectCachedArticleState(saved.articleId)
                                    runtime.invalidateByPrefix("search")
                                    savedStateRejectionEvents.tryEmit(
                                        SessionEvent(session, SavedStateRejection(saved.articleId, rejected.effectiveState, rejected.mutationId)),
                                    )
                                }
                            }
                        }
                    }
                    consecutiveConflicts = 0
                    continue
                }
                runtime.debugLog(
                    "Offline mutation flush paused: ${error.message ?: error::class.java.simpleName}",
                )
                return false
            }
        }
    }

    private fun isRetriableMutationStatus(status: Int): Boolean =
        status == 408 || status == 425 || status == 429 || status >= 500

    private suspend fun fetchFeeds(categoryId: String?, session: ApiSession): List<FeedWithCounts> = feedReadMutex.withLock {
        while (true) {
            val revision = libraryMetadataRevision.get()
            val ticket = account.commit(session) { localStore.captureCountSnapshot() }
            val feeds = withRetry(session) { feedRemote.feeds(categoryId, session) }
            val accepted = account.commit(session) {
                if (revision != libraryMetadataRevision.get()) null else {
                    localStore.writeRemoteFeeds(feeds, ticket, merge = categoryId != null).also {
                        val key = "feeds:${categoryId.orEmpty()}"
                        val version = localStore.feedsSnapshotVersion()
                        runtime.putCached(key, FEEDS_TTL_MS, it)
                        libraryCacheKeyVersions[key] = version
                    }
                }
            }
            if (accepted != null) return accepted
        }
        @Suppress("UNREACHABLE_CODE")
        error("Feed snapshot loop exited")
    }

    private suspend fun cachedScopeFeedIds(feedId: String?, categoryId: String?, session: ApiSession): List<String> =
        if (feedId != null) listOf(feedId) else if (categoryId != null) {
            filterCachedFeeds(account.commit(session) { offlineReadStore.readFeeds() }, categoryId, session).map { it.id }
        } else emptyList()

    private suspend fun filterCachedFeeds(
        feeds: List<FeedWithCounts>,
        categoryId: String?,
        session: ApiSession,
    ): List<FeedWithCounts> {
        if (categoryId == null) return feeds
        val categoryIds = cachedCategoryScope(categoryId, session)
        return feeds.filter { it.categoryId in categoryIds }
    }

    private suspend fun cachedCategoryScope(categoryId: String, session: ApiSession): Set<String> {
        val flattened = buildList {
            fun append(categories: List<CategoryWithCounts>) {
                for (category in categories) {
                    add(category)
                    append(category.children.orEmpty())
                }
            }
            append(account.commit(session) { offlineReadStore.readCategories() })
        }
        val includedCategoryIds = mutableSetOf(categoryId)
        var changed: Boolean
        do {
            changed = false
            for (category in flattened) {
                if (
                    category.parentCategoryId in includedCategoryIds &&
                    includedCategoryIds.add(category.id)
                ) {
                    changed = true
                }
            }
        } while (changed)
        return includedCategoryIds
    }

    private data class SearchSnapshot(val payload: ApiListResponse<ArticleListItem>, val epoch: Long)

    private companion object {
        const val USER_TTL_MS = 30_000L
        const val CATEGORIES_TTL_MS = 60_000L
        const val FEEDS_TTL_MS = 60_000L

        // Reuse recent bodies without network work. Room retains older text for offline use.
        const val ARTICLE_DETAIL_TTL_MS = 5L * 60 * 1000
        const val SEARCH_TTL_MS = 30_000L
        const val PREFERENCES_TTL_MS = 60_000L
        const val AUTH_SESSIONS_TTL_MS = 15_000L
        const val ADMIN_SETTINGS_TTL_MS = 60_000L
        const val OPML_EXPORT_TTL_MS = 30_000L
        const val ARTICLE_IMAGE_PREFETCH_LIMIT = 5
        const val SAVED_ARTICLE_IMAGE_CACHE_LIMIT = 20
        const val MAX_MEMORY_CACHE_ENTRIES = 160
        const val ARTICLE_PAGE_SIZE = 30
        const val ARTICLE_PAGING_PREFETCH_DISTANCE = 8
        const val OFFLINE_SYNC_COOLDOWN_MS = 2L * 60 * 1000
        const val OFFLINE_SYNC_PAGE_SIZE = 50
        const val OFFLINE_SYNC_UNMETERED_LIST_PAGES = 2
        const val OFFLINE_SYNC_METERED_LIST_PAGES = 1
        const val OFFLINE_SYNC_UNMETERED_DETAILS = 40
        const val OFFLINE_SYNC_METERED_DETAILS = 20
        const val OFFLINE_SYNC_UNMETERED_CONCURRENCY = 6
        const val OFFLINE_SYNC_METERED_CONCURRENCY = 3
        const val OFFLINE_SYNC_UNMETERED_MEDIA_BYTES = 15L * 1024 * 1024
        const val OFFLINE_SYNC_METERED_MEDIA_BYTES = 4L * 1024 * 1024
        const val OFFLINE_SYNC_UNMETERED_MEDIA_MAX_MS = 15_000L
        const val OFFLINE_SYNC_METERED_MEDIA_MAX_MS = 8_000L
        const val OFFLINE_SYNC_UNMETERED_MEDIA_ARTICLES = 30
        const val OFFLINE_SYNC_METERED_MEDIA_ARTICLES = 15
        const val OFFLINE_SYNC_UNMETERED_MEDIA_PER_ARTICLE = 8
        const val OFFLINE_SYNC_METERED_MEDIA_PER_ARTICLE = 3
        const val OFFLINE_SYNC_UNMETERED_THUMBNAIL_LIMIT = 50
        const val OFFLINE_SYNC_METERED_THUMBNAIL_LIMIT = 25
        const val OFFLINE_SYNC_FAVICON_LIMIT = 100
        const val MAX_OUTBOX_CONFLICTS = 10
        const val AUTH_LOST_MESSAGE = "Authentication was lost. Please sign in again."
        const val SESSION_REFRESH_UNAVAILABLE_MESSAGE =
            "Session could not be refreshed. Please try again."
    }
}

private class AuthenticationLostException : IllegalStateException(
    "Authentication was lost. Please sign in again.",
)

private data class SessionEvent<out T>(val session: ApiSession, val value: T)
