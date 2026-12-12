package com.selffeed.android.data.local

import androidx.room.Dao
import androidx.room.Database
import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.Embedded
import androidx.room.Fts4
import androidx.room.FtsOptions
import androidx.room.Index
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.RoomWarnings
import androidx.room.RoomDatabase
import androidx.paging.PagingSource
import com.selffeed.android.data.repository.LocalArticleState
import com.selffeed.android.network.ArticleListItem
import kotlinx.coroutines.flow.Flow

/** Joined projection only. It does not add a persistent schema or decode reader bodies. */
data class LocalArticleStateRow(val articleId: String, @Embedded val state: LocalArticleState)

data class SavedArticleContentRow(val id: String, val textState: TextState?)

data class ArticleSearchBodyRow(val articleId: String, val contentText: String)

data class ArticleSearchMetaRow(
    val articleId: String,
    val title: String,
    val excerpt: String,
    val contentText: String,
)

data class CountSnapshotRow(
    val readEpoch: Long,
    val hadPendingReads: Boolean,
)

data class ArticleDetailWithStateRow(
    val id: String,
    val feedId: String?,
    val payloadJson: String,
    val writtenAt: Long,
    val readRevision: Int?,
    val savedRevision: Int?,
    val confirmedReadState: Boolean?,
    val confirmedSavedState: Boolean?,
    val pendingRead: Boolean?,
    val pendingSaved: Boolean?,
)

object LocalTables {
    const val CATEGORIES = "categories"
    const val FEEDS = "feeds"
    const val ARTICLES = "articles"
    const val ARTICLE_SEARCH_FTS = "article_search_fts"
    const val ARTICLE_QUERY_ENTRIES = "article_query_entries"
    const val ARTICLE_REMOTE_KEYS = "article_remote_keys"
    const val PENDING_READ_STATE_MUTATIONS = "pending_read_state_mutations"
    const val PENDING_SAVED_STATE_MUTATIONS = "pending_saved_state_mutations"
    const val ARTICLE_STATE_REVISIONS = "article_state_revisions"
    const val ARTICLE_READ_OVERRIDES = "article_read_overrides"
    const val ARTICLE_DETAILS = "article_details"
    const val PREFERENCES = "preferences"
    const val CURRENT_LOCAL_OWNER = "current_local_owner"
    const val ARCHIVED_READ_STATE_MUTATIONS = "archived_read_state_mutations"
    const val ARCHIVED_SAVED_STATE_MUTATIONS = "archived_saved_state_mutations"
    const val LEGACY_OFFLINE_ARTICLES = "legacy_offline_articles"
    const val LOCAL_COUNT_STATE = "local_count_state"
}

@Entity(
    tableName = LocalTables.CATEGORIES,
    indices = [Index("parentCategoryId")],
)
data class CategoryEntity(
    @PrimaryKey val id: String,
    val userId: String?,
    val parentCategoryId: String?,
    val name: String,
    val slug: String,
    val sortOrder: Int,
    val createdAt: String?,
    val updatedAt: String?,
    val feedCount: Int,
    val unreadCount: Int,
    val childrenJson: String?,
    val cacheOrder: Int,
)

@Entity(
    tableName = LocalTables.FEEDS,
    indices = [Index("categoryId")],
)
data class FeedEntity(
    @PrimaryKey val id: String,
    val userId: String?,
    val categoryId: String,
    val title: String,
    val siteUrl: String?,
    val feedUrl: String,
    val faviconUrl: String?,
    val description: String?,
    val pollingIntervalMinutes: Int,
    val lastSyncedAt: String?,
    val lastSyncError: String?,
    val lastSyncErrorAt: String?,
    val syncStatus: String,
    val createdAt: String?,
    val updatedAt: String?,
    val unreadCount: Int,
    val cacheOrder: Int,
)

@Entity(
    tableName = LocalTables.ARTICLES,
    indices = [
        Index("feedId"),
        Index("displayedAt"),
        Index("publishedAt"),
        Index(
            value = ["isSaved", "isRead", "displayedAt", "publishedAt", "id"],
            orders = [
                Index.Order.DESC,
                Index.Order.ASC,
                Index.Order.DESC,
                Index.Order.DESC,
                Index.Order.DESC,
            ],
        ),
        Index(value = ["feedId", "isRead"]),
        Index(
            value = ["displayedAt", "publishedAt", "id"],
            orders = [Index.Order.DESC, Index.Order.DESC, Index.Order.DESC],
        ),
    ],
)
data class ArticleEntity(
    @PrimaryKey val id: String,
    val feedId: String,
    val feedTitle: String,
    val feedFaviconUrl: String?,
    val title: String,
    val author: String?,
    val excerpt: String?,
    val heroImageUrl: String?,
    val publishedAt: String?,
    val displayedAt: String?,
    val isRead: Boolean,
    val isSaved: Boolean = false,
    val contentStatus: String,
    val contentVersion: Int,
    val canonicalUrl: String? = null,
)

/**
 * Full-text search index over cached article titles, excerpts, and offline bodies.
 * Uses SQLite FTS4 + Unicode61 tokenizer for fast, accent-insensitive offline search
 * across all supported Android API levels without bundling an extra SQLite binary.
 */
