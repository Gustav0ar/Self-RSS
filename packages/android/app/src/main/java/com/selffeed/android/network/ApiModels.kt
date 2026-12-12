@file:UseSerializers(FlexibleBooleanSerializer::class)

package com.selffeed.android.network

import kotlinx.serialization.Serializable
import kotlinx.serialization.UseSerializers
import kotlinx.serialization.json.JsonElement

@Serializable
data class ArticleStateSnapshot(
    val id: String,
    val isRead: Boolean,
    val isSaved: Boolean,
    val readRevision: Int,
    val savedRevision: Int,
)

@Serializable
data class ArticleStateLookupResponse(
    val states: List<ArticleStateSnapshot>,
    val missingIds: List<String>,
)

@Serializable
data class ApiEnvelope<T>(
    val data: T,
)

@Serializable
data class ApiListResponse<T>(
    val data: List<T>,
    val cursor: String?,
    val hasMore: Boolean,
)

@Serializable
data class ApiErrorEnvelope(
    val error: ApiError,
)

@Serializable
data class ApiError(
    val code: String,
    val message: String,
)

@Serializable
data class AuthResponse(
    val user: User,
    val tokens: AccessTokenOnly,
)

@Serializable
data class AccessTokenOnly(
    val accessToken: String,
)

@Serializable
data class RefreshData(
    val tokens: AccessTokenOnly,
    val user: User? = null,
)

@Serializable
data class AuthSession(
    val id: String,
    val deviceName: String,
    val clientId: String? = null,
    val ipAddress: String? = null,
    val userAgent: String? = null,
    val createdAt: String,
    val lastSeenAt: String,
    val current: Boolean,
)

@Serializable
data class AuthSessionsResponse(
    val sessions: List<AuthSession>,
)

@Serializable
data class RegistrationStatusResponse(
    val registrationEnabled: Boolean,
)

@Serializable
data class User(
    val id: String,
    val email: String,
    val role: String,
    val isActive: Boolean,
    val createdAt: String? = null,
    val updatedAt: String? = null,
)

@Serializable
data class CategoryTreeResponse(
    val categories: List<CategoryWithCounts>,
    val totalUnread: Int,
)

@Serializable
data class CategoryOrderUpdate(val id: String, val sortOrder: Int)

@Serializable
data class ReorderCategoriesRequest(val updates: List<CategoryOrderUpdate>)

@Serializable
data class ReorderCategoriesResponse(val updatedCount: Int)

@Serializable
data class CategoryWithCounts(
    val id: String,
    val userId: String? = null,
    val parentCategoryId: String? = null,
    val name: String,
    val slug: String,
    val sortOrder: Int,
    val createdAt: String? = null,
    val updatedAt: String? = null,
    val feedCount: Int,
    val unreadCount: Int,
    val children: List<CategoryWithCounts>? = null,
)

@Serializable
data class FeedWithCounts(
    val id: String,
    val userId: String? = null,
    val categoryId: String,
    val title: String,
    val siteUrl: String? = null,
    val feedUrl: String,
    val faviconUrl: String? = null,
    val description: String? = null,
    val pollingIntervalMinutes: Int,
    val lastSyncedAt: String? = null,
    val lastSyncError: String? = null,
    val lastSyncErrorAt: String? = null,
    val syncStatus: String,
    val lifecycleStatus: String? = null,
    val sourceId: String? = null,
    val pendingSourceId: String? = null,
    val pendingFeedUrl: String? = null,
    val sourceState: String? = null,
    val sourceErrorCode: String? = null,
    val sourceErrorDetails: String? = null,
    val lastFetchAt: String? = null,
    val lastSuccessAt: String? = null,
    val nextEligibleFetchAt: String? = null,
    val replacementRequestedAt: String? = null,
    val discovery: FeedDiscovery? = null,
    val createdAt: String? = null,
    val updatedAt: String? = null,
    val unreadCount: Int,
)

