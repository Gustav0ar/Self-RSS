package com.selffeed.android.data.local

import android.content.Context
import androidx.paging.PagingSource
import androidx.room.Room
import androidx.room.withTransaction
import com.selffeed.android.data.repository.BulkReadReconciliation
import com.selffeed.android.data.repository.LibraryCounts
import com.selffeed.android.data.repository.LocalArticleState
import com.selffeed.android.network.StatsResponse
import com.selffeed.android.data.applyCategoryOrder
import com.selffeed.android.data.ArticlePageQuery
import com.selffeed.android.data.remoteKey
import com.selffeed.android.network.CategoryOrderUpdate
import com.selffeed.android.network.ApiListResponse
import com.selffeed.android.network.ArticleStateSnapshot
import com.selffeed.android.network.ArticleDetail
import com.selffeed.android.network.ArticleListItem
import com.selffeed.android.network.toArticleListItem
import com.selffeed.android.network.CategoryWithCounts
import com.selffeed.android.network.FeedWithCounts
import com.selffeed.android.network.UserPreferences
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.UUID

/** Cached article detail together with its freshness check from a single local read. */
data class CachedArticleDetail(
    val detail: ArticleDetail,
    val isFresh: Boolean,
)

private data class ReadableTextEntry(
    val writtenAt: Long,
    val hasReadableText: Boolean,
)

private data class FtsMetaEntry(
    val title: String,
    val excerpt: String,
    val contentHash: Int,
    val contentLength: Int,
    val contentText: String,
)

private class ArticleTextSignal(
    val flow: MutableStateFlow<Long> = MutableStateFlow(0L),
    var refCount: Int = 0,
)

/**
 * Room-backed local source for offline reads and stale-while-revalidate flows.
 *
 * Categories and feeds are stored as typed rows so they can become the durable
 * source of truth for navigation and unread counts. Article queries use
 * Paging 3's typed query entries, while reader details retain complete
 * immutable documents for instant offline reopening.
 */
