package com.selffeed.android.data.local

import androidx.sqlite.db.SupportSQLiteDatabase

/**
 * Parameterized multi-row SQLite statements executed inside an active Room
 * transaction (`database.withTransaction`). Replaces Room's per-row
 * `EntityInsertAdapter.insert(List<T>)` loop with chunked multi-row statements
 * kept strictly below SQLite's 999 bind-parameter limit.
 *
 * SQLite's TEMP triggers installed by Room's `InvalidationTracker` still fire
 * on `execSQL`, so Flow/Paging observers remain fully reactive.
 */
internal object LocalStoreBulkSql {
    private const val ARTICLES_CHUNK = 64 // 64 * 15 = 960 params
    private const val QUERY_ENTRIES_CHUNK = 300 // 300 * 3 = 900 params
    private const val FTS_CHUNK = 225 // 225 * 4 = 900 params
    private const val REVISIONS_CHUNK = 110 // 110 * 8 = 880 params
    private const val OVERRIDES_CHUNK = 300 // 300 * 3 = 900 params
    private const val PENDING_READ_CHUNK = 110 // 110 * 8 = 880 params
    private const val PENDING_SAVED_CHUNK = 150 // 150 * 6 = 900 params
    private const val FEED_DELTAS_CHUNK = 300 // 300 * 3 = 900 params

    private fun boolInt(value: Boolean): Int = if (value) 1 else 0

    private fun nullableBoolInt(value: Boolean?): Int? = when (value) {
        true -> 1
        false -> 0
        null -> null
    }

    private fun appendPlaceholders(sb: StringBuilder, rowCount: Int, colsPerRow: Int) {
        for (r in 0 until rowCount) {
            if (r > 0) sb.append(',')
            sb.append('(')
            for (c in 0 until colsPerRow) {
                if (c > 0) sb.append(',')
                sb.append('?')
            }
            sb.append(')')
        }
    }

    fun bulkUpsertArticles(db: SupportSQLiteDatabase, items: List<ArticleEntity>) {
        if (items.isEmpty()) return
        var start = 0
        val total = items.size
        while (start < total) {
            val end = minOf(start + ARTICLES_CHUNK, total)
            val count = end - start
            val sql = StringBuilder(220 + count * 30).apply {
                append(
                    "INSERT OR REPLACE INTO `articles` " +
                        "(`id`,`feedId`,`feedTitle`,`feedFaviconUrl`,`title`,`author`,`excerpt`," +
                        "`heroImageUrl`,`publishedAt`,`displayedAt`,`isRead`,`isSaved`,`contentStatus`,`contentVersion`,`canonicalUrl`) VALUES ",
                )
                appendPlaceholders(this, count, 15)
            }.toString()
            val args = arrayOfNulls<Any>(count * 15)
            var idx = 0
            for (i in start until end) {
                val item = items[i]
                args[idx++] = item.id
                args[idx++] = item.feedId
                args[idx++] = item.feedTitle
                args[idx++] = item.feedFaviconUrl
                args[idx++] = item.title
                args[idx++] = item.author
                args[idx++] = item.excerpt
                args[idx++] = item.heroImageUrl
                args[idx++] = item.publishedAt
                args[idx++] = item.displayedAt
                args[idx++] = boolInt(item.isRead)
                args[idx++] = boolInt(item.isSaved)
                args[idx++] = item.contentStatus
                args[idx++] = item.contentVersion
                args[idx++] = item.canonicalUrl
            }
            db.execSQL(sql, args)
            start = end
        }
    }

    fun bulkUpsertArticleQueryEntries(db: SupportSQLiteDatabase, items: List<ArticleQueryEntryEntity>) {
        if (items.isEmpty()) return
        var start = 0
        val total = items.size
        while (start < total) {
            val end = minOf(start + QUERY_ENTRIES_CHUNK, total)
            val count = end - start
            val sql = StringBuilder(96 + count * 8).apply {
                append("INSERT OR REPLACE INTO `article_query_entries` (`queryKey`,`articleId`,`position`) VALUES ")
                appendPlaceholders(this, count, 3)
            }.toString()
            val args = arrayOfNulls<Any>(count * 3)
            var idx = 0
            for (i in start until end) {
                val item = items[i]
                args[idx++] = item.queryKey
                args[idx++] = item.articleId
                args[idx++] = item.position
            }
            db.execSQL(sql, args)
            start = end
        }
    }

    fun bulkInsertArticleSearchFts(db: SupportSQLiteDatabase, items: List<ArticleSearchFtsEntity>) {
        if (items.isEmpty()) return
        var start = 0
        val total = items.size
        while (start < total) {
            val end = minOf(start + FTS_CHUNK, total)
            val count = end - start
            val sql = StringBuilder(96 + count * 10).apply {
                append("INSERT INTO `article_search_fts` (`articleId`,`title`,`excerpt`,`contentText`) VALUES ")
                appendPlaceholders(this, count, 4)
            }.toString()
            val args = arrayOfNulls<Any>(count * 4)
            var idx = 0
            for (i in start until end) {
                val item = items[i]
                args[idx++] = item.articleId
                args[idx++] = item.title
                args[idx++] = item.excerpt
                args[idx++] = item.contentText
            }
            db.execSQL(sql, args)
            start = end
        }
    }