@Fts4(tokenizer = FtsOptions.TOKENIZER_UNICODE61)
@Entity(tableName = LocalTables.ARTICLE_SEARCH_FTS)
data class ArticleSearchFtsEntity(
    val articleId: String,
    val title: String,
    val excerpt: String,
    val contentText: String,
)

@Entity(
    tableName = LocalTables.ARTICLE_QUERY_ENTRIES,
    primaryKeys = ["queryKey", "articleId"],
    indices = [
        Index("queryKey"),
        Index("articleId"),
        Index("position"),
        Index(value = ["queryKey", "position"]),
    ],
)
data class ArticleQueryEntryEntity(
    val queryKey: String,
    val articleId: String,
    val position: Int,
)

@Entity(tableName = LocalTables.ARTICLE_REMOTE_KEYS)
data class ArticleRemoteKeyEntity(
    @PrimaryKey val queryKey: String,
    val nextCursor: String?,
    val endReached: Boolean,
    val updatedAt: Long,
)

@Entity(tableName = LocalTables.PENDING_READ_STATE_MUTATIONS)
data class PendingReadStateMutationEntity(
    @PrimaryKey val articleId: String,
    val read: Boolean,
    @ColumnInfo(defaultValue = "''") val mutationId: String,
    @ColumnInfo(defaultValue = "'manual'") val source: String,
    val baseRevision: Int?,
    val previousState: Boolean?,
    val updatedAt: Long,
    val countScopeJson: String? = null,
)

@Entity(tableName = LocalTables.PENDING_SAVED_STATE_MUTATIONS)
data class PendingSavedStateMutationEntity(
    @PrimaryKey val articleId: String,
    val saved: Boolean,
    val mutationId: String,
    val baseRevision: Int?,
    val previousState: Boolean?,
    val updatedAt: Long,
)

/** The single active snapshot's durable session identity, independent of token rotation. */
@Entity(tableName = LocalTables.CURRENT_LOCAL_OWNER)
data class LocalOwnerEntity(
    @PrimaryKey val key: String = "current",
    val ownerId: String,
    val apiBaseUrl: String,
    val userId: String? = null,
)

/** Historical outboxes never participate in active drains or presentation overlays. */
@Entity(tableName = LocalTables.ARCHIVED_READ_STATE_MUTATIONS, primaryKeys = ["ownerId", "articleId"])
data class ArchivedReadStateMutationEntity(
    val ownerId: String,
    val apiBaseUrl: String,
    val userId: String?,
    @field:SuppressWarnings(RoomWarnings.PRIMARY_KEY_FROM_EMBEDDED_IS_DROPPED)
    @Embedded val mutation: PendingReadStateMutationEntity,
)

@Entity(tableName = LocalTables.ARCHIVED_SAVED_STATE_MUTATIONS, primaryKeys = ["ownerId", "articleId"])
data class ArchivedSavedStateMutationEntity(
    val ownerId: String,
    val apiBaseUrl: String,
    val userId: String?,
    @field:SuppressWarnings(RoomWarnings.PRIMARY_KEY_FROM_EMBEDDED_IS_DROPPED)
    @Embedded val mutation: PendingSavedStateMutationEntity,
)

/** Early version 6 used local offline pins, which are distinct from server bookmarks. */
@Entity(tableName = LocalTables.LEGACY_OFFLINE_ARTICLES)
data class LegacyOfflineArticleEntity(
    @PrimaryKey val articleId: String,
    val savedAt: Long,
)

@Entity(tableName = LocalTables.ARTICLE_STATE_REVISIONS)
data class ArticleStateRevisionEntity(
    @PrimaryKey val articleId: String,
    val readRevision: Int?,
    val savedRevision: Int?,
    val confirmedReadState: Boolean? = null,
    val confirmedSavedState: Boolean? = null,
    val lastReadMutationId: String? = null,
    val lastSavedMutationId: String? = null,
    val articleFeedId: String? = null,
)

@Entity(tableName = LocalTables.LOCAL_COUNT_STATE)
data class LocalCountStateEntity(
    @PrimaryKey val key: String = "current",
    val readEpoch: Long = 0,
    val statsJson: String? = null,
    val totalRead: Int? = null,
    val totalUnread: Int? = null,
)

@Entity(tableName = LocalTables.PREFERENCES)
data class PreferencesEntity(
    @PrimaryKey val key: String = "current",
    val payloadJson: String,
    val writtenAt: Long,
)

/** A durable presentation overlay that does not invalidate article paging rows. */
@Entity(tableName = LocalTables.ARTICLE_READ_OVERRIDES)
data class ArticleReadOverrideEntity(
    @PrimaryKey val articleId: String,
    val read: Boolean,
    val updatedAt: Long,
)