@Serializable
data class FeedDiscoveryOption(
    val id: String,
    val requestId: String,
    val url: String,
    val title: String? = null,
    val type: String,
    val expiresAt: String,
)

@Serializable
data class FeedDiscovery(
    val required: Boolean,
    val candidates: List<FeedDiscoveryOption> = emptyList(),
)

@Serializable
data class FeedDiscoveryCandidate(
    val id: String,
    val requestId: String,
    val candidateUrl: String,
    val normalizedCandidateUrl: String,
    val title: String? = null,
    val type: String? = null,
    val status: String,
    val expiresAt: String,
)

@Serializable
data class ArticleListItem(
    val id: String,
    val feedId: String,
    val feedTitle: String,
    val feedFaviconUrl: String? = null,
    val title: String,
    val author: String? = null,
    val excerpt: String? = null,
    val heroImageUrl: String? = null,
    val publishedAt: String? = null,
    val displayedAt: String? = null,
    val isRead: Boolean,
    val isSaved: Boolean = false,
    val readRevision: Int? = null,
    val savedRevision: Int? = null,
    val contentStatus: String = "feed_ready",
    val contentVersion: Int = 1,
    val canonicalUrl: String? = null,
)

@Serializable
data class ArticleMedia(
    val id: String,
    val articleId: String,
    val type: String,
    val provider: String,
    val url: String,
    val embedUrl: String? = null,
    val width: Int? = null,
    val height: Int? = null,
    val position: Int,
)

@Serializable
data class ArticleDetail(
    val id: String,
    val feedId: String,
    val guid: String,
    val canonicalUrl: String? = null,
    val title: String,
    val author: String? = null,
    val excerpt: String? = null,
    val contentHtml: String? = null,
    val contentText: String? = null,
    val heroImageUrl: String? = null,
    val publishedAt: String? = null,
    val fetchedAt: String? = null,
    val hash: String,
    val feedTitle: String,
    val feedFaviconUrl: String? = null,
    val feedSiteUrl: String? = null,
    val media: List<ArticleMedia> = emptyList(),
    val isRead: Boolean,
    val isSaved: Boolean = false,
    val readRevision: Int? = null,
    val savedRevision: Int? = null,
    val isEnriched: Boolean = false,
    val contentStatus: String = "feed_ready",
    val contentVersion: Int = 1,
    val enrichmentQueuedAt: String? = null,
    val enrichmentAttemptedAt: String? = null,
    val enrichedAt: String? = null,
    val enrichmentError: String? = null,
)

internal fun ArticleDetail.toArticleListItem(): ArticleListItem =
    ArticleListItem(
        canonicalUrl = canonicalUrl,
        id = id,
        feedId = feedId,
        feedTitle = feedTitle,
        feedFaviconUrl = feedFaviconUrl,
        title = title,
        author = author,
        excerpt = excerpt,
        heroImageUrl = heroImageUrl,
        publishedAt = publishedAt,
        displayedAt = publishedAt ?: fetchedAt,
        isRead = isRead,
        isSaved = isSaved,
        readRevision = readRevision,
        savedRevision = savedRevision,
        contentStatus = contentStatus,
        contentVersion = contentVersion,
    )

sealed interface ReadStateSyncEvent {
    val eventId: String
    val clientId: String?
    val updatedAt: String
}

data class ArticleReadStateChangedEvent(
    override val eventId: String,
    val articleId: String,
    val feedId: String,
    val isRead: Boolean,
    val source: String,
    val revision: Int? = null,
    override val clientId: String?,
    override val updatedAt: String,
) : ReadStateSyncEvent

data class ArticleSavedStateChangedEvent(
    override val eventId: String,
    val articleId: String,
    val feedId: String,
    val isSaved: Boolean,
    val revision: Int? = null,
    override val clientId: String?,
    override val updatedAt: String,
) : ReadStateSyncEvent