    fun bulkUpsertArticleStateRevisions(db: SupportSQLiteDatabase, items: List<ArticleStateRevisionEntity>) {
        if (items.isEmpty()) return
        var start = 0
        val total = items.size
        while (start < total) {
            val end = minOf(start + REVISIONS_CHUNK, total)
            val count = end - start
            val sql = StringBuilder(180 + count * 18).apply {
                append(
                    "INSERT OR REPLACE INTO `article_state_revisions` " +
                        "(`articleId`,`readRevision`,`savedRevision`,`confirmedReadState`,`confirmedSavedState`," +
                        "`lastReadMutationId`,`lastSavedMutationId`,`articleFeedId`) VALUES ",
                )
                appendPlaceholders(this, count, 8)
            }.toString()
            val args = arrayOfNulls<Any>(count * 8)
            var idx = 0
            for (i in start until end) {
                val item = items[i]
                args[idx++] = item.articleId
                args[idx++] = item.readRevision
                args[idx++] = item.savedRevision
                args[idx++] = nullableBoolInt(item.confirmedReadState)
                args[idx++] = nullableBoolInt(item.confirmedSavedState)
                args[idx++] = item.lastReadMutationId
                args[idx++] = item.lastSavedMutationId
                args[idx++] = item.articleFeedId
            }
            db.execSQL(sql, args)
            start = end
        }
    }

    fun bulkUpsertArticleReadOverrides(db: SupportSQLiteDatabase, items: List<ArticleReadOverrideEntity>) {
        if (items.isEmpty()) return
        var start = 0
        val total = items.size
        while (start < total) {
            val end = minOf(start + OVERRIDES_CHUNK, total)
            val count = end - start
            val sql = StringBuilder(96 + count * 8).apply {
                append("INSERT OR REPLACE INTO `article_read_overrides` (`articleId`,`read`,`updatedAt`) VALUES ")
                appendPlaceholders(this, count, 3)
            }.toString()
            val args = arrayOfNulls<Any>(count * 3)
            var idx = 0
            for (i in start until end) {
                val item = items[i]
                args[idx++] = item.articleId
                args[idx++] = boolInt(item.read)
                args[idx++] = item.updatedAt
            }
            db.execSQL(sql, args)
            start = end
        }
    }

    fun bulkUpsertPendingReadStateMutations(
        db: SupportSQLiteDatabase,
        items: List<PendingReadStateMutationEntity>,
    ) {
        if (items.isEmpty()) return
        var start = 0
        val total = items.size
        while (start < total) {
            val end = minOf(start + PENDING_READ_CHUNK, total)
            val count = end - start
            val sql = StringBuilder(180 + count * 18).apply {
                append(
                    "INSERT OR REPLACE INTO `pending_read_state_mutations` " +
                        "(`articleId`,`read`,`mutationId`,`source`,`baseRevision`,`previousState`,`updatedAt`,`countScopeJson`) VALUES ",
                )
                appendPlaceholders(this, count, 8)
            }.toString()
            val args = arrayOfNulls<Any>(count * 8)
            var idx = 0
            for (i in start until end) {
                val item = items[i]
                args[idx++] = item.articleId
                args[idx++] = boolInt(item.read)
                args[idx++] = item.mutationId
                args[idx++] = item.source
                args[idx++] = item.baseRevision
                args[idx++] = nullableBoolInt(item.previousState)
                args[idx++] = item.updatedAt
                args[idx++] = item.countScopeJson
            }
            db.execSQL(sql, args)
            start = end
        }
    }

    fun bulkUpsertPendingSavedStateMutations(
        db: SupportSQLiteDatabase,
        items: List<PendingSavedStateMutationEntity>,
    ) {
        if (items.isEmpty()) return
        var start = 0
        val total = items.size
        while (start < total) {
            val end = minOf(start + PENDING_SAVED_CHUNK, total)
            val count = end - start
            val sql = StringBuilder(160 + count * 14).apply {
                append(
                    "INSERT OR REPLACE INTO `pending_saved_state_mutations` " +
                        "(`articleId`,`saved`,`mutationId`,`baseRevision`,`previousState`,`updatedAt`) VALUES ",
                )
                appendPlaceholders(this, count, 6)
            }.toString()
            val args = arrayOfNulls<Any>(count * 6)
            var idx = 0
            for (i in start until end) {
                val item = items[i]
                args[idx++] = item.articleId
                args[idx++] = boolInt(item.saved)
                args[idx++] = item.mutationId
                args[idx++] = item.baseRevision
                args[idx++] = nullableBoolInt(item.previousState)
                args[idx++] = item.updatedAt
            }
            db.execSQL(sql, args)
            start = end
        }
    }

    fun bulkApplyFeedUnreadDeltas(db: SupportSQLiteDatabase, feedDeltas: Map<String, Int>) {
        val nonZero = feedDeltas.entries.filter { it.value != 0 }
        if (nonZero.isEmpty()) return
        var start = 0
        val total = nonZero.size
        while (start < total) {
            val end = minOf(start + FEED_DELTAS_CHUNK, total)
            val count = end - start
            val sql = StringBuilder(80 + count * 20).apply {
                append("UPDATE `feeds` SET `unreadCount` = `unreadCount` + CASE `id` ")
                for (i in 0 until count) {
                    append("WHEN ? THEN ? ")
                }
                append("ELSE 0 END WHERE `id` IN (")
                for (i in 0 until count) {
                    if (i > 0) append(',')
                    append('?')
                }
                append(')')
            }.toString()
            val args = arrayOfNulls<Any>(count * 3)
            var idx = 0
            for (i in start until end) {
                val entry = nonZero[i]
                args[idx++] = entry.key
                args[idx++] = entry.value
            }
            for (i in start until end) {
                args[idx++] = nonZero[i].key
            }
            db.execSQL(sql, args)
            start = end
        }
    }
}
