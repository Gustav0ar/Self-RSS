package com.selffeed.android.data.local

import com.selffeed.android.network.CategoryWithCounts
import com.selffeed.android.network.StatsResponse
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json

/** Captured before dispatch, then checked inside the transaction accepting a remote count snapshot. */
@ConsistentCopyVisibility
data class CountSnapshotTicket internal constructor(val readEpoch: Long, val hadPendingReads: Boolean)

@Serializable
internal data class ReadCountScope(val feedId: String?, val categoryIds: Set<String>, val includeStats: Boolean)

internal data class CapturedReadScopes(
    val jsonByFeedId: Map<String?, String>,
    val scopeByFeedId: Map<String?, ReadCountScope>,
    val currentState: LocalCountStateEntity,
    val categories: List<CategoryEntity>,
    val parsedChildrenByRootId: Map<String, List<CategoryWithCounts>>,
)

/** Count updates share the caller's Room transaction with the corresponding outbox change. */
internal class LocalCountStore(
    private val dao: LocalStoreDao,
    private val json: Json,
    private val applyBulkFeedDeltas: (Map<String, Int>) -> Unit = {},
) {
    private val childrenSerializer = ListSerializer(CategoryWithCounts.serializer())

    suspend fun capture(): CountSnapshotTicket {
        val snapshot = dao.readCountSnapshot()
        return CountSnapshotTicket(snapshot.readEpoch, snapshot.hadPendingReads)
    }

    suspend fun mayAccept(ticket: CountSnapshotTicket): Boolean =
        !ticket.hadPendingReads && !dao.hasPendingReadStateMutations() && ticket.readEpoch == state().readEpoch

    /** Capture only the baselines this intent can adjust. Replacement and delivery keep this scope. */
    suspend fun captureReadScope(feedId: String?): String {
        val feed = feedId?.let { dao.readFeed(it) }
        val categoryIds = mutableSetOf<String>()
        fun findPath(category: CategoryWithCounts, ancestors: Set<String>) {
            val path = ancestors + category.id
            if (category.id == feed?.categoryId) categoryIds.addAll(path)
            category.children?.forEach { findPath(it, path) }
        }
        dao.readCategories().forEach { root ->
            if (root.id == feed?.categoryId) categoryIds.add(root.id)
            root.childrenJson?.let { runCatching { json.decodeFromString(childrenSerializer, it) }.getOrNull() }
                ?.forEach { findPath(it, setOf(root.id)) }
        }
        val current = state()
        return json.encodeToString(
            ReadCountScope.serializer(),
            ReadCountScope(feed?.id, categoryIds, current.totalRead != null && current.totalUnread != null),
        )
    }

    /** Keep signed totals internally: clamping each edit would make a rejected edit change the baseline. */
    suspend fun recordLocalReadChange(scopeJson: String?, before: Boolean?, after: Boolean?) {
        val scope = scopeJson?.let { runCatching { json.decodeFromString(ReadCountScope.serializer(), it) }.getOrNull() }
        val delta = if (before == null || after == null || before == after) 0 else if (after) -1 else 1
        val current = state()
        dao.upsertCountState(current.copy(
            readEpoch = current.readEpoch + 1,
            totalRead = current.totalRead?.let { if (scope?.includeStats == true) it - delta else it },
            totalUnread = current.totalUnread?.let { if (scope?.includeStats == true) it + delta else it },
        ))
        if (delta == 0 || scope == null) return
        scope.feedId?.let { dao.applyFeedUnreadDelta(it, delta) }
        fun adjust(category: CategoryWithCounts): CategoryWithCounts = category.copy(
            unreadCount = category.unreadCount + if (category.id in scope.categoryIds) delta else 0,
            children = category.children?.map(::adjust),
        )
        val changed = dao.readCategories().mapNotNull { category ->
            val children = category.childrenJson?.let { runCatching { json.decodeFromString(childrenSerializer, it) }.getOrNull() }
            val adjusted = children?.map(::adjust)
            if (category.id !in scope.categoryIds && adjusted == children) null else category.copy(
                unreadCount = category.unreadCount + if (category.id in scope.categoryIds) delta else 0,
                childrenJson = adjusted?.let { json.encodeToString(childrenSerializer, it) } ?: category.childrenJson,
            )
        }
        if (changed.isNotEmpty()) dao.upsertCategories(changed)
    }

    fun decodeReadScope(raw: String?): ReadCountScope? =
        raw?.let { runCatching { json.decodeFromString(ReadCountScope.serializer(), it) }.getOrNull() }

    /** Batch-capture read scopes plus preloaded count state & decoded categories for zero-re-read bulk updates. */
    suspend fun captureReadScopesBatch(feedIds: Collection<String?>): CapturedReadScopes {
        val distinctFeedIds = feedIds.toSet()
        val current = state()
        val includeStats = current.totalRead != null && current.totalUnread != null
        val feedsById = dao.readFeeds().associateBy { it.id }
        val categories = dao.readCategories()
        val parsedChildrenByRootId = mutableMapOf<String, List<CategoryWithCounts>>()
        val categoryAncestors = buildCategoryAncestorMap(categories, parsedChildrenByRootId)
        val jsonByFeedId = HashMap<String?, String>(distinctFeedIds.size * 2)
        val scopeByFeedId = HashMap<String?, ReadCountScope>(distinctFeedIds.size * 2)
        for (feedId in distinctFeedIds) {
            val feed = feedId?.let(feedsById::get)
            val categoryIds = feed?.categoryId?.let(categoryAncestors::get).orEmpty()
            val scope = ReadCountScope(feed?.id, categoryIds, includeStats)
            scopeByFeedId[feedId] = scope
            jsonByFeedId[feedId] = json.encodeToString(ReadCountScope.serializer(), scope)
        }
        return CapturedReadScopes(
            jsonByFeedId = jsonByFeedId,
            scopeByFeedId = scopeByFeedId,
            currentState = current,
            categories = categories,
            parsedChildrenByRootId = parsedChildrenByRootId,
        )
    }

    /** Apply a batch of local read transitions using already-loaded scopes, count state, and categories. */
    suspend fun recordBatchedLocalReadChanges(
        changes: List<Triple<ReadCountScope?, Boolean?, Boolean?>>,
        preloaded: CapturedReadScopes,
    ) {
        if (changes.isEmpty()) return
        val current = preloaded.currentState
        var statsDelta = 0
        val feedDeltas = mutableMapOf<String, Int>()
        val categoryDeltas = mutableMapOf<String, Int>()

        for ((scope, before, after) in changes) {
            val delta = if (before == null || after == null || before == after) 0 else if (after) -1 else 1
            if (delta == 0 || scope == null) continue
            if (scope.includeStats) statsDelta += delta
            scope.feedId?.let { feedId -> feedDeltas[feedId] = (feedDeltas[feedId] ?: 0) + delta }
            scope.categoryIds.forEach { categoryId ->
                categoryDeltas[categoryId] = (categoryDeltas[categoryId] ?: 0) + delta
            }
        }

        dao.upsertCountState(current.copy(
            readEpoch = current.readEpoch + changes.size,
            totalRead = current.totalRead?.let { it - statsDelta },
            totalUnread = current.totalUnread?.let { it + statsDelta },
        ))

        if (feedDeltas.isNotEmpty()) {
            applyBulkFeedDeltas(feedDeltas)
        }

        if (categoryDeltas.values.any { it != 0 }) {
            fun adjust(category: CategoryWithCounts): CategoryWithCounts {
                val catDelta = categoryDeltas[category.id] ?: 0
                val children = category.children
                val adjustedChildren = children?.map(::adjust)
                return if (catDelta == 0 && adjustedChildren == children) {
                    category
                } else {
                    category.copy(
                        unreadCount = category.unreadCount + catDelta,
                        children = adjustedChildren,
                    )
                }
            }
            val changed = preloaded.categories.mapNotNull { category ->
                val catDelta = categoryDeltas[category.id] ?: 0
                val children = preloaded.parsedChildrenByRootId[category.id]
                val adjusted = children?.map(::adjust)
                if (catDelta == 0 && adjusted == children) null else category.copy(
                    unreadCount = category.unreadCount + catDelta,
                    childrenJson = adjusted?.let { json.encodeToString(childrenSerializer, it) } ?: category.childrenJson,
                )
            }
            if (changed.isNotEmpty()) dao.upsertCategories(changed)
        }
    }

    private fun buildCategoryAncestorMap(
        roots: List<CategoryEntity>,
        parsedChildrenOut: MutableMap<String, List<CategoryWithCounts>>,
    ): Map<String, Set<String>> {
        val ancestorsByCategory = mutableMapOf<String, Set<String>>()
        fun visit(category: CategoryWithCounts, ancestors: Set<String>) {
            val path = ancestors + category.id
            ancestorsByCategory[category.id] = path
            category.children?.forEach { visit(it, path) }
        }
        roots.forEach { root ->
            val rootPath = setOf(root.id)
            ancestorsByCategory[root.id] = rootPath
            root.childrenJson?.let { runCatching { json.decodeFromString(childrenSerializer, it) }.getOrNull() }
                ?.let { decoded ->
                    parsedChildrenOut[root.id] = decoded
                    decoded.forEach { visit(it, rootPath) }
                }
        }
        return ancestorsByCategory
    }

    /** A deleted feed no longer contributes to any count baseline, even if delivery later fails. */
    suspend fun forgetFeedScope(feedId: String) {
        val retired = json.encodeToString(ReadCountScope.serializer(), ReadCountScope(null, emptySet(), false))
        dao.readPendingReadStateMutations().forEach { mutation ->
            val scope = mutation.countScopeJson?.let { runCatching { json.decodeFromString(ReadCountScope.serializer(), it) }.getOrNull() }
            if (scope?.feedId == feedId) {
                dao.upsertPendingReadStateMutation(mutation.copy(countScopeJson = retired))
            }
        }
    }

    /** Remote state is a freshness hint for totals; it is not another local count delta. */
    suspend fun invalidateCountSnapshot() {
        val current = state()
        dao.upsertCountState(current.copy(readEpoch = current.readEpoch + 1))
    }

    suspend fun writeStats(stats: StatsResponse, ticket: CountSnapshotTicket): StatsResponse? {
        val current = state()
        val accept = mayAccept(ticket)
        dao.upsertCountState(current.copy(
            statsJson = json.encodeToString(StatsResponse.serializer(), stats),
            totalRead = if (accept) stats.totalRead else current.totalRead,
            totalUnread = if (accept) stats.totalUnread else current.totalUnread,
        ))
        return readStats()
    }

    suspend fun readStats(): StatsResponse? {
        val current = state()
        val read = current.totalRead ?: return null
        val unread = current.totalUnread ?: return null
        return current.statsJson?.let { raw ->
            runCatching { json.decodeFromString(StatsResponse.serializer(), raw) }.getOrNull()
                ?.copy(totalRead = read.coerceAtLeast(0), totalUnread = unread.coerceAtLeast(0))
        }
    }

    private suspend fun state(): LocalCountStateEntity = dao.readCountState() ?: LocalCountStateEntity()

}