data class ReadCoverageChangedEvent(
    override val eventId: String,
    override val updatedAt: String,
    override val clientId: String?,
) : ReadStateSyncEvent

data class ArticlesMarkedReadEvent(
    override val eventId: String,
    val feedIds: List<String>,
    val scope: ReadStateScope,
    val markedCount: Int,
    override val clientId: String?,
    override val updatedAt: String,
) : ReadStateSyncEvent

data class ArticlesNewEvent(
    override val eventId: String,
    val feedId: String,
    val articleIds: List<String>,
    val count: Int,
    override val updatedAt: String,
    override val clientId: String? = null,
) : ReadStateSyncEvent

data class ArticleUpdatedEvent(
    override val eventId: String,
    val articleId: String,
    val feedId: String,
    val contentStatus: String,
    val contentVersion: Int,
    override val updatedAt: String,
    override val clientId: String? = null,
) : ReadStateSyncEvent

data class RealtimeConnectedEvent(
    override val eventId: String = "connected-${System.currentTimeMillis()}",
    override val updatedAt: String = "",
    override val clientId: String? = null,
) : ReadStateSyncEvent

@Serializable
data class ReadStateScope(
    val feedId: String? = null,
    val categoryId: String? = null,
)

@Serializable
data class ReadStateEventPayload(
    val type: String,
    val eventId: String? = null,
    val articleId: String? = null,
    val feedId: String? = null,
    val isRead: Boolean? = null,
    val isSaved: Boolean? = null,
    val revision: Int? = null,
    val source: String? = null,
    val clientId: String? = null,
    val updatedAt: String? = null,
    val feedIds: List<String>? = null,
    val scope: ReadStateScope? = null,
    val markedCount: Int? = null,
    val articleIds: List<String>? = null,
    val count: Int? = null,
    val contentStatus: String? = null,
    val contentVersion: Int? = null,
) {
    fun toEvent(): ReadStateSyncEvent? = when (type) {
        "article.read_state_changed" -> {
            val validEventId = eventId ?: return null
            val validArticleId = articleId ?: return null
            val validFeedId = feedId ?: return null
            val validIsRead = isRead ?: return null
            val validSource = source ?: return null
            val validUpdatedAt = updatedAt ?: return null
            ArticleReadStateChangedEvent(
                eventId = validEventId,
                articleId = validArticleId,
                feedId = validFeedId,
                isRead = validIsRead,
                source = validSource,
                revision = revision,
                clientId = clientId,
                updatedAt = validUpdatedAt,
            )
        }

        "article.saved_state_changed" -> {
            val validEventId = eventId ?: return null
            val validArticleId = articleId ?: return null
            val validFeedId = feedId ?: return null
            val validIsSaved = isSaved ?: return null
            val validUpdatedAt = updatedAt ?: return null
            ArticleSavedStateChangedEvent(
                eventId = validEventId,
                articleId = validArticleId,
                feedId = validFeedId,
                isSaved = validIsSaved,
                revision = revision,
                clientId = clientId,
                updatedAt = validUpdatedAt,
            )
        }

        "articles.read_changed" -> ReadCoverageChangedEvent(eventId ?: return null, updatedAt ?: return null, clientId)

        "articles.marked_read" -> {
            val validEventId = eventId ?: return null
            val validFeedIds = feedIds ?: return null
            val validMarkedCount = markedCount ?: return null
            val validUpdatedAt = updatedAt ?: return null
            ArticlesMarkedReadEvent(
                eventId = validEventId,
                feedIds = validFeedIds,
                scope = scope ?: ReadStateScope(),
                markedCount = validMarkedCount,
                clientId = clientId,
                updatedAt = validUpdatedAt,
            )
        }

        "articles.new" -> {
            val validEventId = eventId ?: return null
            val validFeedId = feedId ?: return null
            val validArticleIds = articleIds ?: return null
            val validCount = count ?: return null
            val validUpdatedAt = updatedAt ?: return null
            ArticlesNewEvent(
                eventId = validEventId,
                feedId = validFeedId,
                articleIds = validArticleIds,
                count = validCount,
                updatedAt = validUpdatedAt,
            )
        }

        "article.updated" -> {
            val validEventId = eventId ?: return null
            val validArticleId = articleId ?: return null
            val validFeedId = feedId ?: return null
            val validContentStatus = contentStatus ?: return null
            val validContentVersion = contentVersion ?: return null
            val validUpdatedAt = updatedAt ?: return null
            ArticleUpdatedEvent(
                eventId = validEventId,
                articleId = validArticleId,
                feedId = validFeedId,
                contentStatus = validContentStatus,
                contentVersion = validContentVersion,
                updatedAt = validUpdatedAt,
            )
        }

        else -> null
    }
}