class LocalStore internal constructor(
    private val database: LocalDatabase,
    private val json: Json,
    private val processingDispatcher: CoroutineDispatcher = Dispatchers.Default,
) : OfflineReadStore {
    constructor(context: Context, json: Json, processingDispatcher: CoroutineDispatcher = Dispatchers.Default) : this(
        Room.databaseBuilder(context.applicationContext, LocalDatabase::class.java, DB_NAME)
            .addMigrations(*LOCAL_DATABASE_MIGRATIONS)
            .build(),
        json,
        processingDispatcher,
    )
    private val dao = database.localStoreDao()
    private val counts = LocalCountStore(dao, json) { feedDeltas ->
        LocalStoreBulkSql.bulkApplyFeedUnreadDeltas(database.openHelper.writableDatabase, feedDeltas)
    }

    private val categoryChildrenSerializer = ListSerializer(CategoryWithCounts.serializer())

    private fun encodeArticleDetail(detail: ArticleDetail): String =
        json.encodeToString(ArticleDetail.serializer(), detail)

    private fun decodeArticleDetail(raw: String): ArticleDetail? =
        runCatching { json.decodeFromString(ArticleDetail.serializer(), raw) }.getOrNull()

    private fun encodePreferences(preferences: UserPreferences): String =
        json.encodeToString(UserPreferences.serializer(), preferences)

    private fun decodePreferences(raw: String): UserPreferences? =
        runCatching { json.decodeFromString(UserPreferences.serializer(), raw) }.getOrNull()

    private fun encodeCategoryChildren(children: List<CategoryWithCounts>): String =
        json.encodeToString(categoryChildrenSerializer, children)

    private fun decodeCategoryChildren(raw: String): List<CategoryWithCounts>? =
        runCatching { json.decodeFromString(categoryChildrenSerializer, raw) }.getOrNull()

    // A freshness hint, not an event log. A slow observer must not hold a database/account commit open.
    private val _invalidations = MutableSharedFlow<String>(replay = 1, onBufferOverflow = BufferOverflow.DROP_OLDEST)
    val invalidations = _invalidations.asSharedFlow()
    private val invalidationSeq = AtomicLong(0)
    private val articleStateEpoch = AtomicLong(0)
    private val categoriesSnapshotVersion = AtomicLong(0)
    private val feedsSnapshotVersion = AtomicLong(0)
    private val mayHaveReadOverrides = AtomicBoolean(true)
    private val mayHavePendingReadMutations = AtomicBoolean(true)
    private val mayHavePendingSavedMutations = AtomicBoolean(true)
    @Volatile private var lastExpiredDetailSweepMs: Long = 0L
    private val readableTextCache = ConcurrentHashMap<String, ReadableTextEntry>()
    private val ftsMetaCache = ConcurrentHashMap<String, FtsMetaEntry>()
    private val articleTextSignalsLock = Any()
    private val articleTextSignals = HashMap<String, ArticleTextSignal>()
    // Accessed only inside Room transactions. A collector owns its references until cancellation cleanup.
    private val observedArticleReferences = mutableMapOf<String, Int>()

    private fun writableDb() = database.openHelper.writableDatabase

    private fun notifyArticleTextChanged(articleIds: Collection<String>) {
        if (articleIds.isEmpty()) return
        val targets = synchronized(articleTextSignalsLock) {
            articleIds.mapNotNull { articleTextSignals[it]?.flow }
        }
        for (target in targets) target.update { it + 1 }
    }

    private fun notifyAllArticleTextChanged() {
        val targets = synchronized(articleTextSignalsLock) {
            articleTextSignals.values.map { it.flow }
        }
        for (target in targets) target.update { it + 1 }
    }

    private suspend fun readPendingReadsByIdsFast(
        allIds: List<String>,
        out: MutableMap<String, PendingReadStateMutationEntity>,
    ) {
        if (!mayHavePendingReadMutations.get()) return
        if (!dao.hasPendingReadStateMutations()) {
            mayHavePendingReadMutations.set(false)
            return
        }
        allIds.chunked(SQL_BATCH_SIZE).forEach { batch ->
            dao.readPendingReadStateMutationsByIds(batch).forEach { out[it.articleId] = it }
        }
    }

    private suspend fun readPendingSavesByIdsFast(
        allIds: List<String>,
        out: MutableMap<String, PendingSavedStateMutationEntity>,
    ) {
        if (!mayHavePendingSavedMutations.get()) return
        if (!dao.hasPendingSavedStateMutations()) {
            mayHavePendingSavedMutations.set(false)
            return
        }
        allIds.chunked(SQL_BATCH_SIZE).forEach { batch ->
            dao.readPendingSavedStateMutationsByIds(batch).forEach { out[it.articleId] = it }
        }
    }

    /** Synchronous in-memory peek for UI initial state without hitting SQLite. */
    fun peekArticleTextAvailability(articleId: String): Boolean? {
        val cached = readableTextCache[articleId] ?: return null
        if (cached.writtenAt == ABSENT_DETAIL_STAMP) return false
        return if (System.currentTimeMillis() - cached.writtenAt <= MAX_ARTICLE_DETAIL_AGE_MS) {
            cached.hasReadableText
        } else {
            null
        }
    }

    val articleStateRetentionEpoch: Long get() = articleStateEpoch.get()

    /** Monotonic version incremented whenever cached categories or unread counts change. */
    fun categoriesSnapshotVersion(): Long = categoriesSnapshotVersion.get()

    /** Monotonic version incremented whenever cached feeds or unread counts change. */
    fun feedsSnapshotVersion(): Long = feedsSnapshotVersion.get()

    /** Monotonic version incremented whenever cached categories, feeds, or unread counts change. */
    fun librarySnapshotVersion(): Long = categoriesSnapshotVersion.get() + feedsSnapshotVersion.get()

    private fun bumpBothLibrarySnapshots() {
        categoriesSnapshotVersion.incrementAndGet()
        feedsSnapshotVersion.incrementAndGet()
    }

    /** Reject responses started before watermark eviction or explicit article-context invalidation. */
    suspend fun <T : Any> acceptArticleSnapshot(epoch: Long, block: suspend () -> T): T? =
        database.withTransaction {
            if (epoch != articleStateEpoch.get()) null else block()
        }

    suspend fun readOwner(): LocalOwnerEntity? = dao.readOwner()

    suspend fun captureCountSnapshot(): CountSnapshotTicket = counts.capture()

    suspend fun invalidateCountSnapshots() = database.withTransaction { counts.invalidateCountSnapshot() }

    suspend fun readStats(): StatsResponse? = database.withTransaction { counts.readStats() }

    fun observeLibraryCounts(): Flow<LibraryCounts> = database.invalidationTracker
        .createFlow(LocalTables.FEEDS, LocalTables.CATEGORIES, LocalTables.LOCAL_COUNT_STATE)
        .map {
            database.withTransaction {
                val categoryCounts = buildMap {
                    fun append(categories: List<CategoryWithCounts>) {
                        categories.forEach { category ->
                            put(category.id, category.unreadCount)
                            category.children?.let(::append)
                        }
                    }
                    append(readCategories())
                }
                val totals = dao.readCountState()
                LibraryCounts(
                    feedUnread = dao.readFeeds().associate { it.id to it.unreadCount.coerceAtLeast(0) },
                    categoryUnread = categoryCounts,
                    totalRead = totals?.totalRead?.coerceAtLeast(0),
                    totalUnread = totals?.totalUnread?.coerceAtLeast(0),
                )
            }
        }.distinctUntilChanged().flowOn(Dispatchers.IO)

    /** A durable generation coalesces local edits, delivery, and remote read hints without a polling loop. */
    fun observeCountRefreshRequests(): Flow<Unit> = flow {
        var initial = true
        database.invalidationTracker
            .createFlow(LocalTables.LOCAL_COUNT_STATE, LocalTables.PENDING_READ_STATE_MUTATIONS)
            .map { captureCountSnapshot() }.distinctUntilChanged().collect { ticket ->
                if (initial || !ticket.hadPendingReads) emit(Unit)
                initial = false
            }
    }.flowOn(Dispatchers.IO)

    suspend fun writeRemoteStats(stats: StatsResponse, ticket: CountSnapshotTicket) =
        database.withTransaction { counts.writeStats(stats, ticket) }

    /** Metadata remains fresh while existing count projections await settled read delivery. */
    suspend fun writeRemoteFeeds(feeds: List<FeedWithCounts>, ticket: CountSnapshotTicket, merge: Boolean = false): List<FeedWithCounts> =
        database.withTransaction {
            val previous = dao.readFeeds().associateBy { it.id }
            val acceptCounts = counts.mayAccept(ticket)
            val incoming = feeds.map { feed ->
                if (acceptCounts) feed else feed.copy(unreadCount = previous[feed.id]?.unreadCount ?: feed.unreadCount)
            }
            if (previous.isNotEmpty() || incoming.isNotEmpty()) {
                if (merge) mergeFeeds(incoming) else writeFeeds(incoming)
            }
            incoming.map { it.copy(unreadCount = it.unreadCount.coerceAtLeast(0)) }
        }

    suspend fun writeRemoteCategories(categories: List<CategoryWithCounts>, ticket: CountSnapshotTicket): List<CategoryWithCounts> =
        database.withTransaction {
            val existingCounts = mutableMapOf<String, Int>()
            fun remember(nodes: List<CategoryWithCounts>) {
                nodes.forEach { category ->
                    existingCounts[category.id] = category.unreadCount
                    category.children?.let(::remember)
                }
            }
            fun project(nodes: List<CategoryWithCounts>): List<CategoryWithCounts> = nodes.map { category ->
                category.copy(
                    unreadCount = existingCounts[category.id] ?: category.unreadCount,
                    children = category.children?.let(::project),
                )
            }
            val incoming = if (counts.mayAccept(ticket)) categories else {
                remember(dao.readCategories().map { it.toModel() })
                project(categories)
            }
            writeCategories(incoming)
            incoming.map { it.withVisibleCounts() }
        }

    /** Every emission is one owner-filtered transaction, including inputs larger than SQLite's bind limit. */
    fun observeArticleStates(articleIds: Set<String>, ownerId: String): Flow<Map<String, LocalArticleState>> {
        val observedIds = articleIds.toList()
        val batches = observedIds.chunked(100)
        if (batches.isEmpty()) return flowOf(emptyMap())
        return flow {
            var registered = false
            try {
                database.withTransaction {
                    observedIds.forEach { id ->
                        observedArticleReferences[id] = (observedArticleReferences[id] ?: 0) + 1
                    }
                    registered = true
                }
                emitAll(database.invalidationTracker.createFlow(
                    LocalTables.ARTICLE_STATE_REVISIONS, LocalTables.PENDING_READ_STATE_MUTATIONS,
                    LocalTables.PENDING_SAVED_STATE_MUTATIONS, LocalTables.ARTICLES, LocalTables.CURRENT_LOCAL_OWNER,
                ).map {
                    database.withTransaction {
                        buildMap {
                            batches.forEach { ids ->
                                dao.readObservedArticleStates(ids, ownerId).forEach { put(it.articleId, it.state) }
                            }
                        }
                    }
                }.distinctUntilChanged())
            } finally {
                if (registered) withContext(NonCancellable) {
                    database.withTransaction {
                        val releasedIds = mutableListOf<String>()
                        observedIds.forEach { id ->
                            val remaining = observedArticleReferences.getValue(id) - 1
                            if (remaining == 0) {
                                observedArticleReferences.remove(id)
                                releasedIds += id
                            } else observedArticleReferences[id] = remaining
                        }
                        // A serial observer replacement releases before it registers again. Treat
                        // that release as recent use so its unchanged state enters the bounded grace set.
                        releasedIds.chunked(100).forEach { ids ->
                            val states = dao.readArticleStateRevisions(ids)
                            if (states.isNotEmpty()) dao.upsertArticleStateRevisions(states)
                        }
                        pruneArticleStateHistory()
                    }
                }
            }
        }.flowOn(Dispatchers.IO)
    }

    /** Merge one validated network batch atomically; pending choices remain the visible values. */
    suspend fun reconcileArticleStates(states: List<ArticleStateSnapshot>): Set<String> {
        if (states.isEmpty()) return emptySet()
        return database.withTransaction {
            val allIds = states.map { it.id }.distinct()
            val revisionsById = mutableMapOf<String, ArticleStateRevisionEntity>()
            val pendingReadsById = mutableMapOf<String, PendingReadStateMutationEntity>()
            val pendingSavesById = mutableMapOf<String, PendingSavedStateMutationEntity>()
            allIds.chunked(SQL_BATCH_SIZE).forEach { batch ->
                dao.readArticleStateRevisions(batch).forEach { revisionsById[it.articleId] = it }
            }
            readPendingReadsByIdsFast(allIds, pendingReadsById)
            readPendingSavesByIdsFast(allIds, pendingSavesById)
            val missingIds = allIds.filter { it !in revisionsById }
            val existingArticlesById = mutableMapOf<String, ArticleEntity>()
            val recoveredDetailsById = mutableMapOf<String, ArticleDetail>()
            if (missingIds.isNotEmpty()) {
                missingIds.chunked(SQL_BATCH_SIZE).forEach { batch ->
                    dao.readArticlesByIds(batch).forEach { existingArticlesById[it.id] = it }
                }
                val needDetailIds = missingIds.filter { id ->
                    id !in existingArticlesById && (id !in pendingReadsById || id !in pendingSavesById)
                }
                if (needDetailIds.isNotEmpty()) {
                    needDetailIds.chunked(SQL_BATCH_SIZE).forEach { batch ->
                        dao.readArticleDetailsByIds(batch).forEach { entity ->
                            decodeDetail(entity)?.let { recoveredDetailsById[entity.id] = it }
                        }
                    }
                }
            }

            var createdState = false
            var removedSave = false
            var confirmedReadChanged = false
            val changedIds = mutableSetOf<String>()
            val dirtyRevisions = mutableSetOf<String>()
            val dirtyPendingReads = mutableSetOf<String>()
            val dirtyPendingSaves = mutableSetOf<String>()
            val readTrueIds = mutableListOf<String>()
            val readFalseIds = mutableListOf<String>()
            val savedTrueIds = mutableListOf<String>()
            val savedFalseIds = mutableListOf<String>()
            val overridesToUpsert = mutableMapOf<String, Boolean>()
            val overridesToDelete = mutableSetOf<String>()
            val detailReadPatches = mutableMapOf<String, Pair<Boolean, Int?>>()
            val detailSavedPatches = mutableMapOf<String, Pair<Boolean, Int?>>()

            for (snapshot in states) {
                val id = snapshot.id
                var state = revisionsById[id]
                if (state == null) {
                    val pendingRead = pendingReadsById[id]
                    val pendingSave = pendingSavesById[id]
                    val article = existingArticlesById[id]
                    val detail = recoveredDetailsById[id]
                    state = ArticleStateRevisionEntity(
                        articleId = id,
                        readRevision = null,
                        savedRevision = null,
                        confirmedReadState = if (pendingRead != null) pendingRead.previousState else article?.isRead ?: detail?.isRead,
                        confirmedSavedState = if (pendingSave != null) pendingSave.previousState else article?.isSaved ?: detail?.isSaved,
                        lastReadMutationId = pendingRead?.mutationId,
                        lastSavedMutationId = pendingSave?.mutationId,
                        articleFeedId = article?.feedId ?: detail?.feedId,
                    )
                    revisionsById[id] = state
                    dirtyRevisions += id
                    createdState = true
                }
                val read = ConfirmedArticleState(state.confirmedReadState, state.readRevision)
                val nextRead = read.merge(snapshot.isRead, snapshot.readRevision)
                if (nextRead != read) {
                    confirmedReadChanged = true
                    state = state.copy(readRevision = nextRead.revision, confirmedReadState = nextRead.value)
                    revisionsById[id] = state
                    dirtyRevisions += id
                    val pending = pendingReadsById[id]
                    if (pending != null && pending.previousState != nextRead.value) {
                        pendingReadsById[id] = pending.copy(previousState = nextRead.value)
                        dirtyPendingReads += id
                    }
                    val visible = pending?.read ?: nextRead.value
                    if (visible != null) {
                        if (visible) readTrueIds += id else readFalseIds += id
                        detailReadPatches[id] = visible to nextRead.revision
                    }
                    if (pending != null) {
                        overridesToUpsert[id] = pending.read
                        overridesToDelete.remove(id)
                    } else {
                        overridesToUpsert.remove(id)
                        overridesToDelete += id
                    }
                    changedIds += id
                }
                val saved = ConfirmedArticleState(state.confirmedSavedState, state.savedRevision)
                val nextSaved = saved.merge(snapshot.isSaved, snapshot.savedRevision)
                if (nextSaved != saved) {
                    state = state.copy(savedRevision = nextSaved.revision, confirmedSavedState = nextSaved.value)
                    revisionsById[id] = state
                    dirtyRevisions += id
                    val pending = pendingSavesById[id]
                    if (pending != null && pending.previousState != nextSaved.value) {
                        pendingSavesById[id] = pending.copy(previousState = nextSaved.value)
                        dirtyPendingSaves += id
                    }
                    val visible = pending?.saved ?: nextSaved.value
                    if (visible != null) {
                        if (visible) savedTrueIds += id else savedFalseIds += id
                        detailSavedPatches[id] = visible to nextSaved.revision
                    }
                    if (!snapshot.isSaved) removedSave = true
                    changedIds += id
                }
            }

            if (confirmedReadChanged) {
                counts.invalidateCountSnapshot()
                bumpBothLibrarySnapshots()
            }
            if (dirtyRevisions.isNotEmpty()) {
                LocalStoreBulkSql.bulkUpsertArticleStateRevisions(
                    writableDb(),
                    dirtyRevisions.map { revisionsById.getValue(it) },
                )
            }
            if (dirtyPendingReads.isNotEmpty()) {
                mayHavePendingReadMutations.set(true)
                LocalStoreBulkSql.bulkUpsertPendingReadStateMutations(
                    writableDb(),
                    dirtyPendingReads.map { pendingReadsById.getValue(it) },
                )
            }
            if (dirtyPendingSaves.isNotEmpty()) {
                mayHavePendingSavedMutations.set(true)
                LocalStoreBulkSql.bulkUpsertPendingSavedStateMutations(
                    writableDb(),
                    dirtyPendingSaves.map { pendingSavesById.getValue(it) },
                )
            }
            if (readTrueIds.isNotEmpty()) {
                readTrueIds.distinct().chunked(SQL_BATCH_SIZE).forEach { dao.updateArticlesReadState(it, true) }
            }
            if (readFalseIds.isNotEmpty()) {
                readFalseIds.distinct().chunked(SQL_BATCH_SIZE).forEach { dao.updateArticlesReadState(it, false) }
            }
            if (savedTrueIds.isNotEmpty()) {
                savedTrueIds.distinct().chunked(SQL_BATCH_SIZE).forEach { dao.updateArticlesSavedState(it, true) }
            }
            if (savedFalseIds.isNotEmpty()) {
                savedFalseIds.distinct().chunked(SQL_BATCH_SIZE).forEach { dao.updateArticlesSavedState(it, false) }
            }
            if (overridesToUpsert.isNotEmpty()) {
                val now = System.currentTimeMillis()
                mayHaveReadOverrides.set(true)
                LocalStoreBulkSql.bulkUpsertArticleReadOverrides(
                    writableDb(),
                    overridesToUpsert.map { (id, r) -> ArticleReadOverrideEntity(id, r, now) },
                )
            }
            if (overridesToDelete.isNotEmpty() && mayHaveReadOverrides.get()) {
                overridesToDelete.chunked(SQL_BATCH_SIZE).forEach { dao.deleteArticleReadOverrides(it) }
            }
            patchCachedDetailsBatch(detailReadPatches, detailSavedPatches, recoveredDetailsById)
            if (removedSave) pruneOrphanArticlesAndSearch()
            if (createdState || removedSave) pruneArticleStateHistory()
            changedIds
        }
    }

    suspend fun readArticleState(articleId: String): LocalArticleState =
        database.withTransaction {
            val state = dao.readArticleStateRevision(articleId) ?: recoverArticleState(articleId)
            val read = dao.readPendingReadStateMutation(articleId)
            val saved = dao.readPendingSavedStateMutation(articleId)
            LocalArticleState(
                read?.read ?: state.confirmedReadState,
                saved?.saved ?: state.confirmedSavedState,
                read?.mutationId,
                saved?.mutationId,
                state.lastReadMutationId,
                state.lastSavedMutationId,
                state.readRevision,
                state.savedRevision,
            )
        }

    /**
     * Adopts an existing snapshot without deleting data, or archives the previous
     * owner's queued intent and replaces the active snapshot in one transaction.
     * The repository must serialize this with all account-scoped commits.
     */
    suspend fun switchOwner(next: LocalOwnerEntity): Boolean {
        require(next.key == "current" && next.ownerId.isNotBlank() && next.apiBaseUrl.isNotBlank())
        val replaced = database.withTransaction {
            val previous = dao.readOwner()
            if (previous?.ownerId == next.ownerId) {
                require(previous.apiBaseUrl == next.apiBaseUrl) { "Owner cannot change server" }
                require(previous.userId == null || next.userId == null || previous.userId == next.userId) {
                    "Owner cannot change authenticated user"
                }
                if (previous.userId == null && next.userId != null) dao.upsertOwner(next)
                return@withTransaction false
            }
            check(!dao.hasArchivedOwner(next.ownerId)) { "Archived owner cannot become active again" }
            if (previous != null) {
                dao.archiveReadStateMutations(previous.ownerId, previous.apiBaseUrl, previous.userId)
                dao.archiveSavedStateMutations(previous.ownerId, previous.apiBaseUrl, previous.userId)
                clearActiveSnapshot()
            }
            dao.upsertOwner(next)
            previous != null
        }
        if (replaced) {
            bumpBothLibrarySnapshots()
            mayHaveReadOverrides.set(true)
            mayHavePendingReadMutations.set(true)
            mayHavePendingSavedMutations.set(true)
            lastExpiredDetailSweepMs = 0L
            ftsMetaCache.clear()
            notifyInvalidation("all")
        }
        return replaced
    }

    override suspend fun writeCategories(categories: List<CategoryWithCounts>) {
        database.withTransaction {
            dao.clearCategories()
            if (categories.isNotEmpty()) {
                dao.upsertCategories(categories.mapIndexed { index, category -> category.toEntity(index) })
            }
        }
        categoriesSnapshotVersion.incrementAndGet()
        notifyInvalidation(TABLE_CATEGORIES)
    }

    override suspend fun readCategories(): List<CategoryWithCounts> = withContext(processingDispatcher) {
        dao.readCategories().map { it.toModel().withVisibleCounts() }
    }

    suspend fun reorderCategories(updates: List<CategoryOrderUpdate>) = database.withTransaction {
        writeCategories(applyCategoryOrder(dao.readCategories().map { it.toModel() }, updates))
    }

    private fun CategoryWithCounts.withVisibleCounts(): CategoryWithCounts = copy(
        unreadCount = unreadCount.coerceAtLeast(0), children = children?.map { it.withVisibleCounts() },
    )

    override suspend fun writeFeeds(feeds: List<FeedWithCounts>) {
        database.withTransaction {
            dao.clearFeeds()
            if (feeds.isNotEmpty()) {
                dao.upsertFeeds(feeds.mapIndexed { index, feed -> feed.toEntity(index) })
            }
        }
        feedsSnapshotVersion.incrementAndGet()
        notifyInvalidation(TABLE_FEEDS)
    }

    override suspend fun readFeeds(): List<FeedWithCounts> =
        dao.readFeeds().map { it.toModel().copy(unreadCount = it.unreadCount.coerceAtLeast(0)) }

    override suspend fun mergeFeeds(feeds: List<FeedWithCounts>) {
        if (feeds.isEmpty()) return
        val replacements = feeds.associateBy(FeedWithCounts::id)
        val existing = dao.readFeeds().map { it.toModel() }
        writeFeeds(buildList {
            existing.forEach { add(replacements[it.id] ?: it) }
            feeds.filterNot { incoming -> existing.any { it.id == incoming.id } }.forEach(::add)
        })
    }

    /** Apply an accepted deletion without discarding offline bodies or queued article choices. */
    suspend fun removeFeedMetadata(feedId: String) {
        database.withTransaction {
            dao.readFeed(feedId)?.let { deleted ->
                val roots = dao.readCategories().map { it.toModel() }
                val ancestorIds = mutableSetOf<String>()
                fun findPath(category: CategoryWithCounts, ancestors: Set<String>) {
                    val path = ancestors + category.id
                    if (category.id == deleted.categoryId) ancestorIds.addAll(path)
                    category.children?.forEach { findPath(it, path) }
                }
                roots.forEach { findPath(it, emptySet()) }
                fun adjust(category: CategoryWithCounts): CategoryWithCounts = category.copy(
                    feedCount = if (category.id in ancestorIds) (category.feedCount - 1).coerceAtLeast(0) else category.feedCount,
                    // Raw signed baselines include pending choices. Clamping before subtraction loses their scope.
                    unreadCount = category.unreadCount - if (category.id in ancestorIds) deleted.unreadCount else 0,
                    children = category.children?.map(::adjust),
                )
                dao.deleteFeed(feedId)
                if (roots.isNotEmpty()) dao.upsertCategories(roots.mapIndexed { index, root -> adjust(root).toEntity(index) })
            }
            counts.forgetFeedScope(feedId)
            counts.invalidateCountSnapshot()
        }
        bumpBothLibrarySnapshots()
        notifyInvalidation(TABLE_FEEDS)
        notifyInvalidation(TABLE_CATEGORIES)
    }

    /** The server accepts only empty leaf-category deletion. Preserve every other cached branch. */
    suspend fun removeCategoryMetadata(categoryId: String) {
        database.withTransaction {
            fun remove(categories: List<CategoryWithCounts>): List<CategoryWithCounts> = categories
                .filterNot { it.id == categoryId }
                .map { category -> category.copy(children = category.children?.let(::remove)) }
            writeCategories(remove(dao.readCategories().map { it.toModel() }))
            counts.invalidateCountSnapshot()
        }
    }

    fun articlePagingSource(queryKey: String, ownerId: String?): PagingSource<Int, ArticleListItem> =
        AnchoredArticlePagingSource(dao.articlePagingSource(queryKey, ownerId))

    fun savedArticlePagingSource(
        ownerId: String?,
        unreadOnly: Boolean = false,
        oldest: Boolean = false,
        queryKey: String? = null,
    ): PagingSource<Int, ArticleListItem> =
        AnchoredArticlePagingSource(dao.savedArticlePagingSource(ownerId, unreadOnly, oldest, queryKey))

    /** Build an offline view from known metadata without claiming a fresh server snapshot. */
    suspend fun writeOfflineArticleQuery(query: ArticlePageQuery, feedIds: List<String>) = database.withTransaction {
        val ids = dao.cachedArticleIds(
            feedIds, query.feedId == null && query.categoryId == null,
            query.unreadOnly, query.savedOnly, query.sort == "oldest",
        )
        val key = query.remoteKey()
        dao.clearArticleQueryEntries(key)
        LocalStoreBulkSql.bulkUpsertArticleQueryEntries(
            writableDb(),
            ids.mapIndexed { index, id -> ArticleQueryEntryEntity(key, id, index) },
        )
        dao.upsertArticleRemoteKey(ArticleRemoteKeyEntity(key, nextCursor = null, endReached = true, updatedAt = 0))
    }

    suspend fun savedArticlesMissingFromQuery(queryKey: String, unreadOnly: Boolean = false): List<SavedArticleSnapshot> =
        dao.savedArticlesMissingFromQuery(queryKey, unreadOnly)

    /** Applies a confirmed remote removal only while the captured local intent is unchanged. */
    suspend fun clearSavedStateIfUnchanged(snapshot: SavedArticleSnapshot): Boolean {
        val removed = database.withTransaction {
            val articleId = snapshot.articleId
            if (dao.readPendingSavedStateMutation(articleId) != null ||
                dao.readArticleStateRevision(articleId)?.savedRevision != snapshot.savedRevision ||
                dao.readArticle(articleId)?.isSaved != true
            ) return@withTransaction false

            // A 404 proves absence only while the captured state and intent remain unchanged.
            val state = stateRecord(articleId)
            dao.upsertArticleStateRevision(state.copy(confirmedSavedState = null))
            dao.updateArticleSavedState(articleId, false)
            dao.readArticleDetail(articleId)?.let { entity ->
                decodeArticleDetail(entity.payloadJson)?.let { detail ->
                    dao.upsertArticleDetail(
                        entity.withPayload(encodeArticleDetail(detail.copy(isSaved = false))),
                    )
                }
            }
            pruneOrphanArticlesAndSearch()
            pruneArticleStateHistory()
            true
        }
        if (removed) notifyInvalidation(TABLE_ARTICLES)
        return removed
    }

    suspend fun readArticleRemoteKey(queryKey: String): ArticleRemoteKeyEntity? =
        dao.readArticleRemoteKey(queryKey)

    suspend fun savedBackfillCursor(): String? = dao.readArticleRemoteKey(SAVED_BACKFILL_KEY)?.nextCursor

    suspend fun rememberSavedBackfill(cursor: String?) {
        if (cursor == null) dao.clearArticleRemoteKey(SAVED_BACKFILL_KEY)
        else dao.upsertArticleRemoteKey(
            ArticleRemoteKeyEntity(SAVED_BACKFILL_KEY, cursor, endReached = false, updatedAt = System.currentTimeMillis()),
        )
    }

    suspend fun writeArticleRemotePage(
        queryKey: String,
        payload: ApiListResponse<ArticleListItem>,
        clearExisting: Boolean,
    ): List<ArticleListItem> {
        val articles = database.withTransaction {
            val existingArticlesById = mutableMapOf<String, ArticleEntity>()
            val incomingIds = payload.data.map { it.id }
            if (incomingIds.isNotEmpty()) {
                incomingIds.distinct().chunked(SQL_BATCH_SIZE).forEach { batch ->
                    dao.readArticlesByIds(batch).forEach { existingArticlesById[it.id] = it }
                }
            }
            val (effective, createdState) = mergeArticleSnapshotsInternal(
                articles = payload.data,
                preloadedArticlesById = existingArticlesById,
                skipArticleRowUpdates = true,
            )
            val queryEntriesUnchanged = clearExisting && dao.readArticleQueryEntryIds(queryKey) == incomingIds
            if (clearExisting && !queryEntriesUnchanged) {
                dao.clearArticleQueryEntries(queryKey)
            }
            if (payload.data.isNotEmpty()) {
                val entities = effective.map { it.toEntity() }
                val changedEntities = entities.filter { existingArticlesById[it.id] != it }
                if (changedEntities.isNotEmpty()) {
                    LocalStoreBulkSql.bulkUpsertArticles(writableDb(), changedEntities)
                    indexArticleMetadata(changedEntities)
                }
                if (!queryEntriesUnchanged) {
                    val startPosition = if (clearExisting) 0 else dao.maxArticleQueryPosition(queryKey) + 1
                    LocalStoreBulkSql.bulkUpsertArticleQueryEntries(
                        writableDb(),
                        payload.data.mapIndexed { index, article ->
                            ArticleQueryEntryEntity(
                                queryKey = queryKey,
                                articleId = article.id,
                                position = startPosition + index,
                            )
                        },
                    )
                }
            }
            dao.upsertArticleRemoteKey(
                ArticleRemoteKeyEntity(
                    queryKey = queryKey,
                    nextCursor = payload.cursor,
                    endReached = !payload.hasMore || payload.cursor.isNullOrBlank(),
                    updatedAt = System.currentTimeMillis(),
                ),
            )
            var prunedArticles = false
            if (!queryEntriesUnchanged) {
                if (dao.pruneArticleRemoteKeys(MAX_CACHED_ARTICLE_QUERIES) > 0) {
                    dao.pruneArticleQueryEntries()
                }
                prunedArticles = pruneOrphanArticlesAndSearch()
            }
            if (createdState || prunedArticles) {
                pruneArticleStateHistory()
            }
            effective
        }
        notifyInvalidation(TABLE_ARTICLES)
        return articles
    }

    /** Accept server snapshots without adding search results to a paged query. */
    suspend fun reconcileArticleSnapshots(articles: List<ArticleListItem>): List<ArticleListItem> =
        database.withTransaction {
            val (projected, createdState) = mergeArticleSnapshotsInternal(articles)
            if (createdState) pruneArticleStateHistory()
            projected
        }

    /**
     * Persists article list metadata during background offline sync so Room's
     * offline query builder and detail prefetcher see all synced feeds without
     * disrupting active Paging query windows.
     */
    suspend fun upsertOfflineArticles(articles: List<ArticleListItem>): List<ArticleListItem> {
        if (articles.isEmpty()) return emptyList()
        val effective = database.withTransaction {
            val existingArticlesById = mutableMapOf<String, ArticleEntity>()
            articles.map { it.id }.distinct().chunked(SQL_BATCH_SIZE).forEach { batch ->
                dao.readArticlesByIds(batch).forEach { existingArticlesById[it.id] = it }
            }
            val (merged, createdState) = mergeArticleSnapshotsInternal(
                articles = articles,
                preloadedArticlesById = existingArticlesById,
                skipArticleRowUpdates = true,
            )
            val entities = merged.map { it.toEntity() }
            val changedEntities = entities.filter { existingArticlesById[it.id] != it }
            if (changedEntities.isNotEmpty()) {
                LocalStoreBulkSql.bulkUpsertArticles(writableDb(), changedEntities)
                indexArticleMetadata(changedEntities)
            }
            if (createdState) pruneArticleStateHistory()
            merged
        }
        notifyInvalidation(TABLE_ARTICLES)
        return effective
    }

    private suspend fun mergeArticleSnapshotsInternal(
        articles: List<ArticleListItem>,
        preloadedArticlesById: Map<String, ArticleEntity>? = null,
        skipArticleRowUpdates: Boolean = false,
    ): Pair<List<ArticleListItem>, Boolean> {
        if (articles.isEmpty()) return emptyList<ArticleListItem>() to false
        val allIds = articles.map { it.id }.distinct()
        val revisionsById = mutableMapOf<String, ArticleStateRevisionEntity>()
        val pendingReadsById = mutableMapOf<String, PendingReadStateMutationEntity>()
        val pendingSavesById = mutableMapOf<String, PendingSavedStateMutationEntity>()
        allIds.chunked(SQL_BATCH_SIZE).forEach { batch ->
            dao.readArticleStateRevisions(batch).forEach { revisionsById[it.articleId] = it }
        }
        readPendingReadsByIdsFast(allIds, pendingReadsById)
        readPendingSavesByIdsFast(allIds, pendingSavesById)
        val missingIds = allIds.filter { it !in revisionsById }
        val existingArticlesById = mutableMapOf<String, ArticleEntity>()
        val recoveredDetailsById = mutableMapOf<String, ArticleDetail>()
        if (missingIds.isNotEmpty()) {
            if (preloadedArticlesById != null) {
                missingIds.forEach { id -> preloadedArticlesById[id]?.let { existingArticlesById[id] = it } }
            } else {
                missingIds.chunked(SQL_BATCH_SIZE).forEach { batch ->
                    dao.readArticlesByIds(batch).forEach { existingArticlesById[it.id] = it }
                }
            }
            val needDetailIds = missingIds.filter { id ->
                id !in existingArticlesById && (id !in pendingReadsById || id !in pendingSavesById)
            }
            if (needDetailIds.isNotEmpty()) {
                needDetailIds.chunked(SQL_BATCH_SIZE).forEach { batch ->
                    dao.readArticleDetailsByIds(batch).forEach { entity ->
                        decodeDetail(entity)?.let { recoveredDetailsById[entity.id] = it }
                    }
                }
            }
        }

        var createdState = false
        var confirmedReadChanged = false
        val dirtyRevisions = mutableSetOf<String>()
        val dirtyPendingReads = mutableSetOf<String>()
        val dirtyPendingSaves = mutableSetOf<String>()
        val readTrueIds = mutableListOf<String>()
        val readFalseIds = mutableListOf<String>()
        val savedTrueIds = mutableListOf<String>()
        val savedFalseIds = mutableListOf<String>()
        val overridesToUpsert = mutableMapOf<String, Boolean>()
        val overridesToDelete = mutableSetOf<String>()
        val detailReadPatches = mutableMapOf<String, Pair<Boolean, Int?>>()
        val detailSavedPatches = mutableMapOf<String, Pair<Boolean, Int?>>()

        val projected = ArrayList<ArticleListItem>(articles.size)
        for (article in articles) {
            val id = article.id
            var state = revisionsById[id]
            if (state == null) {
                val pendingRead = pendingReadsById[id]
                val pendingSave = pendingSavesById[id]
                val existingArticle = existingArticlesById[id]
                val detail = recoveredDetailsById[id]
                state = ArticleStateRevisionEntity(
                    articleId = id,
                    readRevision = null,
                    savedRevision = null,
                    confirmedReadState = if (pendingRead != null) pendingRead.previousState else existingArticle?.isRead ?: detail?.isRead,
                    confirmedSavedState = if (pendingSave != null) pendingSave.previousState else existingArticle?.isSaved ?: detail?.isSaved,
                    lastReadMutationId = pendingRead?.mutationId,
                    lastSavedMutationId = pendingSave?.mutationId,
                    articleFeedId = existingArticle?.feedId ?: detail?.feedId,
                )
                revisionsById[id] = state
                dirtyRevisions += id
                createdState = true
            }
            if (state.articleFeedId != article.feedId) {
                state = state.copy(articleFeedId = article.feedId)
                revisionsById[id] = state
                dirtyRevisions += id
            }
            val read = ConfirmedArticleState(state.confirmedReadState, state.readRevision)
            val nextRead = read.merge(article.isRead, article.readRevision)
            // Repeated and stale metadata pages must not traverse full reader bodies.
            if (nextRead != read) {
                confirmedReadChanged = true
                state = state.copy(readRevision = nextRead.revision, confirmedReadState = nextRead.value)
                revisionsById[id] = state
                dirtyRevisions += id
                val pending = pendingReadsById[id]
                if (pending != null && pending.previousState != nextRead.value) {
                    pendingReadsById[id] = pending.copy(previousState = nextRead.value)
                    dirtyPendingReads += id
                }
                val visible = pending?.read ?: nextRead.value
                if (visible != null) {
                    if (!skipArticleRowUpdates) {
                        if (visible) readTrueIds += id else readFalseIds += id
                    }
                    detailReadPatches[id] = visible to nextRead.revision
                }
                if (pending != null) {
                    overridesToUpsert[id] = pending.read
                    overridesToDelete.remove(id)
                } else {
                    overridesToUpsert.remove(id)
                    overridesToDelete += id
                }
            }
            val saved = ConfirmedArticleState(state.confirmedSavedState, state.savedRevision)
            val nextSaved = saved.merge(article.isSaved, article.savedRevision)
            if (nextSaved != saved) {
                state = state.copy(savedRevision = nextSaved.revision, confirmedSavedState = nextSaved.value)
                revisionsById[id] = state
                dirtyRevisions += id
                val pending = pendingSavesById[id]
                if (pending != null && pending.previousState != nextSaved.value) {
                    pendingSavesById[id] = pending.copy(previousState = nextSaved.value)
                    dirtyPendingSaves += id
                }
                val visible = pending?.saved ?: nextSaved.value
                if (visible != null) {
                    if (!skipArticleRowUpdates) {
                        if (visible) savedTrueIds += id else savedFalseIds += id
                    }
                    detailSavedPatches[id] = visible to nextSaved.revision
                }
            }
            val pendingRead = pendingReadsById[id]
            val pendingSave = pendingSavesById[id]
            projected += article.copy(
                isRead = pendingRead?.read ?: state.confirmedReadState ?: article.isRead,
                isSaved = pendingSave?.saved ?: state.confirmedSavedState ?: article.isSaved,
                readRevision = if (state.confirmedReadState != null) state.readRevision else article.readRevision,
                savedRevision = if (state.confirmedSavedState != null) state.savedRevision else article.savedRevision,
            )
        }

        if (confirmedReadChanged) {
            counts.invalidateCountSnapshot()
            bumpBothLibrarySnapshots()
        }
        if (dirtyRevisions.isNotEmpty()) {
            LocalStoreBulkSql.bulkUpsertArticleStateRevisions(
                writableDb(),
                dirtyRevisions.map { revisionsById.getValue(it) },
            )
        }
        if (dirtyPendingReads.isNotEmpty()) {
            mayHavePendingReadMutations.set(true)
            LocalStoreBulkSql.bulkUpsertPendingReadStateMutations(
                writableDb(),
                dirtyPendingReads.map { pendingReadsById.getValue(it) },
            )
        }
        if (dirtyPendingSaves.isNotEmpty()) {
            mayHavePendingSavedMutations.set(true)
            LocalStoreBulkSql.bulkUpsertPendingSavedStateMutations(
                writableDb(),
                dirtyPendingSaves.map { pendingSavesById.getValue(it) },
            )
        }
        if (readTrueIds.isNotEmpty()) {
            readTrueIds.distinct().chunked(SQL_BATCH_SIZE).forEach { dao.updateArticlesReadState(it, true) }
        }
        if (readFalseIds.isNotEmpty()) {
            readFalseIds.distinct().chunked(SQL_BATCH_SIZE).forEach { dao.updateArticlesReadState(it, false) }
        }
        if (savedTrueIds.isNotEmpty()) {
            savedTrueIds.distinct().chunked(SQL_BATCH_SIZE).forEach { dao.updateArticlesSavedState(it, true) }
        }
        if (savedFalseIds.isNotEmpty()) {
            savedFalseIds.distinct().chunked(SQL_BATCH_SIZE).forEach { dao.updateArticlesSavedState(it, false) }
        }
        if (overridesToUpsert.isNotEmpty()) {
            val now = System.currentTimeMillis()
            mayHaveReadOverrides.set(true)
            LocalStoreBulkSql.bulkUpsertArticleReadOverrides(
                writableDb(),
                overridesToUpsert.map { (id, r) -> ArticleReadOverrideEntity(id, r, now) },
            )
        }
        if (overridesToDelete.isNotEmpty() && mayHaveReadOverrides.get()) {
            overridesToDelete.chunked(SQL_BATCH_SIZE).forEach { dao.deleteArticleReadOverrides(it) }
        }
        patchCachedDetailsBatch(detailReadPatches, detailSavedPatches, recoveredDetailsById)
        return projected to createdState
    }

    private suspend fun patchCachedDetailsBatch(
        readPatches: Map<String, Pair<Boolean, Int?>>,
        savedPatches: Map<String, Pair<Boolean, Int?>>,
        preDecodedById: Map<String, ArticleDetail> = emptyMap(),
    ) {
        if (readPatches.isEmpty() && savedPatches.isEmpty()) return
        val idsToPatch = (readPatches.keys + savedPatches.keys).filter { id ->
            val cached = readableTextCache[id]
            cached == null || cached.writtenAt != ABSENT_DETAIL_STAMP
        }
        if (idsToPatch.isEmpty()) return
        val updated = mutableListOf<ArticleDetailEntity>()
        idsToPatch.chunked(SQL_BATCH_SIZE).forEach { batch ->
            dao.readArticleDetailsByIds(batch).forEach { entity ->
                val detail = preDecodedById[entity.id] ?: decodeDetail(entity) ?: return@forEach
                val readPatch = readPatches[entity.id]
                val savedPatch = savedPatches[entity.id]
                val patched = detail.copy(
                    isRead = readPatch?.first ?: detail.isRead,
                    readRevision = if (readPatch != null) readPatch.second else detail.readRevision,
                    isSaved = savedPatch?.first ?: detail.isSaved,
                    savedRevision = if (savedPatch != null) savedPatch.second else detail.savedRevision,
                )
                if (patched != detail) {
                    updated += entity.withPayload(encodeArticleDetail(patched))
                }
            }
        }
        if (updated.isNotEmpty()) dao.upsertArticleDetails(updated)
    }

    /** Cache hits already contain local projections, so they must never be readmitted as server facts. */
    suspend fun projectArticleSnapshots(articles: List<ArticleListItem>): List<ArticleListItem> {
        if (articles.isEmpty()) return emptyList()
        return database.withTransaction {
            val ids = articles.map { it.id }.distinct()
            val revisionsById = mutableMapOf<String, ArticleStateRevisionEntity>()
            val pendingReadsById = mutableMapOf<String, PendingReadStateMutationEntity>()
            val pendingSavesById = mutableMapOf<String, PendingSavedStateMutationEntity>()
            ids.chunked(SQL_BATCH_SIZE).forEach { batch ->
                dao.readArticleStateRevisions(batch).forEach { revisionsById[it.articleId] = it }
            }
            readPendingReadsByIdsFast(ids, pendingReadsById)
            readPendingSavesByIdsFast(ids, pendingSavesById)
            articles.map { article ->
                val state = revisionsById[article.id]
                article.copy(
                    isRead = pendingReadsById[article.id]?.read ?: state?.confirmedReadState ?: article.isRead,
                    isSaved = pendingSavesById[article.id]?.saved ?: state?.confirmedSavedState ?: article.isSaved,
                    readRevision = if (state?.confirmedReadState != null) state.readRevision else article.readRevision,
                    savedRevision = if (state?.confirmedSavedState != null) state.savedRevision else article.savedRevision,
                )
            }
        }
    }

    private suspend fun projectArticleSnapshot(article: ArticleListItem): ArticleListItem {
        val state = dao.readArticleStateRevision(article.id)
        return article.copy(
            isRead = dao.readPendingReadStateMutation(article.id)?.read ?: state?.confirmedReadState ?: article.isRead,
            isSaved = dao.readPendingSavedStateMutation(article.id)?.saved ?: state?.confirmedSavedState ?: article.isSaved,
            readRevision = if (state?.confirmedReadState != null) state.readRevision else article.readRevision,
            savedRevision = if (state?.confirmedSavedState != null) state.savedRevision else article.savedRevision,
        )
    }

    private suspend fun stateRecord(articleId: String): ArticleStateRevisionEntity {
        // A persisted unknown value must stay unknown, including after rejection.
        // Never recover a rejected optimistic projection as a confirmed baseline.
        dao.readArticleStateRevision(articleId)?.let { return it }
        return recoverArticleState(articleId).also { dao.upsertArticleStateRevision(it) }
    }

    /** Reading a missing state must not add another history row or scan the cache for eviction. */
    private suspend fun recoverArticleState(articleId: String): ArticleStateRevisionEntity {
        val read = dao.readPendingReadStateMutation(articleId)
        val saved = dao.readPendingSavedStateMutation(articleId)
        val article = dao.readArticle(articleId)
        val detail = if (article == null && (read == null || saved == null)
        ) dao.readArticleDetail(articleId)?.let { decodeDetail(it) } else null
        return ArticleStateRevisionEntity(
            articleId, null, null,
            confirmedReadState = if (read != null) read.previousState else article?.isRead ?: detail?.isRead,
            confirmedSavedState = if (saved != null) saved.previousState else article?.isSaved ?: detail?.isSaved,
            lastReadMutationId = read?.mutationId,
            lastSavedMutationId = saved?.mutationId,
            articleFeedId = article?.feedId ?: detail?.feedId,
        )
    }

    private fun decodeDetail(entity: ArticleDetailEntity): ArticleDetail? =
        decodeArticleDetail(entity.payloadJson)

    private suspend fun mergeReadState(articleId: String, read: Boolean, revision: Int?): Boolean? {
        val existing = stateRecord(articleId)
        val confirmed = ConfirmedArticleState(existing.confirmedReadState, existing.readRevision).merge(read, revision)
        if (confirmed != ConfirmedArticleState(existing.confirmedReadState, existing.readRevision)) {
            counts.invalidateCountSnapshot()
            bumpBothLibrarySnapshots()
        }
        dao.upsertArticleStateRevision(existing.copy(readRevision = confirmed.revision, confirmedReadState = confirmed.value))
        val pending = dao.readPendingReadStateMutation(articleId)
        if (pending != null && pending.previousState != confirmed.value) {
            dao.upsertPendingReadStateMutation(pending.copy(previousState = confirmed.value))
        }
        val visible = pending?.read ?: confirmed.value
        if (visible != null) {
            dao.updateArticleReadState(articleId, visible)
            dao.readArticleDetail(articleId)?.let { entity ->
                decodeDetail(entity)?.let { detail ->
                    dao.upsertArticleDetail(entity.withPayload(encodeArticleDetail(detail.copy(isRead = visible, readRevision = confirmed.revision))))
                }
            }
        }
        if (pending != null) {
            mayHaveReadOverrides.set(true)
            dao.upsertArticleReadOverride(articleId.toReadOverride(pending.read))
        } else if (mayHaveReadOverrides.get()) {
            dao.deleteArticleReadOverride(articleId)
        }
        return visible
    }

    private suspend fun mergeSavedState(articleId: String, saved: Boolean, revision: Int?): Boolean? {
        val existing = stateRecord(articleId)
        val confirmed = ConfirmedArticleState(existing.confirmedSavedState, existing.savedRevision).merge(saved, revision)
        dao.upsertArticleStateRevision(existing.copy(savedRevision = confirmed.revision, confirmedSavedState = confirmed.value))
        val pending = dao.readPendingSavedStateMutation(articleId)
        if (pending != null && pending.previousState != confirmed.value) {
            dao.upsertPendingSavedStateMutation(pending.copy(previousState = confirmed.value))
        }
        val visible = pending?.saved ?: confirmed.value
        if (visible != null) {
            dao.updateArticleSavedState(articleId, visible)
            dao.readArticleDetail(articleId)?.let { entity ->
                decodeDetail(entity)?.let { detail ->
                    dao.upsertArticleDetail(entity.withPayload(encodeArticleDetail(detail.copy(isSaved = visible, savedRevision = confirmed.revision))))
                }
            }
        }
        return visible
    }

    suspend fun queueReadStateMutation(
        articleId: String,
        read: Boolean,
        source: String = "manual",
    ): PendingReadStateMutationEntity {
        val queued = database.withTransaction {
            queueReadStateInTransaction(articleId, read, source).also { pruneArticleStateHistory() }
        }
        bumpBothLibrarySnapshots()
        notifyInvalidation(TABLE_ARTICLE_READ_OVERRIDES)
        return queued
    }

    /** The offline bulk choice is atomic and covers only articles available in the chosen scope. */
    suspend fun queueCachedArticlesRead(feedIds: List<String>, allFeeds: Boolean, receipt: MutableMap<String, String>? = null): List<String> {
        val marked = database.withTransaction {
            val pending = if (mayHavePendingReadMutations.get()) {
                val list = dao.readPendingReadStateMutations()
                if (list.isEmpty()) mayHavePendingReadMutations.set(false)
                list.associateBy { it.articleId }
            } else {
                emptyMap()
            }
            val feedIdSet = if (allFeeds) emptySet() else feedIds.toSet()
            val unread = dao.readArticleStatesByFeeds(feedIds, allFeeds).filter { row ->
                (allFeeds || row.feedId in feedIdSet) &&
                    (pending[row.state.articleId]?.read ?: row.state.confirmedReadState ?: row.cachedReadState) == false
            }
            if (unread.isEmpty()) return@withTransaction emptyList()

            val unreadIds = unread.map { it.state.articleId }
            val detailsById = mutableMapOf<String, ArticleDetailEntity>()
            unreadIds.chunked(SQL_BATCH_SIZE).forEach { batch ->
                dao.readArticleDetailsByIds(batch).forEach { detailsById[it.id] = it }
            }
            val missingStateRows = unread.filter { !it.hasStateRecord }
            val recoveredStates = if (missingStateRows.isEmpty()) emptyMap() else {
                val missingIds = missingStateRows.map { it.state.articleId }
                val pendingSaves = mutableMapOf<String, PendingSavedStateMutationEntity>()
                val articlesById = mutableMapOf<String, ArticleEntity>()
                readPendingSavesByIdsFast(missingIds, pendingSaves)
                missingIds.chunked(SQL_BATCH_SIZE).forEach { batch ->
                    dao.readArticlesByIds(batch).forEach { articlesById[it.id] = it }
                }
                missingIds.associateWith { id ->
                    val pendingRead = pending[id]
                    val pendingSave = pendingSaves[id]
                    val article = articlesById[id]
                    val detail = if (article == null && (pendingRead == null || pendingSave == null)) {
                        detailsById[id]?.let(::decodeDetail)
                    } else null
                    ArticleStateRevisionEntity(
                        articleId = id,
                        readRevision = null,
                        savedRevision = null,
                        confirmedReadState = if (pendingRead != null) pendingRead.previousState else article?.isRead ?: detail?.isRead,
                        confirmedSavedState = if (pendingSave != null) pendingSave.previousState else article?.isSaved ?: detail?.isSaved,
                        lastReadMutationId = pendingRead?.mutationId,
                        lastSavedMutationId = pendingSave?.mutationId,
                        articleFeedId = article?.feedId ?: detail?.feedId,
                    )
                }
            }

            val capturedScopes = counts.captureReadScopesBatch(unread.map { row ->
                row.feedId ?: row.state.articleFeedId ?: detailsById[row.state.articleId]?.feedId
            })

            val now = System.currentTimeMillis()
            val overrides = ArrayList<ArticleReadOverrideEntity>(unread.size)
            val mutations = ArrayList<PendingReadStateMutationEntity>(unread.size)
            val updatedRevisions = ArrayList<ArticleStateRevisionEntity>(unread.size)
            val updatedDetails = mutableListOf<ArticleDetailEntity>()
            val countChanges = ArrayList<Triple<ReadCountScope?, Boolean?, Boolean?>>(unread.size)

            for (row in unread) {
                val articleId = row.state.articleId
                val previous = pending[articleId]
                val state = if (row.hasStateRecord) row.state else recoveredStates.getValue(articleId)
                val detailEntity = detailsById[articleId]
                val resolvedFeedId = row.feedId ?: state.articleFeedId ?: detailEntity?.feedId
                val useCaptured = previous == null && state.confirmedReadState != null
                val scopeJson = if (useCaptured) {
                    capturedScopes.jsonByFeedId[resolvedFeedId]
                } else {
                    previous?.countScopeJson
                }
                val scopeObj = if (useCaptured) {
                    capturedScopes.scopeByFeedId[resolvedFeedId]
                } else {
                    counts.decodeReadScope(previous?.countScopeJson)
                }
                val queued = PendingReadStateMutationEntity(
                    articleId = articleId,
                    read = true,
                    mutationId = UUID.randomUUID().toString(),
                    source = "manual",
                    baseRevision = listOfNotNull(previous?.baseRevision, state.readRevision).maxOrNull(),
                    previousState = state.confirmedReadState,
                    updatedAt = now,
                    countScopeJson = scopeJson,
                )
                overrides += ArticleReadOverrideEntity(articleId, true, now)
                mutations += queued
                updatedRevisions += state.copy(lastReadMutationId = queued.mutationId)
                if (detailEntity != null) {
                    decodeArticleDetail(detailEntity.payloadJson)?.let { detail ->
                        if (!detail.isRead) {
                            updatedDetails += detailEntity.withPayload(encodeArticleDetail(detail.copy(isRead = true)))
                        }
                    }
                }
                countChanges += Triple(scopeObj, previous?.read ?: state.confirmedReadState, true)
            }

            mayHaveReadOverrides.set(true)
            mayHavePendingReadMutations.set(true)
            val db = writableDb()
            LocalStoreBulkSql.bulkUpsertArticleReadOverrides(db, overrides)
            unreadIds.chunked(SQL_BATCH_SIZE).forEach { dao.updateArticlesReadState(it, true) }
            if (updatedDetails.isNotEmpty()) dao.upsertArticleDetails(updatedDetails)
            LocalStoreBulkSql.bulkUpsertPendingReadStateMutations(db, mutations)
            if (receipt != null) mutations.associateTo(receipt) { it.articleId to it.mutationId }
            LocalStoreBulkSql.bulkUpsertArticleStateRevisions(db, updatedRevisions)
            counts.recordBatchedLocalReadChanges(countChanges, capturedScopes)
            if (missingStateRows.isNotEmpty()) pruneArticleStateHistory()
            unreadIds
        }
        if (marked.isNotEmpty()) {
            bumpBothLibrarySnapshots()
        }
        notifyInvalidation(TABLE_ARTICLE_READ_OVERRIDES)
        return marked
    }

    /** Revert just the intents issued by this action. Newer individual changes always win. */
    suspend fun undoCachedRead(receipt: Map<String, String>): List<String> {
        val changed = database.withTransaction {
            receipt.mapNotNull { (id, key) ->
                if (stateRecord(id).lastReadMutationId != key) return@mapNotNull null
                queueReadStateInTransaction(id, false, "manual")
                id
            }
        }
        if (changed.isNotEmpty()) {
            bumpBothLibrarySnapshots()
            notifyInvalidation(TABLE_ARTICLE_READ_OVERRIDES)
        }
        return changed
    }

    private suspend fun queueReadStateInTransaction(articleId: String, read: Boolean, source: String): PendingReadStateMutationEntity {
        val previous = dao.readPendingReadStateMutation(articleId)
        val state = stateRecord(articleId)
        val revision = state.readRevision
        val detailEntity = dao.readArticleDetail(articleId)
        val detail = detailEntity?.let {
            decodeArticleDetail(it.payloadJson)
        }
        val queued = PendingReadStateMutationEntity(
            articleId = articleId,
            read = read,
            mutationId = UUID.randomUUID().toString(),
            source = source,
            baseRevision = listOfNotNull(previous?.baseRevision, revision).maxOrNull(),
            previousState = state.confirmedReadState,
            updatedAt = System.currentTimeMillis(),
            countScopeJson = if (previous == null && state.confirmedReadState != null) counts.captureReadScope(articleFeedId(articleId)) else previous?.countScopeJson,
        )
        mayHaveReadOverrides.set(true)
        mayHavePendingReadMutations.set(true)
        dao.upsertArticleReadOverride(articleId.toReadOverride(read))
        dao.updateArticleReadState(articleId, read)
        if (detailEntity != null && detail != null) {
            dao.upsertArticleDetail(
                detailEntity.withPayload(encodeArticleDetail(detail.copy(isRead = read))),
            )
        }
        dao.upsertPendingReadStateMutation(queued)
        dao.upsertArticleStateRevision(state.copy(lastReadMutationId = queued.mutationId))
        counts.recordLocalReadChange(queued.countScopeJson, previous?.read ?: state.confirmedReadState, read)
        return queued
    }

    suspend fun queueSavedStateMutation(
        articleId: String,
        saved: Boolean,
        listItem: ArticleListItem? = null,
    ): PendingSavedStateMutationEntity {
        require(listItem == null || listItem.id == articleId)
        lateinit var queued: PendingSavedStateMutationEntity
        database.withTransaction {
            if (!saved) dao.removeLegacyOfflineArticle(articleId)
            val previous = dao.readPendingSavedStateMutation(articleId)
            val state = stateRecord(articleId)
            val revision = state.savedRevision
            val detailEntity = dao.readArticleDetail(articleId)
            val detail = detailEntity?.let {
                decodeArticleDetail(it.payloadJson)
            }
            val article = dao.readArticle(articleId)
            val previousState = state.confirmedSavedState
            if (article == null) {
                // Search can display a row before either its first page or its body has been cached.
                val metadata = detail?.toArticleListItem() ?: listItem?.takeIf { saved }
                if (metadata != null) {
                    val row = projectArticleSnapshot(metadata).toEntity().copy(isSaved = saved)
                    dao.upsertArticles(listOf(row))
                    indexArticleMetadata(listOf(row))
                }
            }
            queued = PendingSavedStateMutationEntity(
                articleId = articleId,
                saved = saved,
                mutationId = UUID.randomUUID().toString(),
                baseRevision = listOfNotNull(previous?.baseRevision, revision).maxOrNull(),
                previousState = previousState,
                updatedAt = System.currentTimeMillis(),
            )
            mayHavePendingSavedMutations.set(true)
            dao.updateArticleSavedState(articleId, saved)
            if (detailEntity != null && detail != null) {
                dao.upsertArticleDetail(
                    detailEntity.withPayload(encodeArticleDetail(detail.copy(isSaved = saved))),
                )
            }
            dao.upsertPendingSavedStateMutation(queued)
            dao.upsertArticleStateRevision(state.copy(lastSavedMutationId = queued.mutationId))
            pruneArticleStateHistory()
        }
        notifyInvalidation(TABLE_ARTICLES)
        return queued
    }

    suspend fun updateArticleReadState(articleId: String, read: Boolean, revision: Int? = null): Boolean? {
        val visible = database.withTransaction {
            val existing = dao.readArticleStateRevision(articleId)
            mergeReadState(articleId, read, revision).also {
                if (existing == null) pruneArticleStateHistory()
            }
        }
        notifyInvalidation(TABLE_ARTICLE_READ_OVERRIDES)
        return visible
    }

    suspend fun updateArticleSavedState(articleId: String, saved: Boolean, revision: Int? = null): Boolean? {
        val visible = database.withTransaction {
            val existing = dao.readArticleStateRevision(articleId)
            mergeSavedState(articleId, saved, revision).also { visible ->
                val removedSave = visible == false && existing?.confirmedSavedState != false
                if (removedSave) pruneOrphanArticlesAndSearch()
                if (existing == null || removedSave) pruneArticleStateHistory()
            }
        }
        notifyInvalidation(TABLE_ARTICLES)
        return visible
    }

    suspend fun readArticleReadOverrides(): Map<String, Boolean> =
        dao.readArticleReadOverrides().associate { it.articleId to it.read }

    suspend fun markArticlesReadByFeeds(feedIds: Collection<String>): BulkReadReconciliation {
        val result = database.withTransaction {
            pruneArticleStateHistory()
            counts.invalidateCountSnapshot()
            val pending = dao.readPendingReadStateMutations().associateBy { it.articleId }
            val scoped = dao.readArticleStatesByFeeds(feedIds.distinct(), feedIds.isEmpty())
                .associateByTo(linkedMapOf()) { it.state.articleId }
            observedArticleReferences.keys.toList().chunked(100).forEach { ids ->
                dao.readArticleStateRevisions(ids).forEach { state ->
                    scoped.putIfAbsent(state.articleId, ScopedArticleState(state, state.articleFeedId, null, true))
                }
            }
            val unreadArticleFeeds = mutableMapOf<String, String>()
            val states = ArrayList<ArticleStateRevisionEntity>(scoped.size)
            val overrides = ArrayList<ArticleReadOverrideEntity>(scoped.size)
            val affectedArticleIds = mutableSetOf<String>()
            for ((stored, metadataFeedId, cachedReadState, hasStateRecord) in scoped.values) {
                val feedId = metadataFeedId ?: dao.readArticleDetail(stored.articleId)?.let { decodeDetail(it)?.feedId }
                if (feedIds.isNotEmpty() && feedId !in feedIds) continue
                val state = if (hasStateRecord) stored else stateRecord(stored.articleId)
                affectedArticleIds += state.articleId
                // Bulk receipts carry no per-article version. They are only a refresh
                // hint once a versioned state is known, even if the value is unknown.
                val confirmed = ConfirmedArticleState(state.confirmedReadState, state.readRevision).merge(true, null)
                states += state.copy(confirmedReadState = confirmed.value)
                val mutation = pending[state.articleId]
                if (mutation != null) {
                    dao.upsertPendingReadStateMutation(mutation.copy(previousState = confirmed.value))
                }
                val visible = mutation?.read ?: confirmed.value ?: cachedReadState
                if (visible != null) overrides += state.articleId.toReadOverride(visible)
                if (visible == false && feedId != null) unreadArticleFeeds[state.articleId] = feedId
            }
            val db = writableDb()
            LocalStoreBulkSql.bulkUpsertArticleStateRevisions(db, states)
            if (overrides.isNotEmpty()) mayHaveReadOverrides.set(true)
            LocalStoreBulkSql.bulkUpsertArticleReadOverrides(db, overrides)
            BulkReadReconciliation(unreadArticleFeeds, affectedArticleIds)
        }
        bumpBothLibrarySnapshots()
        notifyInvalidation(TABLE_ARTICLE_READ_OVERRIDES)
        return result
    }

    suspend fun readPendingReadStateMutations(): List<PendingReadStateMutationEntity> =
        dao.readPendingReadStateMutations()

    suspend fun readPendingSavedStateMutations(): List<PendingSavedStateMutationEntity> =
        dao.readPendingSavedStateMutations()

    suspend fun firstPendingReadStateMutation() = dao.firstPendingReadStateMutation()

    suspend fun firstPendingSavedStateMutation() = dao.firstPendingSavedStateMutation()

    suspend fun deletePendingReadStateMutation(articleId: String) {
        database.withTransaction {
            dao.readPendingReadStateMutation(articleId)?.let {
                dao.deletePendingReadStateMutation(articleId, it.mutationId)
            }
            pruneOrphanArticlesAndSearch()
            pruneArticleStateHistory()
        }
    }

    suspend fun acknowledgeReadStateMutation(articleId: String) {
        dao.readPendingReadStateMutation(articleId)?.let {
            acknowledgeReadStateMutation(it, it.read, it.baseRevision ?: 0)
        }
    }

    suspend fun acknowledgeReadStateMutation(
        mutation: PendingReadStateMutationEntity,
        read: Boolean,
        revision: Int,
    ): ArticleStateMutationResult {
        val result = database.withTransaction {
            // Recover the old baseline before removing its pending overlay.
            val state = stateRecord(mutation.articleId)
            val pending = dao.readPendingReadStateMutation(mutation.articleId)
            val before = pending?.read ?: state.confirmedReadState
            val removed = dao.deletePendingReadStateMutation(mutation.articleId, mutation.mutationId) > 0
            val effective = mergeReadState(mutation.articleId, read, revision)
            counts.recordLocalReadChange(pending?.countScopeJson, before, effective)
            pruneOrphanArticlesAndSearch()
            pruneArticleStateHistory()
            ArticleStateMutationResult(removed, effective)
        }
        bumpBothLibrarySnapshots()
        notifyInvalidation(TABLE_ARTICLE_READ_OVERRIDES)
        return result
    }

    suspend fun acknowledgeSavedStateMutation(
        mutation: PendingSavedStateMutationEntity,
        saved: Boolean,
        revision: Int,
    ): ArticleStateMutationResult {
        val result = database.withTransaction {
            stateRecord(mutation.articleId)
            val removed = dao.deletePendingSavedStateMutation(mutation.articleId, mutation.mutationId) > 0
            val effective = mergeSavedState(mutation.articleId, saved, revision)
            pruneOrphanArticlesAndSearch()
            pruneArticleStateHistory()
            ArticleStateMutationResult(removed, effective)
        }
        notifyInvalidation(TABLE_ARTICLES)
        return result
    }

    suspend fun rebaseReadStateMutation(mutation: PendingReadStateMutationEntity, revision: Int, read: Boolean? = null) {
        database.withTransaction {
            if (read != null) mergeReadState(mutation.articleId, read, revision)
            val current = dao.readPendingReadStateMutation(mutation.articleId) ?: return@withTransaction
            if (current.mutationId != mutation.mutationId) return@withTransaction
            val base = maxOf(revision, current.baseRevision ?: 0, dao.readArticleStateRevision(mutation.articleId)?.readRevision ?: 0)
            // Recover legacy intent identity before rotating only the transport request ID.
            val state = stateRecord(mutation.articleId)
            if (state.lastReadMutationId == null) {
                dao.upsertArticleStateRevision(state.copy(lastReadMutationId = current.mutationId))
            }
            val rebased = current.copy(mutationId = UUID.randomUUID().toString(), baseRevision = base)
            dao.upsertPendingReadStateMutation(rebased)
        }
    }

    suspend fun rebaseSavedStateMutation(mutation: PendingSavedStateMutationEntity, revision: Int, saved: Boolean? = null) {
        database.withTransaction {
            if (saved != null) mergeSavedState(mutation.articleId, saved, revision)
            val current = dao.readPendingSavedStateMutation(mutation.articleId) ?: return@withTransaction
            if (current.mutationId != mutation.mutationId) return@withTransaction
            val base = maxOf(revision, current.baseRevision ?: 0, dao.readArticleStateRevision(mutation.articleId)?.savedRevision ?: 0)
            // Recover legacy intent identity before rotating only the transport request ID.
            val state = stateRecord(mutation.articleId)
            if (state.lastSavedMutationId == null) {
                dao.upsertArticleStateRevision(state.copy(lastSavedMutationId = current.mutationId))
            }
            val rebased = current.copy(mutationId = UUID.randomUUID().toString(), baseRevision = base)
            dao.upsertPendingSavedStateMutation(rebased)
        }
    }

    suspend fun discardReadStateMutation(mutation: PendingReadStateMutationEntity): RejectedArticleMutation? {
        val result = database.withTransaction {
            val state = stateRecord(mutation.articleId)
            val pending = dao.readPendingReadStateMutation(mutation.articleId)
            val removed = dao.deletePendingReadStateMutation(mutation.articleId, mutation.mutationId) > 0
            if (removed) {
                state.confirmedReadState?.let { confirmed ->
                    mergeReadState(mutation.articleId, confirmed, state.readRevision)
                }
                dao.deleteAcknowledgedArticleReadOverride(mutation.articleId)
                counts.recordLocalReadChange(pending?.countScopeJson, mutation.read, state.confirmedReadState)
            }
            pruneOrphanArticlesAndSearch()
            pruneArticleStateHistory()
            if (removed) RejectedArticleMutation(state.lastReadMutationId ?: mutation.mutationId, state.confirmedReadState) else null
        }
        bumpBothLibrarySnapshots()
        notifyInvalidation(TABLE_ARTICLE_READ_OVERRIDES)
        return result
    }

    private suspend fun articleFeedId(articleId: String): String? =
        dao.readArticleStateRevision(articleId)?.articleFeedId ?: dao.readArticle(articleId)?.feedId
            ?: dao.readArticleDetail(articleId)?.let { it.feedId ?: decodeDetail(it)?.feedId }

    suspend fun discardSavedStateMutation(mutation: PendingSavedStateMutationEntity): RejectedArticleMutation? {
        val result = database.withTransaction {
            val state = stateRecord(mutation.articleId)
            val removed = dao.deletePendingSavedStateMutation(mutation.articleId, mutation.mutationId) > 0
            if (removed) {
                state.confirmedSavedState?.let { confirmed ->
                    mergeSavedState(mutation.articleId, confirmed, state.savedRevision)
                }
            }
            pruneOrphanArticlesAndSearch()
            pruneArticleStateHistory()
            if (removed) RejectedArticleMutation(state.lastSavedMutationId ?: mutation.mutationId, state.confirmedSavedState) else null
        }
        notifyInvalidation(TABLE_ARTICLES)
        return result
    }

    suspend fun clearAcknowledgedReadStateOverride(articleId: String) {
        dao.deleteAcknowledgedArticleReadOverride(articleId)
        notifyInvalidation(TABLE_ARTICLE_READ_OVERRIDES)
    }

    suspend fun clearAcknowledgedReadStateOverrides() {
        dao.clearAcknowledgedArticleReadOverrides()
        notifyInvalidation(TABLE_ARTICLE_READ_OVERRIDES)
    }

    override suspend fun writeArticleDetail(detail: ArticleDetail) {
        writeArticleDetails(listOf(detail))
    }

    /**
     * Persists one or more full article details in a single Room transaction,
     * merging confirmed/pending state and updating FTS4 without redundant
     * detail JSON round-trips or per-item orphan scans.
     */
    suspend fun writeArticleDetails(details: List<ArticleDetail>): List<ArticleDetail> {
        if (details.isEmpty()) return emptyList()
        val dedupedDetails = if (details.size <= 1) details else {
            val byId = LinkedHashMap<String, ArticleDetail>(details.size)
            for (d in details) byId[d.id] = d
            byId.values.toList()
        }
        val changedTextIds = mutableListOf<String>()
        val storedList = database.withTransaction {
            val allIds = dedupedDetails.map { it.id }
            val revisionsById = mutableMapOf<String, ArticleStateRevisionEntity>()
            val pendingReadsById = mutableMapOf<String, PendingReadStateMutationEntity>()
            val pendingSavesById = mutableMapOf<String, PendingSavedStateMutationEntity>()
            val existingArticlesById = mutableMapOf<String, ArticleEntity>()
            val existingFtsById = mutableMapOf<String, FtsMetaEntry>()
            val uncachedFtsIds = mutableListOf<String>()
            for (id in allIds) {
                val cached = ftsMetaCache[id]
                if (cached != null) existingFtsById[id] = cached else uncachedFtsIds += id
            }
            allIds.chunked(SQL_BATCH_SIZE).forEach { batch ->
                dao.readArticleStateRevisions(batch).forEach { revisionsById[it.articleId] = it }
                dao.readArticlesByIds(batch).forEach { existingArticlesById[it.id] = it }
            }
            readPendingReadsByIdsFast(allIds, pendingReadsById)
            readPendingSavesByIdsFast(allIds, pendingSavesById)
            if (uncachedFtsIds.isNotEmpty()) {
                uncachedFtsIds.chunked(SQL_BATCH_SIZE).forEach { batch ->
                    dao.readArticleSearchMeta(batch).forEach { row ->
                        val entry = FtsMetaEntry(
                            title = row.title,
                            excerpt = row.excerpt,
                            contentHash = row.contentText.hashCode(),
                            contentLength = row.contentText.length,
                            contentText = row.contentText,
                        )
                        existingFtsById[row.articleId] = entry
                        cacheFtsMeta(row.articleId, entry)
                    }
                }
            }

            val now = System.currentTimeMillis()
            var createdAnyState = false
            var confirmedReadChanged = false
            val dirtyRevisions = mutableSetOf<String>()
            val dirtyPendingReads = mutableSetOf<String>()
            val dirtyPendingSaves = mutableSetOf<String>()
            val readTrueIds = mutableListOf<String>()
            val readFalseIds = mutableListOf<String>()
            val savedTrueIds = mutableListOf<String>()
            val savedFalseIds = mutableListOf<String>()
            val overridesToUpsert = mutableMapOf<String, Boolean>()
            val overridesToDelete = mutableSetOf<String>()
            val updatedArticleRows = mutableMapOf<String, ArticleEntity>()
            val detailEntities = ArrayList<ArticleDetailEntity>(dedupedDetails.size)
            val ftsToDelete = mutableListOf<String>()
            val ftsToInsert = mutableListOf<ArticleSearchFtsEntity>()
            val writtenTextEntries = ArrayList<Pair<String, ReadableTextEntry>>(dedupedDetails.size)
            val result = ArrayList<ArticleDetail>(dedupedDetails.size)

            for (detail in dedupedDetails) {
                val id = detail.id
                var state = revisionsById[id]
                val existingArticle = existingArticlesById[id]
                val pendingRead = pendingReadsById[id]
                val pendingSave = pendingSavesById[id]
                if (state == null) {
                    state = ArticleStateRevisionEntity(
                        articleId = id,
                        readRevision = null,
                        savedRevision = null,
                        confirmedReadState = if (pendingRead != null) pendingRead.previousState else existingArticle?.isRead,
                        confirmedSavedState = if (pendingSave != null) pendingSave.previousState else existingArticle?.isSaved,
                        lastReadMutationId = pendingRead?.mutationId,
                        lastSavedMutationId = pendingSave?.mutationId,
                        articleFeedId = existingArticle?.feedId ?: detail.feedId,
                    )
                    revisionsById[id] = state
                    dirtyRevisions += id
                    createdAnyState = true
                }
                if (state.articleFeedId != detail.feedId) {
                    state = state.copy(articleFeedId = detail.feedId)
                    revisionsById[id] = state
                    dirtyRevisions += id
                }

                val prevRead = ConfirmedArticleState(state.confirmedReadState, state.readRevision)
                val nextRead = prevRead.merge(detail.isRead, detail.readRevision)
                if (nextRead != prevRead) {
                    confirmedReadChanged = true
                    state = state.copy(readRevision = nextRead.revision, confirmedReadState = nextRead.value)
                    revisionsById[id] = state
                    dirtyRevisions += id
                }
                if (pendingRead != null && pendingRead.previousState != nextRead.value) {
                    pendingReadsById[id] = pendingRead.copy(previousState = nextRead.value)
                    dirtyPendingReads += id
                }
                val visibleRead = pendingRead?.read ?: nextRead.value
                if (visibleRead != null && existingArticle != null && existingArticle.isRead != visibleRead) {
                    if (visibleRead) readTrueIds += id else readFalseIds += id
                }
                if (pendingRead != null) {
                    overridesToUpsert[id] = pendingRead.read
                    overridesToDelete.remove(id)
                } else {
                    overridesToUpsert.remove(id)
                    overridesToDelete += id
                }

                val prevSaved = ConfirmedArticleState(state.confirmedSavedState, state.savedRevision)
                val nextSaved = prevSaved.merge(detail.isSaved, detail.savedRevision)
                if (nextSaved != prevSaved) {
                    state = state.copy(savedRevision = nextSaved.revision, confirmedSavedState = nextSaved.value)
                    revisionsById[id] = state
                    dirtyRevisions += id
                }
                if (pendingSave != null && pendingSave.previousState != nextSaved.value) {
                    pendingSavesById[id] = pendingSave.copy(previousState = nextSaved.value)
                    dirtyPendingSaves += id
                }
                val visibleSaved = pendingSave?.saved ?: nextSaved.value
                if (visibleSaved != null && existingArticle != null && existingArticle.isSaved != visibleSaved) {
                    if (visibleSaved) savedTrueIds += id else savedFalseIds += id
                }

                val stored = detail.copy(
                    isRead = visibleRead ?: detail.isRead,
                    isSaved = visibleSaved ?: detail.isSaved,
                    readRevision = if (state.confirmedReadState != null) state.readRevision else detail.readRevision,
                    savedRevision = if (state.confirmedSavedState != null) state.savedRevision else detail.savedRevision,
                )
                result += stored

                // A content event updates an existing row without refetching or reordering its page.
                existingArticle?.takeIf { it.contentVersion <= stored.contentVersion }?.let { row ->
                    val updated = row.copy(
                        title = stored.title,
                        author = stored.author,
                        excerpt = stored.excerpt,
                        heroImageUrl = stored.heroImageUrl,
                        isRead = stored.isRead,
                        isSaved = stored.isSaved,
                        contentStatus = stored.contentStatus,
                        contentVersion = stored.contentVersion,
                        canonicalUrl = stored.canonicalUrl ?: row.canonicalUrl,
                    )
                    if (updated != row) {
                        updatedArticleRows[id] = updated
                        existingArticlesById[id] = updated
                    }
                }

                detailEntities += ArticleDetailEntity(
                    id = stored.id,
                    feedId = stored.feedId,
                    payloadJson = encodeArticleDetail(stored),
                    textState = stored.textState(),
                    writtenAt = now,
                )
                writtenTextEntries += stored.id to ReadableTextEntry(now, detailEntities.last().textState == TextState.READABLE)

                val body = stored.contentText?.takeIf(String::isNotBlank)
                    ?: stored.contentHtml?.let(::stripHtmlForSearch).orEmpty()
                val boundedBody = if (body.length > MAX_FTS_BODY_CHARS) body.substring(0, MAX_FTS_BODY_CHARS) else body
                val existingFts = existingFtsById[stored.id]
                val excerpt = stored.excerpt.orEmpty()
                val bodyHash = boundedBody.hashCode()
                val ftsMatches = existingFts != null &&
                    existingFts.title == stored.title &&
                    existingFts.excerpt == excerpt &&
                    existingFts.contentLength == boundedBody.length &&
                    existingFts.contentHash == bodyHash &&
                    existingFts.contentText == boundedBody
                if (!ftsMatches) {
                    if (existingFts != null) ftsToDelete += stored.id
                    ftsToInsert += ArticleSearchFtsEntity(
                        articleId = stored.id,
                        title = stored.title,
                        excerpt = excerpt,
                        contentText = boundedBody,
                    )
                    val nextMeta = FtsMetaEntry(stored.title, excerpt, bodyHash, boundedBody.length, boundedBody)
                    existingFtsById[stored.id] = nextMeta
                    cacheFtsMeta(stored.id, nextMeta)
                }
            }

            if (confirmedReadChanged) {
                counts.invalidateCountSnapshot()
                bumpBothLibrarySnapshots()
            }
            val db = writableDb()
            if (dirtyRevisions.isNotEmpty()) {
                LocalStoreBulkSql.bulkUpsertArticleStateRevisions(
                    db,
                    dirtyRevisions.map { revisionsById.getValue(it) },
                )
            }
            if (dirtyPendingReads.isNotEmpty()) {
                mayHavePendingReadMutations.set(true)
                LocalStoreBulkSql.bulkUpsertPendingReadStateMutations(
                    db,
                    dirtyPendingReads.map { pendingReadsById.getValue(it) },
                )
            }
            if (dirtyPendingSaves.isNotEmpty()) {
                mayHavePendingSavedMutations.set(true)
                LocalStoreBulkSql.bulkUpsertPendingSavedStateMutations(
                    db,
                    dirtyPendingSaves.map { pendingSavesById.getValue(it) },
                )
            }
            if (updatedArticleRows.isNotEmpty()) {
                LocalStoreBulkSql.bulkUpsertArticles(db, updatedArticleRows.values.toList())
            }
            val remainingReadTrue = readTrueIds.filter { it !in updatedArticleRows }.distinct()
            val remainingReadFalse = readFalseIds.filter { it !in updatedArticleRows }.distinct()
            val remainingSavedTrue = savedTrueIds.filter { it !in updatedArticleRows }.distinct()
            val remainingSavedFalse = savedFalseIds.filter { it !in updatedArticleRows }.distinct()
            if (remainingReadTrue.isNotEmpty()) remainingReadTrue.chunked(SQL_BATCH_SIZE).forEach { dao.updateArticlesReadState(it, true) }
            if (remainingReadFalse.isNotEmpty()) remainingReadFalse.chunked(SQL_BATCH_SIZE).forEach { dao.updateArticlesReadState(it, false) }
            if (remainingSavedTrue.isNotEmpty()) remainingSavedTrue.chunked(SQL_BATCH_SIZE).forEach { dao.updateArticlesSavedState(it, true) }
            if (remainingSavedFalse.isNotEmpty()) remainingSavedFalse.chunked(SQL_BATCH_SIZE).forEach { dao.updateArticlesSavedState(it, false) }
            if (overridesToUpsert.isNotEmpty()) {
                mayHaveReadOverrides.set(true)
                LocalStoreBulkSql.bulkUpsertArticleReadOverrides(
                    db,
                    overridesToUpsert.map { (id, r) -> ArticleReadOverrideEntity(id, r, now) },
                )
            }
            if (overridesToDelete.isNotEmpty() && mayHaveReadOverrides.get()) {
                overridesToDelete.chunked(SQL_BATCH_SIZE).forEach { dao.deleteArticleReadOverrides(it) }
            }
            dao.upsertArticleDetails(detailEntities)
            if (ftsToInsert.isNotEmpty()) {
                if (ftsToDelete.isNotEmpty()) {
                    ftsToDelete.distinct().chunked(SQL_BATCH_SIZE).forEach { dao.deleteArticleSearchFtsByIds(it) }
                }
                LocalStoreBulkSql.bulkInsertArticleSearchFts(db, ftsToInsert)
            }

            var clearedExpired = false
            val lastSweep = lastExpiredDetailSweepMs
            if (lastSweep == 0L || now < lastSweep || now - lastSweep >= EXPIRED_DETAIL_SWEEP_INTERVAL_MS) {
                val expiredList = dao.readExpiredArticleDetails(now - MAX_ARTICLE_DETAIL_AGE_MS)
                for (expired in expiredList) {
                    val cached = decodeArticleDetail(expired.payloadJson)
                    if (cached?.isSaved != true) {
                        dao.clearArticleDetail(expired.id)
                        readableTextCache[expired.id] = ReadableTextEntry(ABSENT_DETAIL_STAMP, false)
                        changedTextIds += expired.id
                        clearedExpired = true
                    }
                }
                if (expiredList.isEmpty()) lastExpiredDetailSweepMs = now
            }
            writtenTextEntries.forEach { (id, entry) ->
                readableTextCache[id] = entry
                changedTextIds += id
            }
            if (clearedExpired) pruneOrphanArticlesAndSearch()
            if (createdAnyState || clearedExpired) pruneArticleStateHistory()
            result
        }
        notifyArticleTextChanged(changedTextIds)
        notifyInvalidation(TABLE_ARTICLE_DETAILS)
        return storedList
    }

    suspend fun applyPendingArticleState(detail: ArticleDetail): ArticleDetail =
        database.withTransaction { projectArticleDetail(detail) }

    private suspend fun projectArticleDetail(detail: ArticleDetail): ArticleDetail {
        val state = dao.readArticleStateRevision(detail.id)
        return detail.copy(
            isRead = dao.readPendingReadStateMutation(detail.id)?.read ?: state?.confirmedReadState ?: detail.isRead,
            isSaved = dao.readPendingSavedStateMutation(detail.id)?.saved ?: state?.confirmedSavedState ?: detail.isSaved,
            readRevision = if (state?.confirmedReadState != null) state.readRevision else detail.readRevision,
            savedRevision = if (state?.confirmedSavedState != null) state.savedRevision else detail.savedRevision,
        )
    }

    fun observePendingArticleChanges(): Flow<Int> = dao.observePendingArticleChanges().distinctUntilChanged()

    /** Only persisted, reopenable body content counts, independent of bookmark state. */
    fun observeArticleTextAvailability(articleId: String): Flow<Boolean> = flow {
        val signal = synchronized(articleTextSignalsLock) {
            val entry = articleTextSignals.getOrPut(articleId) { ArticleTextSignal() }
            entry.refCount += 1
            entry
        }
        try {
            signal.flow.collect {
                val cached = readableTextCache[articleId]
                val now = System.currentTimeMillis()
                val available = when {
                    cached != null && cached.writtenAt == ABSENT_DETAIL_STAMP -> false
                    cached != null && now - cached.writtenAt <= MAX_ARTICLE_DETAIL_AGE_MS -> cached.hasReadableText
                    else -> resolveAndCacheReadableText(articleId)
                }
                emit(available)
            }
        } finally {
            synchronized(articleTextSignalsLock) {
                signal.refCount -= 1
                if (signal.refCount <= 0) articleTextSignals.remove(articleId, signal)
            }
        }
    }.distinctUntilChanged().flowOn(Dispatchers.IO)

    private suspend fun resolveAndCacheReadableText(articleId: String): Boolean {
        val entity = dao.readArticleDetail(articleId)
        if (entity == null) {
            readableTextCache[articleId] = ReadableTextEntry(ABSENT_DETAIL_STAMP, false)
            return false
        }
        val detail = readableArticleDetail(entity)
        val readable = detail?.hasReadableText() ?: false
        if (detail != null) {
            readableTextCache[articleId] = ReadableTextEntry(entity.writtenAt, readable)
        } else {
            readableTextCache[articleId] = ReadableTextEntry(ABSENT_DETAIL_STAMP, false)
        }
        return readable
    }

    suspend fun articleDetailWrittenAt(articleId: String): Long? = dao.articleDetailWrittenAt(articleId)

    fun savedCoverage() = dao.observeSavedArticleContent().map { rows ->
        val available = rows.mapNotNullTo(mutableSetOf()) { row -> row.id.takeIf { row.textState == TextState.READABLE } }
        com.selffeed.android.data.repository.SavedCoverage(available, rows.size)
    }.distinctUntilChanged().flowOn(processingDispatcher)

    suspend fun savedArticleIdsWithoutText(retryFailed: Boolean = false): List<String> = withContext(processingDispatcher) {
        dao.readSavedArticleContent().mapNotNull { row ->
            row.id.takeUnless { row.textState == TextState.READABLE || (!retryFailed && row.textState == TextState.FAILED) }
        }
    }

    /**
     * Returns prioritized article IDs (saved without text first, then unread
     * and recent articles missing cached bodies) up to [limit].
     */
    suspend fun articleIdsNeedingOfflineDetails(limit: Int): List<String> = withContext(processingDispatcher) {
        if (limit <= 0) return@withContext emptyList()
        val prioritized = LinkedHashSet<String>()
        for (id in savedArticleIdsWithoutText()) {
            if (prioritized.size >= limit) break
            prioritized.add(id)
        }
        if (prioritized.size < limit) {
            for (id in dao.readArticleIdsMissingDetails(limit)) {
                if (prioritized.size >= limit) break
                prioritized.add(id)
            }
        }
        prioritized.toList()
    }

    /** Returns recently cached details so their inline media can be verified/cached offline. */
    suspend fun recentArticleDetailsForMediaCache(limit: Int): List<ArticleDetail> = withContext(processingDispatcher) {
        if (limit <= 0) return@withContext emptyList()
        dao.readRecentArticleDetails(limit).mapNotNull(::decodeDetail)
    }

    suspend fun isArticleDetailFresh(articleId: String, maxAgeMs: Long): Boolean =
        articleDetailWrittenAt(articleId)?.let { System.currentTimeMillis() - it < maxAgeMs } == true

    override suspend fun readArticleDetail(articleId: String): ArticleDetail? = withContext(processingDispatcher) {
        readableArticleDetailFromJoined(dao.readArticleDetailWithState(articleId))
    }

    /** Reads, projects, and checks TTL freshness of a cached article detail in one SQLite query. */
    suspend fun readArticleDetailWithFreshness(articleId: String, maxAgeMs: Long): CachedArticleDetail? =
        withContext(processingDispatcher) {
            val row = dao.readArticleDetailWithState(articleId) ?: return@withContext null
            val detail = readableArticleDetailFromJoined(row) ?: return@withContext null
            val isFresh = System.currentTimeMillis() - row.writtenAt < maxAgeMs
            CachedArticleDetail(detail, isFresh)
        }

    private suspend fun readableArticleDetailFromJoined(row: ArticleDetailWithStateRow?): ArticleDetail? {
        row ?: return null
        val parsed = decodeArticleDetail(row.payloadJson)?.let { detail ->
            detail.copy(
                isRead = row.pendingRead ?: row.confirmedReadState ?: detail.isRead,
                isSaved = row.pendingSaved ?: row.confirmedSavedState ?: detail.isSaved,
                readRevision = if (row.confirmedReadState != null) row.readRevision else detail.readRevision,
                savedRevision = if (row.confirmedSavedState != null) row.savedRevision else detail.savedRevision,
            )
        }
        if (System.currentTimeMillis() - row.writtenAt > MAX_ARTICLE_DETAIL_AGE_MS) {
            if (parsed?.isSaved == true || dao.isLegacyOfflineArticle(row.id)) return parsed
            database.withTransaction {
                dao.clearArticleDetail(row.id)
                readableTextCache[row.id] = ReadableTextEntry(ABSENT_DETAIL_STAMP, false)
                pruneOrphanArticlesAndSearch()
                pruneArticleStateHistory()
            }
            notifyArticleTextChanged(listOf(row.id))
            return null
        }
        return parsed
    }

    private suspend fun readableArticleDetail(detail: ArticleDetailEntity?): ArticleDetail? {
        detail ?: return null
        val parsed = decodeDetail(detail)?.let { projectArticleDetail(it) }
        if (System.currentTimeMillis() - detail.writtenAt > MAX_ARTICLE_DETAIL_AGE_MS) {
            // A saved article is an explicit offline promise. It remains readable
            // until the user unsaves it or signs out, even after normal cache TTLs.
            if (parsed?.isSaved == true || dao.isLegacyOfflineArticle(detail.id)) return parsed
            database.withTransaction {
                dao.clearArticleDetail(detail.id)
                readableTextCache[detail.id] = ReadableTextEntry(ABSENT_DETAIL_STAMP, false)
                pruneOrphanArticlesAndSearch()
                pruneArticleStateHistory()
            }
            notifyArticleTextChanged(listOf(detail.id))
            return null
        }
        return parsed
    }

    override suspend fun clearArticleDetail(articleId: String) {
        database.withTransaction {
            dao.clearArticleDetail(articleId)
            readableTextCache.remove(articleId)
            pruneOrphanArticlesAndSearch()
            pruneArticleStateHistory()
        }
        notifyArticleTextChanged(listOf(articleId))
        notifyInvalidation(TABLE_ARTICLE_DETAILS)
    }

    override suspend fun clearArticleDetails() {
        database.withTransaction {
            dao.clearArticleDetails()
            readableTextCache.clear()
            pruneOrphanArticlesAndSearch()
            pruneArticleStateHistory()
        }
        notifyAllArticleTextChanged()
        notifyInvalidation(TABLE_ARTICLE_DETAILS)
    }

    /** Saved text, legacy pins and work awaiting delivery are never eviction candidates. */
    suspend fun trimTemporaryBodies(limit: Long): Long {
        val removed = mutableListOf<String>()
        val remaining = database.withTransaction {
            var used = dao.detailBytes()
            if (used > limit) {
                for (candidate in dao.temporaryBodies()) {
                    if (used <= limit) break
                    val entity = dao.readArticleDetail(candidate.id) ?: continue
                    if (decodeArticleDetail(entity.payloadJson)?.isSaved != false) continue
                    dao.clearArticleDetail(candidate.id)
                    readableTextCache.remove(candidate.id)
                    removed.add(candidate.id)
                    used -= candidate.bytes
                }
            }
            used
        }
        if (removed.isNotEmpty()) {
            notifyArticleTextChanged(removed)
            notifyInvalidation(TABLE_ARTICLE_DETAILS)
        }
        return remaining
    }

    suspend fun writePreferences(preferences: UserPreferences) {
        val payload = withContext(processingDispatcher) { encodePreferences(preferences) }
        dao.upsertPreferences(
            PreferencesEntity(payloadJson = payload, writtenAt = System.currentTimeMillis()),
        )
    }

    fun observePreferences() = dao.observePreferences().map { row ->
        row?.let { decodePreferences(it.payloadJson) }
    }.distinctUntilChanged().flowOn(processingDispatcher)

    suspend fun readPreferences(): UserPreferences? = withContext(processingDispatcher) {
        dao.readPreferences()?.let { entity -> decodePreferences(entity.payloadJson) }
    }

    suspend fun searchArticles(query: String, categoryIds: Set<String>?, limit: Int = 20): List<ArticleListItem> {
        val term = query.trim()
        if (term.isEmpty()) return emptyList()
        val ftsQuery = buildFtsMatchQuery(term)
        if (categoryIds == null) {
            return if (ftsQuery != null) {
                dao.searchArticlesFtsAll(ftsQuery, limit)
            } else {
                dao.searchArticles(term, emptyList(), true, limit).map { it.toModel() }
            }
        }
        if (categoryIds.isEmpty()) return emptyList()
        // Room expands IN lists into bind parameters. Bound each query on older SQLite versions.
        val batches = categoryIds.chunked(900)
        if (ftsQuery != null) {
            val matches = batches.flatMap { dao.searchArticlesFtsByCategories(ftsQuery, it, limit) }
            return if (batches.size <= 1) matches else matches.sortedWith(
                compareByDescending<ArticleListItem> { it.displayedAt ?: it.publishedAt }.thenByDescending { it.id },
            ).take(limit)
        }
        val matches = batches.flatMap { dao.searchArticles(term, it, false, limit) }
        val ordered = if (batches.size <= 1) matches else matches.sortedWith(
            compareByDescending<ArticleEntity> { it.displayedAt ?: it.publishedAt }.thenByDescending { it.id },
        )
        return ordered.take(limit).map { it.toModel() }
    }

    private suspend fun pruneOrphanArticlesAndSearch(): Boolean {
        if (dao.pruneOrphanArticles() > 0) {
            dao.pruneOrphanArticleSearchFts()
            ftsMetaCache.clear()
            return true
        }
        return false
    }

    private fun cacheFtsMeta(articleId: String, entry: FtsMetaEntry) {
        if (ftsMetaCache.size >= MAX_FTS_META_CACHE_ENTRIES) ftsMetaCache.clear()
        ftsMetaCache[articleId] = entry
    }

    private suspend fun indexArticleMetadata(articles: List<ArticleEntity>) {
        if (articles.isEmpty()) return
        val db = writableDb()
        for (batch in articles.chunked(500)) {
            val existingById = HashMap<String, FtsMetaEntry>(batch.size * 2)
            val missingIds = mutableListOf<String>()
            for (article in batch) {
                val cached = ftsMetaCache[article.id]
                if (cached != null) existingById[article.id] = cached else missingIds += article.id
            }
            if (missingIds.isNotEmpty()) {
                dao.readArticleSearchMeta(missingIds).forEach { row ->
                    val entry = FtsMetaEntry(
                        title = row.title,
                        excerpt = row.excerpt,
                        contentHash = row.contentText.hashCode(),
                        contentLength = row.contentText.length,
                        contentText = row.contentText,
                    )
                    existingById[row.articleId] = entry
                    cacheFtsMeta(row.articleId, entry)
                }
            }
            val changed = batch.filter { article ->
                val existing = existingById[article.id]
                existing == null ||
                    existing.title != article.title ||
                    existing.excerpt != article.excerpt.orEmpty()
            }
            if (changed.isEmpty()) continue
            val changedExistingIds = changed.mapNotNull { article ->
                if (existingById.containsKey(article.id)) article.id else null
            }
            if (changedExistingIds.isNotEmpty()) {
                dao.deleteArticleSearchFtsByIds(changedExistingIds)
            }
            val entries = changed.map { article ->
                val excerpt = article.excerpt.orEmpty()
                val contentText = existingById[article.id]?.contentText.orEmpty()
                cacheFtsMeta(
                    article.id,
                    FtsMetaEntry(article.title, excerpt, contentText.hashCode(), contentText.length, contentText),
                )
                ArticleSearchFtsEntity(
                    articleId = article.id,
                    title = article.title,
                    excerpt = excerpt,
                    contentText = contentText,
                )
            }
            LocalStoreBulkSql.bulkInsertArticleSearchFts(db, entries)
        }
    }

    private fun stripHtmlForSearch(html: String): String =
        HTML_TAG_REGEX.replace(html, " ").replace(WHITESPACE_REGEX, " ").trim()

    private fun buildFtsMatchQuery(raw: String): String? {
        // Queries containing literal symbols like "50%" or "C++" cannot be
        // represented accurately by unicode61 token prefixes; fall back to
        // exact substring matching across title, excerpt, and cached body.
        val len = raw.length
        val out = StringBuilder(len + 16)
        var tokenCount = 0
        var tokenStart = -1
        for (i in 0 until len) {
            val ch = raw[i]
            if (Character.isLetterOrDigit(ch)) {
                if (tokenStart < 0) tokenStart = i
            } else {
                if (tokenStart >= 0) {
                    if (tokenCount < 12) {
                        if (tokenCount > 0) out.append(' ')
                        out.append(raw, tokenStart, i).append('*')
                        tokenCount += 1
                    }
                    tokenStart = -1
                }
                if (ch != '\'' && ch != '-' && !Character.isWhitespace(ch)) {
                    return null
                }
            }
        }
        if (tokenStart >= 0 && tokenCount < 12) {
            if (tokenCount > 0) out.append(' ')
            out.append(raw, tokenStart, len).append('*')
            tokenCount += 1
        }
        return if (tokenCount == 0) null else out.toString()
    }

    override suspend fun clearAll() {
        database.withTransaction { clearActiveSnapshot() }
        notifyInvalidation("all")
    }

    /**
     * Keep a small grace set of unreferenced watermarks. Observed and durable article state is never
     * counted against that budget. REPLACE rowids give approximate write recency without a new schema.
     * The caller owns a Room transaction so eviction and its response epoch change are indivisible.
     */
    private suspend fun pruneArticleStateHistory() {
        var evicted = false
        // Skip the multi-subquery orphan scan when total revisions fit within the grace budget.
        if (dao.countArticleStateRevisions() > MAX_ORPHAN_ARTICLE_STATES) {
            var beforeRowId: Long? = null
            var retainedOrphans = 0
            do {
                val batch = dao.readOrphanArticleStates(beforeRowId, ARTICLE_STATE_PRUNE_BATCH_SIZE)
                val expired = batch.mapNotNull { row ->
                    if (row.articleId in observedArticleReferences) null
                    else row.articleId.takeIf { ++retainedOrphans > MAX_ORPHAN_ARTICLE_STATES }
                }
                if (expired.isNotEmpty()) {
                    evicted = dao.deleteArticleStateRevisions(expired) > 0 || evicted
                    if (mayHaveReadOverrides.get()) dao.deleteArticleReadOverrides(expired)
                }
                beforeRowId = batch.lastOrNull()?.writeOrder
            } while (beforeRowId != null)
        }

        // Old bulk receipts may have left overrides even without a revision. They are presentation
        // state for retained articles, not a second history of every article ever encountered.
        if (mayHaveReadOverrides.get()) {
            if (dao.countArticleReadOverrides() == 0) {
                mayHaveReadOverrides.set(false)
            } else {
                var beforeRowId: Long? = null
                do {
                    val batch = dao.readOrphanArticleReadOverrides(beforeRowId, ARTICLE_STATE_PRUNE_BATCH_SIZE)
                    val expired = batch.mapNotNull { row -> row.articleId.takeUnless { it in observedArticleReferences } }
                    if (expired.isNotEmpty()) dao.deleteArticleReadOverrides(expired)
                    beforeRowId = batch.lastOrNull()?.writeOrder
                } while (beforeRowId != null)
            }
        }
        if (evicted) articleStateEpoch.incrementAndGet()
    }

    private suspend fun clearActiveSnapshot() {
        articleStateEpoch.incrementAndGet()
        bumpBothLibrarySnapshots()
        mayHaveReadOverrides.set(false)
        mayHavePendingReadMutations.set(false)
        mayHavePendingSavedMutations.set(false)
        lastExpiredDetailSweepMs = 0L
        readableTextCache.clear()
        ftsMetaCache.clear()
        notifyAllArticleTextChanged()
        dao.clearCategories()
        dao.clearFeeds()
        dao.clearArticles()
        dao.clearArticleSearchFts()
        dao.clearArticleQueryEntries()
        dao.clearArticleRemoteKeys()
        dao.clearPendingReadStateMutations()
        dao.clearPendingSavedStateMutations()
        dao.clearArticleStateRevisions()
        dao.clearArticleReadOverrides()
        dao.clearAllArticleDetails()
        dao.clearPreferences()
        dao.clearLegacyOfflineArticles()
        dao.clearCountState()
    }

    override suspend fun clearCategories() = clearTable(TABLE_CATEGORIES)

    override suspend fun clearFeeds() = clearTable(TABLE_FEEDS)

    override suspend fun clearArticleLists() {
        database.withTransaction {
            articleStateEpoch.incrementAndGet()
            dao.clearArticleQueryEntries()
            dao.clearArticleRemoteKeys()
            pruneOrphanArticlesAndSearch()
            pruneArticleStateHistory()
        }
        notifyInvalidation(TABLE_ARTICLES)
    }

    override suspend fun clearFeedAndArticleData() {
        clearFeeds()
        clearCategories()
        clearArticleLists()
    }

    suspend fun clearTable(table: String) {
        database.withTransaction {
            when (table) {
                TABLE_CATEGORIES -> {
                    dao.clearCategories()
                    categoriesSnapshotVersion.incrementAndGet()
                }
                TABLE_FEEDS -> {
                    dao.clearFeeds()
                    feedsSnapshotVersion.incrementAndGet()
                }
                TABLE_ARTICLES -> {
                    dao.clearArticles()
                    dao.clearArticleSearchFts()
                    dao.clearArticleQueryEntries()
                    dao.clearArticleRemoteKeys()
                    ftsMetaCache.clear()
                }

                TABLE_ARTICLE_DETAILS -> {
                    dao.clearArticleDetails()
                    readableTextCache.clear()
                    notifyAllArticleTextChanged()
                }
                TABLE_ARTICLE_READ_OVERRIDES -> {
                    dao.clearArticleReadOverrides()
                    mayHaveReadOverrides.set(false)
                }
                else -> return@withTransaction
            }
            pruneOrphanArticlesAndSearch()
            pruneArticleStateHistory()
        }
        notifyInvalidation(table)
    }

    fun invalidationFlow(): Flow<String> = invalidations

    private fun notifyInvalidation(table: String) {
        _invalidations.tryEmit("${invalidationSeq.incrementAndGet()}:$table")
    }

    private fun CategoryWithCounts.toEntity(cacheOrder: Int): CategoryEntity =
        CategoryEntity(
            id = id,
            userId = userId,
            parentCategoryId = parentCategoryId,
            name = name,
            slug = slug,
            sortOrder = sortOrder,
            createdAt = createdAt,
            updatedAt = updatedAt,
            feedCount = feedCount,
            unreadCount = unreadCount,
            childrenJson = children?.let(::encodeCategoryChildren),
            cacheOrder = cacheOrder,
        )

    private fun CategoryEntity.toModel(): CategoryWithCounts =
        CategoryWithCounts(
            id = id,
            userId = userId,
            parentCategoryId = parentCategoryId,
            name = name,
            slug = slug,
            sortOrder = sortOrder,
            createdAt = createdAt,
            updatedAt = updatedAt,
            feedCount = feedCount,
            unreadCount = unreadCount,
            children = childrenJson?.let(::decodeCategoryChildren),
        )

    private fun FeedWithCounts.toEntity(cacheOrder: Int): FeedEntity =
        FeedEntity(
            id = id,
            userId = userId,
            categoryId = categoryId,
            title = title,
            siteUrl = siteUrl,
            feedUrl = feedUrl,
            faviconUrl = faviconUrl,
            description = description,
            pollingIntervalMinutes = pollingIntervalMinutes,
            lastSyncedAt = lastSyncedAt,
            lastSyncError = lastSyncError,
            lastSyncErrorAt = lastSyncErrorAt,
            syncStatus = syncStatus,
            createdAt = createdAt,
            updatedAt = updatedAt,
            unreadCount = unreadCount,
            cacheOrder = cacheOrder,
        )

    private fun FeedEntity.toModel(): FeedWithCounts =
        FeedWithCounts(
            id = id,
            userId = userId,
            categoryId = categoryId,
            title = title,
            siteUrl = siteUrl,
            feedUrl = feedUrl,
            faviconUrl = faviconUrl,
            description = description,
            pollingIntervalMinutes = pollingIntervalMinutes,
            lastSyncedAt = lastSyncedAt,
            lastSyncError = lastSyncError,
            lastSyncErrorAt = lastSyncErrorAt,
            syncStatus = syncStatus,
            createdAt = createdAt,
            updatedAt = updatedAt,
            unreadCount = unreadCount,
        )

    private fun ArticleListItem.toEntity(): ArticleEntity =
        ArticleEntity(
            id = id,
            feedId = feedId,
            feedTitle = feedTitle,
            feedFaviconUrl = feedFaviconUrl,
            title = title,
            author = author,
            excerpt = excerpt,
            heroImageUrl = heroImageUrl,
            publishedAt = publishedAt,
            displayedAt = displayedAt,
            isRead = isRead,
            isSaved = isSaved,
            contentStatus = contentStatus,
            contentVersion = contentVersion,
            canonicalUrl = canonicalUrl,
        )

    private fun String.toReadOverride(read: Boolean): ArticleReadOverrideEntity =
        ArticleReadOverrideEntity(
            articleId = this,
            read = read,
            updatedAt = System.currentTimeMillis(),
        )

    private fun ArticleEntity.toModel(): ArticleListItem =
        ArticleListItem(
            id = id,
            feedId = feedId,
            feedTitle = feedTitle,
            feedFaviconUrl = feedFaviconUrl,
            title = title,
            author = author,
            excerpt = excerpt,
            heroImageUrl = heroImageUrl,
            publishedAt = publishedAt,
            displayedAt = displayedAt,
            isRead = isRead,
            isSaved = isSaved,
            contentStatus = contentStatus,
            contentVersion = contentVersion,
            canonicalUrl = canonicalUrl,
        )

    companion object {
        private const val SAVED_BACKFILL_KEY = "offline-saved-backfill"
        private const val SQL_BATCH_SIZE = 250
        private const val ABSENT_DETAIL_STAMP = -1L
        private const val MAX_FTS_BODY_CHARS = 65_536
        private const val MAX_FTS_META_CACHE_ENTRIES = 2_000
        private const val EXPIRED_DETAIL_SWEEP_INTERVAL_MS = 60_000L
        private val HTML_TAG_REGEX = Regex("<[^>]+>")
        private val WHITESPACE_REGEX = Regex("\\s+")
        private const val DB_NAME = "selffeed.db"
        const val TABLE_CATEGORIES = LocalTables.CATEGORIES
        const val TABLE_FEEDS = LocalTables.FEEDS
        const val TABLE_ARTICLES = LocalTables.ARTICLES
        const val TABLE_ARTICLE_READ_OVERRIDES = LocalTables.ARTICLE_READ_OVERRIDES
        const val TABLE_ARTICLE_DETAILS = LocalTables.ARTICLE_DETAILS

        private const val MAX_ARTICLE_DETAIL_AGE_MS = 7L * 24 * 60 * 60 * 1000
        private const val MAX_CACHED_ARTICLE_QUERIES = 24
        const val MAX_ORPHAN_ARTICLE_STATES = 256
        private const val ARTICLE_STATE_PRUNE_BATCH_SIZE = 100
    }
}