@Entity(
    tableName = LocalTables.ARTICLE_DETAILS,
    indices = [Index("feedId"), Index("writtenAt"), Index("payloadBytes"), Index("id", "textState")],
)
data class ArticleDetailEntity(
    @PrimaryKey val id: String,
    val feedId: String?,
    val payloadJson: String,
    val writtenAt: Long,
    @ColumnInfo(defaultValue = "0") val payloadBytes: Long = payloadJson.toByteArray().size.toLong(),
    @ColumnInfo(defaultValue = "'MISSING'") val textState: TextState = storedTextState(payloadJson),
) {
    // Only read/saved flags change here. New article content always constructs a fresh row.
    fun withPayload(payload: String) = copy(payloadJson = payload, payloadBytes = payload.toByteArray().size.toLong())
}

data class CachedBodySize(val id: String, val bytes: Long)

data class SavedArticleSnapshot(val articleId: String, val savedRevision: Int?)

data class ScopedArticleState(
    @androidx.room.Embedded val state: ArticleStateRevisionEntity,
    val feedId: String?,
    val cachedReadState: Boolean?,
    val hasStateRecord: Boolean,
)

/** Eviction ordering only; rowid is not a persistent timestamp or domain identity. */
data class OrphanArticleStateRow(val articleId: String, val writeOrder: Long)

// The primary key lookup would also visit each row containing the article payload.
private const val SAVED_CONTENT_QUERY = """
    SELECT articles.id, article_details.textState
    FROM articles
    LEFT JOIN article_details INDEXED BY index_article_details_id_textState
        ON article_details.id = articles.id
    WHERE articles.isSaved = 1
"""

@Dao
interface LocalStoreDao {
    @Query("SELECT * FROM current_local_owner WHERE `key` = 'current'")
    suspend fun readOwner(): LocalOwnerEntity?

    @Query("SELECT * FROM local_count_state WHERE `key` = 'current'")
    suspend fun readCountState(): LocalCountStateEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertCountState(state: LocalCountStateEntity)

    @Query("SELECT EXISTS(SELECT 1 FROM pending_read_state_mutations)")
    suspend fun hasPendingReadStateMutations(): Boolean

    @Query("SELECT EXISTS(SELECT 1 FROM pending_saved_state_mutations)")
    suspend fun hasPendingSavedStateMutations(): Boolean

    @Query("""
        SELECT COALESCE((SELECT readEpoch FROM local_count_state WHERE `key` = 'current'), 0) AS readEpoch,
               EXISTS(SELECT 1 FROM pending_read_state_mutations) AS hadPendingReads
    """)
    suspend fun readCountSnapshot(): CountSnapshotRow

    @Query("SELECT * FROM feeds WHERE id = :feedId")
    suspend fun readFeed(feedId: String): FeedEntity?

    @Query("DELETE FROM feeds WHERE id = :feedId")
    suspend fun deleteFeed(feedId: String)

    @Query("UPDATE feeds SET unreadCount = unreadCount + :delta WHERE id = :feedId")
    suspend fun applyFeedUnreadDelta(feedId: String, delta: Int)

    @Query("DELETE FROM local_count_state")
    suspend fun clearCountState()

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertOwner(owner: LocalOwnerEntity)

    @Query("""
        INSERT INTO archived_read_state_mutations
            (ownerId, apiBaseUrl, userId, articleId, read, mutationId, source, baseRevision, previousState, updatedAt, countScopeJson)
        SELECT :ownerId, :apiBaseUrl, :userId, articleId, read, mutationId, source, baseRevision, previousState, updatedAt, countScopeJson
        FROM pending_read_state_mutations
    """)
    suspend fun archiveReadStateMutations(ownerId: String, apiBaseUrl: String, userId: String?)

    @Query("""
        INSERT INTO archived_saved_state_mutations
            (ownerId, apiBaseUrl, userId, articleId, saved, mutationId, baseRevision, previousState, updatedAt)
        SELECT :ownerId, :apiBaseUrl, :userId, articleId, saved, mutationId, baseRevision, previousState, updatedAt
        FROM pending_saved_state_mutations
    """)
    suspend fun archiveSavedStateMutations(ownerId: String, apiBaseUrl: String, userId: String?)

    @Query("SELECT * FROM archived_read_state_mutations WHERE ownerId = :ownerId ORDER BY updatedAt, articleId")
    suspend fun readArchivedReadStateMutations(ownerId: String): List<ArchivedReadStateMutationEntity>

    @Query("SELECT * FROM archived_saved_state_mutations WHERE ownerId = :ownerId ORDER BY updatedAt, articleId")
    suspend fun readArchivedSavedStateMutations(ownerId: String): List<ArchivedSavedStateMutationEntity>

    @Query("""
        SELECT EXISTS(SELECT 1 FROM archived_read_state_mutations WHERE ownerId = :ownerId)
            OR EXISTS(SELECT 1 FROM archived_saved_state_mutations WHERE ownerId = :ownerId)
    """)
    suspend fun hasArchivedOwner(ownerId: String): Boolean

    @Query("SELECT EXISTS(SELECT 1 FROM legacy_offline_articles WHERE articleId = :articleId)")
    suspend fun isLegacyOfflineArticle(articleId: String): Boolean

    @Query("DELETE FROM legacy_offline_articles WHERE articleId = :articleId")
    suspend fun removeLegacyOfflineArticle(articleId: String)