@Serializable
data class ReadingSettings(
    val olderDays: Int = 0,
    val groupDuplicates: Boolean = true,
    val readGroupedCopies: Boolean = false,
    val muteUntil: Map<String, Long> = emptyMap(),
    val cacheLimitMb: Int = 500,
    val downloadPolicy: String = "any",
    val mutedKeywords: List<String> = emptyList(),
    val mutedAuthors: List<String> = emptyList(),
    val savedSearches: List<String> = emptyList(),
    val feedModes: Map<String, String> = emptyMap(),
)

@Serializable
data class ReadingPosition(val fraction: Double, val device: String, val paragraph: Int? = null, val recordedAt: Long? = null)

@Serializable
data class HistoryEntry(
    val id: String, val title: String, val feedTitle: String, val openedAt: Long,
    val position: ReadingPosition? = null, val author: String? = null, val excerpt: String? = null,
)

@Serializable
data class UndoReadResult(val count: Int, val feedIds: List<String> = emptyList())

@Serializable
data class PositionResult(val position: ReadingPosition? = null)

@Serializable
data class OlderReadResult(val count: Int, val before: Long, val reviewId: String, val undoId: String? = null)

@Serializable
data class UserPreferences(
    val userId: String? = null,
    val theme: String,
    val fontFamily: String,
    val textSize: Int,
    val density: String,
    val defaultSort: String,
    val hideRead: Boolean,
    val keyboardShortcutsEnabled: Boolean,
    val autoMarkReadMode: String,
    val accentColor: String? = null,
    val reading: ReadingSettings = ReadingSettings(),
    val createdAt: String? = null,
    val updatedAt: String? = null,
)

@Serializable
data class StatsResponse(
    val totalUnread: Int,
    val totalRead: Int,
    val totalFeeds: Int,
    val totalCategories: Int,
    val recentSyncRuns: List<SyncRun> = emptyList(),
    val dailyMetrics: List<DailyMetric> = emptyList(),
)

@Serializable
data class SyncRun(
    val id: String,
    val feedId: String,
    val feedTitle: String? = null,
    val startedAt: String,
    val finishedAt: String? = null,
    val status: String,
    val httpStatus: Int? = null,
    val itemCount: Int = 0,
    val errorMessage: String? = null,
)

@Serializable
data class FeedSyncHistoryResponse(
    val runs: List<SyncRun>,
    val cursor: String? = null,
    val hasMore: Boolean = false,
)

@Serializable
data class DailyMetric(
    val date: String,
    val articlesReadCount: Int,
    val feedsSyncedCount: Int,
    val searchCount: Int,
    val articlesSavedCount: Int = 0,
    val offlineRestoresCount: Int = 0,
    val articlesCompletedCount: Int = 0,
    val feedFailuresCount: Int = 0,
)

@Serializable
data class ProductAnalyticsEvent(
    val id: String,
    val type: String,
    val occurredOn: String,
)

@Serializable
data class RecordProductAnalyticsEventsRequest(
    val events: List<ProductAnalyticsEvent>,
)

@Serializable
data class RecordProductAnalyticsEventsResponse(
    val accepted: Int,
)