    @Query("DELETE FROM legacy_offline_articles")
    suspend fun clearLegacyOfflineArticles()

    @Query("SELECT (SELECT COUNT(*) FROM pending_read_state_mutations) + (SELECT COUNT(*) FROM pending_saved_state_mutations)")
    fun observePendingArticleChanges(): Flow<Int>

    @Query("SELECT * FROM article_details WHERE id = :articleId LIMIT 1")
    fun observeArticleDetail(articleId: String): Flow<ArticleDetailEntity?>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertCategories(categories: List<CategoryEntity>)

    @Query("SELECT * FROM categories ORDER BY sortOrder ASC, cacheOrder ASC, name ASC")
    suspend fun readCategories(): List<CategoryEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertFeeds(feeds: List<FeedEntity>)

    @Query("SELECT * FROM feeds ORDER BY cacheOrder ASC, title ASC")
    suspend fun readFeeds(): List<FeedEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertArticles(articles: List<ArticleEntity>)

    @Query("SELECT * FROM articles WHERE id = :articleId LIMIT 1")
    suspend fun readArticle(articleId: String): ArticleEntity?

    @Query("SELECT * FROM articles WHERE id IN (:articleIds)")
    suspend fun readArticlesByIds(articleIds: List<String>): List<ArticleEntity>

    @Query(SAVED_CONTENT_QUERY)
    suspend fun readSavedArticleContent(): List<SavedArticleContentRow>

    @Query(SAVED_CONTENT_QUERY)
    fun observeSavedArticleContent(): Flow<List<SavedArticleContentRow>>

    @Query("""
        SELECT articles.id FROM articles
        LEFT JOIN article_details ON article_details.id = articles.id
        WHERE article_details.id IS NULL
        ORDER BY articles.isSaved DESC,
                 articles.isRead ASC,
                 COALESCE(articles.displayedAt, articles.publishedAt) DESC,
                 articles.id DESC
        LIMIT :limit
    """)
    suspend fun readArticleIdsMissingDetails(limit: Int): List<String>

    @Query("""
        SELECT * FROM article_details
        ORDER BY writtenAt DESC
        LIMIT :limit
    """)
    suspend fun readRecentArticleDetails(limit: Int): List<ArticleDetailEntity>

    @Query("""
        SELECT id FROM articles
        WHERE (:allFeeds OR feedId IN (:feedIds))
          AND (NOT :unreadOnly OR isRead = 0)
          AND (NOT :savedOnly OR isSaved = 1)
        ORDER BY CASE WHEN :oldest THEN COALESCE(displayedAt, publishedAt) END ASC,
                 CASE WHEN NOT :oldest THEN COALESCE(displayedAt, publishedAt) END DESC, id DESC
    """)
    suspend fun cachedArticleIds(feedIds: List<String>, allFeeds: Boolean, unreadOnly: Boolean, savedOnly: Boolean, oldest: Boolean): List<String>

    @Query("UPDATE articles SET isSaved = :saved WHERE id = :articleId AND isSaved != :saved")
    suspend fun updateArticleSavedState(articleId: String, saved: Boolean)

    @Query("UPDATE articles SET isSaved = :saved WHERE id IN (:articleIds) AND isSaved != :saved")
    suspend fun updateArticlesSavedState(articleIds: List<String>, saved: Boolean)

    @Query("UPDATE articles SET isRead = :read WHERE id = :articleId AND isRead != :read")
    suspend fun updateArticleReadState(articleId: String, read: Boolean)

    @Query("UPDATE articles SET isRead = :read WHERE id IN (:articleIds) AND isRead != :read")
    suspend fun updateArticlesReadState(articleIds: List<String>, read: Boolean)

    @Query(
        """
        SELECT articles.*, NULL AS readRevision, NULL AS savedRevision FROM article_search_fts
        INNER JOIN articles ON articles.id = article_search_fts.articleId
        WHERE article_search_fts MATCH :ftsQuery
        ORDER BY COALESCE(articles.displayedAt, articles.publishedAt) DESC, articles.id DESC
        LIMIT :limit
        """,
    )
    suspend fun searchArticlesFtsAll(
        ftsQuery: String,
        limit: Int,
    ): List<ArticleListItem>

    @Query(
        """
        SELECT articles.*, NULL AS readRevision, NULL AS savedRevision FROM article_search_fts
        INNER JOIN articles ON articles.id = article_search_fts.articleId
        WHERE article_search_fts MATCH :ftsQuery
          AND articles.feedId IN (SELECT id FROM feeds WHERE categoryId IN (:categoryIds))
        ORDER BY COALESCE(articles.displayedAt, articles.publishedAt) DESC, articles.id DESC
        LIMIT :limit
        """,
    )
    suspend fun searchArticlesFtsByCategories(
        ftsQuery: String,
        categoryIds: List<String>,
        limit: Int,
    ): List<ArticleListItem>

    @Insert
    suspend fun insertArticleSearchFts(entries: List<ArticleSearchFtsEntity>)

    @Query("SELECT articleId, contentText FROM article_search_fts WHERE articleId IN (:articleIds)")
    suspend fun readArticleSearchBodies(articleIds: List<String>): List<ArticleSearchBodyRow>

    @Query("SELECT articleId, title, excerpt, contentText FROM article_search_fts WHERE articleId IN (:articleIds)")
    suspend fun readArticleSearchMeta(articleIds: List<String>): List<ArticleSearchMetaRow>

    @Query("DELETE FROM article_search_fts WHERE articleId IN (:articleIds)")
    suspend fun deleteArticleSearchFtsByIds(articleIds: List<String>)

    @Query("DELETE FROM article_search_fts WHERE articleId NOT IN (SELECT id FROM articles)")
    suspend fun pruneOrphanArticleSearchFts()

    @Query("DELETE FROM article_search_fts")
    suspend fun clearArticleSearchFts()

    @Query(
        """
        SELECT articles.* FROM articles
        LEFT JOIN feeds ON feeds.id = articles.feedId
        WHERE (:allCategories OR feeds.categoryId IN (:categoryIds))
          AND (instr(lower(articles.title), lower(:query)) > 0
               OR instr(lower(articles.excerpt), lower(:query)) > 0
               OR EXISTS (
                   SELECT 1 FROM article_search_fts
                   WHERE article_search_fts.articleId = articles.id
                     AND instr(lower(article_search_fts.contentText), lower(:query)) > 0
               ))
        ORDER BY COALESCE(articles.displayedAt, articles.publishedAt) DESC, articles.id DESC
        LIMIT :limit
        """,
    )
    suspend fun searchArticles(query: String, categoryIds: List<String>, allCategories: Boolean, limit: Int): List<ArticleEntity>

    @Query(
        """
        SELECT articles.*, NULL AS readRevision, NULL AS savedRevision FROM article_query_entries
        INNER JOIN articles ON articles.id = article_query_entries.articleId
        WHERE article_query_entries.queryKey = :queryKey
          AND (:ownerId IS NULL OR EXISTS (SELECT 1 FROM current_local_owner WHERE `key` = 'current' AND ownerId = :ownerId))
        ORDER BY article_query_entries.position ASC
        """,
    )
    fun articlePagingSource(queryKey: String, ownerId: String?): PagingSource<Int, ArticleListItem>

    @Query(
        """
        SELECT articles.*, NULL AS readRevision, NULL AS savedRevision FROM articles
        WHERE isSaved = 1
          AND (
            NOT :unreadOnly
            OR isRead = 0
            OR (:queryKey IS NOT NULL AND id IN (SELECT articleId FROM article_query_entries WHERE queryKey = :queryKey))
          )
          AND (:ownerId IS NULL OR EXISTS (SELECT 1 FROM current_local_owner WHERE `key` = 'current' AND ownerId = :ownerId))
        ORDER BY CASE WHEN :oldest THEN COALESCE(displayedAt, publishedAt) END ASC,
                 CASE WHEN :oldest THEN id END ASC,
                 COALESCE(displayedAt, publishedAt) DESC, id DESC
        """,
    )
    fun savedArticlePagingSource(
        ownerId: String?,
        unreadOnly: Boolean,
        oldest: Boolean,
        queryKey: String? = null,
    ): PagingSource<Int, ArticleListItem>