@Serializable
data class AppSettingsResponse(
    val registrationLocked: Boolean,
)

@Serializable
data class AdminUsersResponse(
    val users: List<User>,
    val cursor: String? = null,
    val hasMore: Boolean = false,
)

@Serializable
data class AdminCreateUserRequest(
    val email: String,
    val password: String,
    val role: String,
)

@Serializable
data class AdminUpdateUserRequest(
    val role: String? = null,
    val isActive: Boolean? = null,
)

@Serializable
data class AdminResetPasswordRequest(val password: String)

@Serializable
data class SuccessResponse(
    val success: Boolean,
)

@Serializable
data class MarkReadResponse(
    val success: Boolean,
    val applied: Boolean = true,
    val conflict: Boolean = false,
    val duplicate: Boolean = false,
    val read: Boolean? = null,
    val saved: Boolean? = null,
    val revision: Int = 0,
)

@Serializable
data class MarkAllReadResponse(
    val markedCount: Int,
    val feedIds: List<String> = emptyList(),
    val undoId: String? = null,
)

@Serializable
data class SyncResponse(
    val accepted: Boolean? = null,
    val alreadyQueued: Boolean? = null,
    val requestId: String? = null,
    val jobId: String? = null,
    val jobIds: List<String> = emptyList(),
    val syncedCount: Int? = null,
    // Legacy fixtures used a string while queued refresh endpoints return an
    // object. Keep this tolerant; requestId plus the status endpoint are the
    // durable source of truth.
    val status: JsonElement? = null,
    val totalFeeds: Int? = null,
    val syncedFeeds: Int? = null,
    val failedFeeds: Int? = null,
    val skippedFeeds: Int? = null,
    val newArticles: Int? = null,
)

@Serializable
data class FeedSyncScope(
    val feedId: String? = null,
    val categoryId: String? = null,
)

@Serializable
data class FeedSyncAllStatus(
    val requestId: String? = null,
    val status: String? = null,
    val queued: Boolean,
    val running: Boolean,
    val active: Boolean,
    val stale: Boolean,
    val queuedAt: String? = null,
    val startedAt: String? = null,
    val heartbeatAt: String? = null,
    val totalFeeds: Int = 0,
    val completedFeeds: Int = 0,
    val syncedFeeds: Int = 0,
    val failedFeeds: Int = 0,
    val skippedFeeds: Int = 0,
    val pendingFeeds: Int = 0,
    val runningFeeds: Int = 0,
    val deadFeeds: Int = 0,
    val newArticles: Int = 0,
    val articleRevision: Long = 0L,
    val jobId: String? = null,
    val scope: FeedSyncScope = FeedSyncScope(),
    val items: List<FeedSyncItemStatus> = emptyList(),
)

@Serializable
data class FeedSyncItemStatus(
    val feedId: String? = null,
    val sourceId: String? = null,
    val jobId: String? = null,
    val status: String,
    val feedTitle: String? = null,
    val errorCode: String? = null,
    val errorDetails: String? = null,
    val nextEligibleAt: String? = null,
    val publisherRequestStarted: Boolean = false,
    val lastFetchAt: String? = null,
)

@Serializable
data class DiscoverySelectionResponse(
    val candidateId: String,
    val feedId: String,
    val requestId: String,
    val jobId: String? = null,
)

@Serializable
data class EnrichArticleResponse(
    val success: Boolean,
    val reason: String? = null,
    val queued: Boolean? = null,
)

@Serializable
data class OpmlImportSummary(
    val createdCategories: Int,
    val createdFeeds: Int,
    val skippedDuplicates: Int,
    val invalidEntries: Int,
    val warnings: List<OpmlImportWarning> = emptyList(),
)

@Serializable
data class OpmlImportWarning(
    val code: String,
    val message: String,
    val feedUrl: String? = null,
    val categoryPath: List<String>? = null,
)