    @Query(
        """
        SELECT articles.id AS articleId, article_state_revisions.savedRevision
        FROM articles
        LEFT JOIN article_state_revisions ON article_state_revisions.articleId = articles.id
        WHERE articles.isSaved = 1 AND (NOT :unreadOnly OR articles.isRead = 0)
          AND articles.id NOT IN (SELECT articleId FROM article_query_entries WHERE queryKey = :queryKey)
          AND articles.id NOT IN (SELECT articleId FROM pending_saved_state_mutations)
        ORDER BY articles.id
        """,
    )
    suspend fun savedArticlesMissingFromQuery(queryKey: String, unreadOnly: Boolean): List<SavedArticleSnapshot>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertArticleQueryEntries(entries: List<ArticleQueryEntryEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertArticleRemoteKey(remoteKey: ArticleRemoteKeyEntity)

    @Query("SELECT * FROM article_remote_keys WHERE queryKey = :queryKey LIMIT 1")
    suspend fun readArticleRemoteKey(queryKey: String): ArticleRemoteKeyEntity?

    @Query("SELECT COALESCE(MAX(position), -1) FROM article_query_entries WHERE queryKey = :queryKey")
    suspend fun maxArticleQueryPosition(queryKey: String): Int

    @Query("SELECT articleId FROM article_query_entries WHERE queryKey = :queryKey ORDER BY position ASC")
    suspend fun readArticleQueryEntryIds(queryKey: String): List<String>

    @Query("DELETE FROM article_query_entries WHERE queryKey = :queryKey")
    suspend fun clearArticleQueryEntries(queryKey: String)

    @Query("DELETE FROM article_remote_keys WHERE queryKey = :queryKey")
    suspend fun clearArticleRemoteKey(queryKey: String)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertPendingReadStateMutation(mutation: PendingReadStateMutationEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertPendingReadStateMutations(mutations: List<PendingReadStateMutationEntity>)

    @Query("SELECT * FROM pending_read_state_mutations ORDER BY updatedAt ASC")
    suspend fun readPendingReadStateMutations(): List<PendingReadStateMutationEntity>

    @Query("SELECT * FROM pending_read_state_mutations WHERE articleId IN (:articleIds)")
    suspend fun readPendingReadStateMutationsByIds(articleIds: List<String>): List<PendingReadStateMutationEntity>

    @Query("SELECT * FROM pending_read_state_mutations ORDER BY updatedAt ASC LIMIT 1")
    suspend fun firstPendingReadStateMutation(): PendingReadStateMutationEntity?

    @Query("SELECT * FROM pending_read_state_mutations WHERE articleId = :articleId LIMIT 1")
    suspend fun readPendingReadStateMutation(articleId: String): PendingReadStateMutationEntity?

    @Query("DELETE FROM pending_read_state_mutations WHERE articleId = :articleId AND mutationId = :mutationId")
    suspend fun deletePendingReadStateMutation(articleId: String, mutationId: String): Int

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertPendingSavedStateMutation(mutation: PendingSavedStateMutationEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertPendingSavedStateMutations(mutations: List<PendingSavedStateMutationEntity>)

    @Query("SELECT * FROM pending_saved_state_mutations ORDER BY updatedAt ASC")
    suspend fun readPendingSavedStateMutations(): List<PendingSavedStateMutationEntity>

    @Query("SELECT * FROM pending_saved_state_mutations WHERE articleId IN (:articleIds)")
    suspend fun readPendingSavedStateMutationsByIds(articleIds: List<String>): List<PendingSavedStateMutationEntity>

    @Query("SELECT * FROM pending_saved_state_mutations ORDER BY updatedAt ASC LIMIT 1")
    suspend fun firstPendingSavedStateMutation(): PendingSavedStateMutationEntity?

    @Query("SELECT * FROM pending_saved_state_mutations WHERE articleId = :articleId LIMIT 1")
    suspend fun readPendingSavedStateMutation(articleId: String): PendingSavedStateMutationEntity?

    @Query("DELETE FROM pending_saved_state_mutations WHERE articleId = :articleId AND mutationId = :mutationId")
    suspend fun deletePendingSavedStateMutation(articleId: String, mutationId: String): Int

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertArticleStateRevision(revision: ArticleStateRevisionEntity)

    @Query("SELECT * FROM article_state_revisions WHERE articleId = :articleId LIMIT 1")
    suspend fun readArticleStateRevision(articleId: String): ArticleStateRevisionEntity?

    @Query("SELECT * FROM article_state_revisions WHERE articleId IN (:articleIds)")
    suspend fun readArticleStateRevisions(articleIds: List<String>): List<ArticleStateRevisionEntity>

    @Query("SELECT COUNT(*) FROM article_state_revisions")
    suspend fun countArticleStateRevisions(): Int

    @Query("SELECT COUNT(*) FROM article_read_overrides")
    suspend fun countArticleReadOverrides(): Int

    @Query("""
        SELECT articleId, rowid AS writeOrder FROM article_state_revisions
        WHERE (:beforeRowId IS NULL OR rowid < :beforeRowId)
          AND articleId NOT IN (SELECT id FROM articles)
          AND articleId NOT IN (SELECT id FROM article_details)
          AND articleId NOT IN (SELECT articleId FROM pending_read_state_mutations)
          AND articleId NOT IN (SELECT articleId FROM pending_saved_state_mutations)
          AND articleId NOT IN (SELECT articleId FROM legacy_offline_articles)
        ORDER BY rowid DESC LIMIT :limit
    """)
    suspend fun readOrphanArticleStates(beforeRowId: Long?, limit: Int): List<OrphanArticleStateRow>

    @Query("DELETE FROM article_state_revisions WHERE articleId IN (:articleIds)")
    suspend fun deleteArticleStateRevisions(articleIds: List<String>): Int

    @Query("""
        SELECT articleId, rowid AS writeOrder FROM article_read_overrides
        WHERE (:beforeRowId IS NULL OR rowid < :beforeRowId)
          AND articleId NOT IN (SELECT id FROM articles)
          AND articleId NOT IN (SELECT id FROM article_details)
          AND articleId NOT IN (SELECT articleId FROM pending_read_state_mutations)
          AND articleId NOT IN (SELECT articleId FROM pending_saved_state_mutations)
          AND articleId NOT IN (SELECT articleId FROM legacy_offline_articles)
        ORDER BY rowid DESC LIMIT :limit
    """)
    suspend fun readOrphanArticleReadOverrides(beforeRowId: Long?, limit: Int): List<OrphanArticleStateRow>

    @Query("DELETE FROM article_read_overrides WHERE articleId IN (:articleIds)")
    suspend fun deleteArticleReadOverrides(articleIds: List<String>)

    @Query("""
        SELECT ids.articleId,
            COALESCE(pendingRead.read, CASE WHEN state.articleId IS NOT NULL
                THEN state.confirmedReadState ELSE articles.isRead END) AS isRead,
            COALESCE(pendingSaved.saved, CASE WHEN state.articleId IS NOT NULL
                THEN state.confirmedSavedState ELSE articles.isSaved END) AS isSaved,
            pendingRead.mutationId AS pendingReadMutationId,
            pendingSaved.mutationId AS pendingSavedMutationId,
            COALESCE(state.lastReadMutationId, pendingRead.mutationId) AS lastReadMutationId,
            COALESCE(state.lastSavedMutationId, pendingSaved.mutationId) AS lastSavedMutationId,
            state.readRevision, state.savedRevision
        FROM (
            SELECT articleId FROM article_state_revisions WHERE articleId IN (:articleIds)
            UNION SELECT articleId FROM pending_read_state_mutations WHERE articleId IN (:articleIds)
            UNION SELECT articleId FROM pending_saved_state_mutations WHERE articleId IN (:articleIds)
            UNION SELECT id AS articleId FROM articles WHERE id IN (:articleIds)
        ) ids
        LEFT JOIN article_state_revisions state ON state.articleId = ids.articleId
        LEFT JOIN pending_read_state_mutations pendingRead ON pendingRead.articleId = ids.articleId
        LEFT JOIN pending_saved_state_mutations pendingSaved ON pendingSaved.articleId = ids.articleId
        LEFT JOIN articles ON articles.id = ids.articleId
        WHERE EXISTS (SELECT 1 FROM current_local_owner WHERE ownerId = :ownerId)
    """)
    suspend fun readObservedArticleStates(articleIds: List<String>, ownerId: String): List<LocalArticleStateRow>

    @Query("""
        SELECT items.id AS articleId, COALESCE(items.feedId, state.articleFeedId) AS feedId, articles.isRead AS cachedReadState,
            state.articleId IS NOT NULL AS hasStateRecord,
            state.readRevision, state.savedRevision, state.confirmedReadState, state.confirmedSavedState,
            state.lastReadMutationId, state.lastSavedMutationId, state.articleFeedId
        FROM (
            SELECT id, feedId FROM articles
            UNION ALL
            SELECT id, feedId FROM article_details WHERE id NOT IN (SELECT id FROM articles)
            UNION ALL
            SELECT articleId AS id, articleFeedId AS feedId FROM article_state_revisions
            WHERE articleId NOT IN (SELECT id FROM articles)
              AND articleId NOT IN (SELECT id FROM article_details)
              AND (articleId IN (SELECT articleId FROM pending_read_state_mutations)
                OR articleId IN (SELECT articleId FROM pending_saved_state_mutations)
                OR articleId IN (SELECT articleId FROM legacy_offline_articles))
        ) items
        LEFT JOIN articles ON articles.id = items.id
        LEFT JOIN article_state_revisions state ON state.articleId = items.id
        WHERE :allFeeds OR items.feedId IN (:feedIds) OR items.feedId IS NULL
    """)
    suspend fun readArticleStatesByFeeds(feedIds: List<String>, allFeeds: Boolean): List<ScopedArticleState>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertArticleStateRevisions(states: List<ArticleStateRevisionEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertArticleReadOverrides(overrides: List<ArticleReadOverrideEntity>)

    @Query("DELETE FROM article_read_overrides WHERE articleId = :articleId")
    suspend fun deleteArticleReadOverride(articleId: String)

    @Query(
        """
        DELETE FROM article_read_overrides
        WHERE articleId = :articleId
          AND NOT EXISTS (
              SELECT 1 FROM pending_read_state_mutations
              WHERE pending_read_state_mutations.articleId = :articleId
          )
        """,
    )
    suspend fun deleteAcknowledgedArticleReadOverride(articleId: String)

    @Query(
        """
        DELETE FROM article_read_overrides
        WHERE articleId NOT IN (SELECT articleId FROM pending_read_state_mutations)
        """,
    )
    suspend fun clearAcknowledgedArticleReadOverrides()

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertArticleReadOverride(override: ArticleReadOverrideEntity)

    @Query("SELECT * FROM article_read_overrides")
    suspend fun readArticleReadOverrides(): List<ArticleReadOverrideEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertArticleDetail(detail: ArticleDetailEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertArticleDetails(details: List<ArticleDetailEntity>)

    @Query("SELECT * FROM article_details WHERE id = :articleId LIMIT 1")
    suspend fun readArticleDetail(articleId: String): ArticleDetailEntity?

    @Query("""
        SELECT d.id, d.feedId, d.payloadJson, d.writtenAt,
               s.readRevision, s.savedRevision, s.confirmedReadState, s.confirmedSavedState,
               pr.read AS pendingRead, ps.saved AS pendingSaved
        FROM article_details d
        LEFT JOIN article_state_revisions s ON s.articleId = d.id
        LEFT JOIN pending_read_state_mutations pr ON pr.articleId = d.id
        LEFT JOIN pending_saved_state_mutations ps ON ps.articleId = d.id
        WHERE d.id = :articleId
        LIMIT 1
    """)
    suspend fun readArticleDetailWithState(articleId: String): ArticleDetailWithStateRow?

    @Query("SELECT * FROM article_details WHERE id IN (:articleIds)")
    suspend fun readArticleDetailsByIds(articleIds: List<String>): List<ArticleDetailEntity>

    @Query("SELECT coalesce(sum(payloadBytes),0) FROM article_details")
    suspend fun detailBytes(): Long

    @Query("""
        SELECT d.id AS id, d.payloadBytes AS bytes
        FROM article_details d LEFT JOIN articles a ON d.id = a.id
        WHERE coalesce(a.isSaved,0) = 0
          AND d.id NOT IN (SELECT articleId FROM legacy_offline_articles)
          AND d.id NOT IN (SELECT articleId FROM pending_saved_state_mutations)
          AND d.id NOT IN (SELECT articleId FROM pending_read_state_mutations)
        ORDER BY d.writtenAt, d.id
    """)
    suspend fun temporaryBodies(): List<CachedBodySize>

    @Query("SELECT writtenAt FROM article_details WHERE id = :articleId")
    suspend fun articleDetailWrittenAt(articleId: String): Long?

    @Query("DELETE FROM article_details WHERE id = :articleId AND id NOT IN (SELECT articleId FROM legacy_offline_articles)")
    suspend fun clearArticleDetail(articleId: String)

    @Query("SELECT * FROM article_details WHERE writtenAt < :cutoff AND id NOT IN (SELECT articleId FROM legacy_offline_articles)")
    suspend fun readExpiredArticleDetails(cutoff: Long): List<ArticleDetailEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertPreferences(preferences: PreferencesEntity)

    @Query("SELECT * FROM preferences WHERE `key` = 'current' LIMIT 1")
    suspend fun readPreferences(): PreferencesEntity?

    @Query("SELECT * FROM preferences WHERE `key` = 'current' LIMIT 1")
    fun observePreferences(): Flow<PreferencesEntity?>

    @Query("DELETE FROM preferences")
    suspend fun clearPreferences()

    @Query(
        """
        DELETE FROM article_remote_keys
        WHERE queryKey NOT IN (
            SELECT queryKey FROM article_remote_keys ORDER BY updatedAt DESC LIMIT :maxQueries
        )
        """,
    )
    suspend fun pruneArticleRemoteKeys(maxQueries: Int): Int

    @Query("DELETE FROM article_query_entries WHERE queryKey NOT IN (SELECT queryKey FROM article_remote_keys)")
    suspend fun pruneArticleQueryEntries()

    @Query(
        """
        DELETE FROM articles
        WHERE id NOT IN (SELECT articleId FROM article_query_entries)
          AND id NOT IN (SELECT id FROM article_details)
          AND id NOT IN (SELECT articleId FROM pending_read_state_mutations)
          AND id NOT IN (SELECT articleId FROM pending_saved_state_mutations)
          AND id NOT IN (SELECT articleId FROM legacy_offline_articles)
          AND isSaved = 0
        """,
    )
    suspend fun pruneOrphanArticles(): Int

    @Query("DELETE FROM categories")
    suspend fun clearCategories()

    @Query("DELETE FROM feeds")
    suspend fun clearFeeds()

    @Query("DELETE FROM articles")
    suspend fun clearArticles()

    @Query("DELETE FROM article_query_entries")
    suspend fun clearArticleQueryEntries()

    @Query("DELETE FROM article_remote_keys")
    suspend fun clearArticleRemoteKeys()

    @Query("DELETE FROM pending_read_state_mutations")
    suspend fun clearPendingReadStateMutations()

    @Query("DELETE FROM pending_saved_state_mutations")
    suspend fun clearPendingSavedStateMutations()

    @Query("DELETE FROM article_state_revisions")
    suspend fun clearArticleStateRevisions()

    @Query("DELETE FROM article_read_overrides")
    suspend fun clearArticleReadOverrides()

    @Query("DELETE FROM article_details WHERE id NOT IN (SELECT articleId FROM legacy_offline_articles)")
    suspend fun clearArticleDetails()

    @Query("DELETE FROM article_details")
    suspend fun clearAllArticleDetails()
}

@Database(
    entities = [
        CategoryEntity::class,
        FeedEntity::class,
        ArticleEntity::class,
        ArticleSearchFtsEntity::class,
        ArticleQueryEntryEntity::class,
        ArticleRemoteKeyEntity::class,
        PendingReadStateMutationEntity::class,
        PendingSavedStateMutationEntity::class,
        ArticleStateRevisionEntity::class,
        LocalCountStateEntity::class,
        ArticleReadOverrideEntity::class,
        ArticleDetailEntity::class,
        PreferencesEntity::class,
        LocalOwnerEntity::class,
        ArchivedReadStateMutationEntity::class,
        ArchivedSavedStateMutationEntity::class,
        LegacyOfflineArticleEntity::class,
    ],
    version = LOCAL_DATABASE_VERSION,
    exportSchema = true,
)
abstract class LocalDatabase : RoomDatabase() {
    abstract fun localStoreDao(): LocalStoreDao
}
