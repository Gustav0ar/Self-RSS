package com.selffeed.android.data.local

import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

const val LOCAL_DATABASE_VERSION = 15

val MIGRATION_1_2 = object : Migration(1, 2) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE feeds ADD COLUMN lastSyncError TEXT")
        db.execSQL("ALTER TABLE feeds ADD COLUMN lastSyncErrorAt TEXT")
    }
}

val MIGRATION_2_3 = object : Migration(2, 3) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE articles ADD COLUMN contentStatus TEXT NOT NULL DEFAULT 'feed_ready'")
        db.execSQL("ALTER TABLE articles ADD COLUMN contentVersion INTEGER NOT NULL DEFAULT 1")
    }
}

/** Removes the obsolete cursor-page cache after Paging 3 became the only list path. */
val MIGRATION_3_4 = object : Migration(3, 4) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("DROP TABLE IF EXISTS article_pages")
    }
}

/** Keeps read receipts durable without invalidating the visible article PagingSource. */
val MIGRATION_4_5 = object : Migration(4, 5) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS article_read_overrides (
                articleId TEXT NOT NULL,
                read INTEGER NOT NULL,
                updatedAt INTEGER NOT NULL,
                PRIMARY KEY(articleId)
            )
            """.trimIndent(),
        )
    }
}

/** Persists saved state with article rows so the smart collection remains available offline. */
val MIGRATION_5_6 = object : Migration(5, 6) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE articles ADD COLUMN isSaved INTEGER NOT NULL DEFAULT 0")
    }
}

/**
 * Adds revision-aware durable outboxes and the remaining offline read models.
 *
 * An early version-6 build stored saved article ids in `saved_articles`. A later
 * version-6 build moved that state to `articles.isSaved`, so devices that ran the
 * early build have a different Room identity hash despite sharing the same
 * database version. Repair that historical schema while migrating to version 7
 * so upgrades preserve both cached articles and saved state.
 */
val MIGRATION_6_7 = object : Migration(6, 7) {
    override fun migrate(db: SupportSQLiteDatabase) {
        val hasLegacySavedArticles = db.hasTable("saved_articles")
        if (!db.hasColumn("articles", "isSaved")) {
            db.execSQL("ALTER TABLE articles ADD COLUMN isSaved INTEGER NOT NULL DEFAULT 0")
        }
        if (hasLegacySavedArticles) {
            db.execSQL(
                "UPDATE articles SET isSaved = 1 " +
                    "WHERE id IN (SELECT articleId FROM saved_articles)",
            )
            db.execSQL("DROP TABLE saved_articles")
        }
        db.execSQL("ALTER TABLE pending_read_state_mutations ADD COLUMN mutationId TEXT NOT NULL DEFAULT ''")
        db.execSQL("ALTER TABLE pending_read_state_mutations ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'")
        db.execSQL("ALTER TABLE pending_read_state_mutations ADD COLUMN baseRevision INTEGER")
        db.execSQL("ALTER TABLE pending_read_state_mutations ADD COLUMN previousState INTEGER")
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS pending_saved_state_mutations (
                articleId TEXT NOT NULL,
                saved INTEGER NOT NULL,
                mutationId TEXT NOT NULL,
                baseRevision INTEGER,
                previousState INTEGER,
                updatedAt INTEGER NOT NULL,
                PRIMARY KEY(articleId)
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS article_state_revisions (
                articleId TEXT NOT NULL,
                readRevision INTEGER,
                savedRevision INTEGER,
                PRIMARY KEY(articleId)
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS preferences (
                `key` TEXT NOT NULL,
                payloadJson TEXT NOT NULL,
                writtenAt INTEGER NOT NULL,
                PRIMARY KEY(`key`)
            )
            """.trimIndent(),
        )
    }
}

/** Preserve legacy offline pins before the published 6 -> 7 repair drops their table. */
val MIGRATION_6_8 = object : Migration(6, 8) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.createOwnershipTables()
        if (db.hasTable("saved_articles")) {
            db.execSQL("INSERT INTO legacy_offline_articles(articleId, savedAt) SELECT articleId, savedAt FROM saved_articles")
        }
        MIGRATION_6_7.migrate(db)
    }
}

/** Existing version-7 rows remain byte-for-byte intact until their first owner is adopted. */
val MIGRATION_7_8 = object : Migration(7, 8) {
    override fun migrate(db: SupportSQLiteDatabase) = db.createOwnershipTables()
}

/** Retain confirmed values independently of optimistic rows; legacy values start unknown. */
val MIGRATION_8_9 = object : Migration(8, 9) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE article_state_revisions ADD COLUMN confirmedReadState INTEGER")
        db.execSQL("ALTER TABLE article_state_revisions ADD COLUMN confirmedSavedState INTEGER")
        // Old unversioned writes could replace a flag while retaining its revision.
        // Only a versioned response can establish those pairs after this upgrade.
        // An unversioned pending row can use its prior state, including NULL.
        db.execSQL("""
            UPDATE article_state_revisions SET
                confirmedReadState = CASE WHEN readRevision IS NOT NULL THEN NULL WHEN EXISTS (
                    SELECT 1 FROM pending_read_state_mutations p WHERE p.articleId = article_state_revisions.articleId
                ) THEN (
                    SELECT previousState FROM pending_read_state_mutations p WHERE p.articleId = article_state_revisions.articleId
                ) ELSE (
                    SELECT isRead FROM articles a WHERE a.id = article_state_revisions.articleId
                ) END,
                confirmedSavedState = CASE WHEN savedRevision IS NOT NULL THEN NULL WHEN EXISTS (
                    SELECT 1 FROM pending_saved_state_mutations p WHERE p.articleId = article_state_revisions.articleId
                ) THEN (
                    SELECT previousState FROM pending_saved_state_mutations p WHERE p.articleId = article_state_revisions.articleId
                ) ELSE (
                    SELECT isSaved FROM articles a WHERE a.id = article_state_revisions.articleId
                ) END
        """.trimIndent())
    }
}

val MIGRATION_9_10 = object : Migration(9, 10) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE pending_read_state_mutations ADD COLUMN countScopeJson TEXT")
        db.execSQL("ALTER TABLE archived_read_state_mutations ADD COLUMN countScopeJson TEXT")
        db.execSQL("ALTER TABLE article_state_revisions ADD COLUMN articleFeedId TEXT")
        db.execSQL("""
            UPDATE article_state_revisions SET articleFeedId = COALESCE(
                (SELECT feedId FROM articles WHERE articles.id = article_state_revisions.articleId),
                (SELECT feedId FROM article_details WHERE article_details.id = article_state_revisions.articleId)
            )
        """.trimIndent())
        db.execSQL("ALTER TABLE article_state_revisions ADD COLUMN lastReadMutationId TEXT")
        db.execSQL("ALTER TABLE article_state_revisions ADD COLUMN lastSavedMutationId TEXT")
        db.execSQL("""
            UPDATE article_state_revisions SET
                lastReadMutationId = (SELECT mutationId FROM pending_read_state_mutations p WHERE p.articleId = article_state_revisions.articleId),
                lastSavedMutationId = (SELECT mutationId FROM pending_saved_state_mutations p WHERE p.articleId = article_state_revisions.articleId)
        """.trimIndent())
        db.execSQL("""
            CREATE TABLE local_count_state (
                `key` TEXT NOT NULL PRIMARY KEY,
                readEpoch INTEGER NOT NULL,
                statsJson TEXT,
                totalRead INTEGER,
                totalUnread INTEGER
            )
        """.trimIndent())
    }
}

/** Indexes cached article titles, excerpts, and offline bodies for full-text search. */
val MIGRATION_10_11 = object : Migration(10, 11) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            "CREATE VIRTUAL TABLE IF NOT EXISTS `article_search_fts` USING FTS4(" +
                "`articleId` TEXT NOT NULL, `title` TEXT NOT NULL, `excerpt` TEXT NOT NULL, " +
                "`contentText` TEXT NOT NULL, tokenize=unicode61)",
        )
        db.execSQL(
            """
            INSERT INTO `article_search_fts`(`articleId`, `title`, `excerpt`, `contentText`)
            SELECT `id`, `title`, COALESCE(`excerpt`, ''), '' FROM `articles`
            """.trimIndent(),
        )
    }
}

/** Adds a composite index for Paging 3's `WHERE queryKey = ? ORDER BY position` scans. */
val MIGRATION_11_12 = object : Migration(11, 12) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS `index_article_query_entries_queryKey_position` " +
                "ON `article_query_entries` (`queryKey`, `position`)",
        )
    }
}

/** Adds composite article indexes for saved views, unread-by-feed lookups, and sorted scans. */
val MIGRATION_12_13 = object : Migration(12, 13) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS `index_articles_isSaved_isRead_displayedAt_publishedAt_id` " +
                "ON `articles` (`isSaved` DESC, `isRead` ASC, `displayedAt` DESC, `publishedAt` DESC, `id` DESC)",
        )
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS `index_articles_feedId_isRead` " +
                "ON `articles` (`feedId`, `isRead`)",
        )
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS `index_articles_displayedAt_publishedAt_id` " +
                "ON `articles` (`displayedAt` DESC, `publishedAt` DESC, `id` DESC)",
        )
    }
}

val MIGRATION_13_14 = object : Migration(13, 14) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE articles ADD COLUMN canonicalUrl TEXT")
    }
}

val MIGRATION_14_15 = object : Migration(14, 15) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE article_details ADD COLUMN payloadBytes INTEGER NOT NULL DEFAULT 0")
        db.execSQL("ALTER TABLE article_details ADD COLUMN textState TEXT NOT NULL DEFAULT 'MISSING'")
        db.execSQL("UPDATE article_details SET payloadBytes = length(CAST(payloadJson AS BLOB))")
        // Read a single body at a time, in chunks small enough for a CursorWindow.
        val rows = db.query("SELECT id, payloadBytes FROM article_details").use { cursor ->
            buildList { while (cursor.moveToNext()) add(cursor.getString(0) to cursor.getInt(1)) }
        }
        db.compileStatement("UPDATE article_details SET textState = ? WHERE id = ?").use { update ->
            for ((id, size) in rows) {
                val bytes = ByteArray(size)
                for (offset in 0 until size step 524288) {
                    db.query("SELECT substr(CAST(payloadJson AS BLOB), ?, 524288) FROM article_details WHERE id = ?",
                        arrayOf(offset + 1, id)).use { cursor ->
                        check(cursor.moveToFirst())
                        cursor.getBlob(0).copyInto(bytes, offset)
                    }
                }
                update.bindString(1, storedTextState(bytes.decodeToString()).name)
                update.bindString(2, id)
                update.executeUpdateDelete()
            }
        }
        db.execSQL("CREATE INDEX index_article_details_payloadBytes ON article_details(payloadBytes)")
        db.execSQL("CREATE INDEX index_article_details_id_textState ON article_details(id, textState)")
    }
}

private fun SupportSQLiteDatabase.createOwnershipTables() {
    execSQL("""
        CREATE TABLE IF NOT EXISTS current_local_owner (
            `key` TEXT NOT NULL PRIMARY KEY, ownerId TEXT NOT NULL, apiBaseUrl TEXT NOT NULL, userId TEXT
        )
    """.trimIndent())
    execSQL("""
        CREATE TABLE IF NOT EXISTS archived_read_state_mutations (
            ownerId TEXT NOT NULL, apiBaseUrl TEXT NOT NULL, userId TEXT,
            articleId TEXT NOT NULL, read INTEGER NOT NULL,
            mutationId TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'manual',
            baseRevision INTEGER, previousState INTEGER, updatedAt INTEGER NOT NULL,
            PRIMARY KEY(ownerId, articleId)
        )
    """.trimIndent())
    execSQL("""
        CREATE TABLE IF NOT EXISTS archived_saved_state_mutations (
            ownerId TEXT NOT NULL, apiBaseUrl TEXT NOT NULL, userId TEXT,
            articleId TEXT NOT NULL, saved INTEGER NOT NULL, mutationId TEXT NOT NULL,
            baseRevision INTEGER, previousState INTEGER, updatedAt INTEGER NOT NULL,
            PRIMARY KEY(ownerId, articleId)
        )
    """.trimIndent())
    execSQL("""
        CREATE TABLE IF NOT EXISTS legacy_offline_articles (
            articleId TEXT NOT NULL PRIMARY KEY, savedAt INTEGER NOT NULL
        )
    """.trimIndent())
}

private fun SupportSQLiteDatabase.hasTable(tableName: String): Boolean =
    query(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
        arrayOf(tableName),
    ).use { cursor -> cursor.moveToFirst() }

private fun SupportSQLiteDatabase.hasColumn(tableName: String, columnName: String): Boolean =
    query("PRAGMA table_info(`$tableName`)").use { cursor ->
        val nameColumn = cursor.getColumnIndexOrThrow("name")
        while (cursor.moveToNext()) {
            if (cursor.getString(nameColumn) == columnName) return@use true
        }
        false
    }

val LOCAL_DATABASE_MIGRATIONS: Array<Migration> =
    arrayOf(
        MIGRATION_1_2,
        MIGRATION_2_3,
        MIGRATION_3_4,
        MIGRATION_4_5,
        MIGRATION_5_6,
        MIGRATION_6_7,
        MIGRATION_6_8,
        MIGRATION_7_8,
        MIGRATION_8_9,
        MIGRATION_9_10,
        MIGRATION_10_11,
        MIGRATION_11_12,
        MIGRATION_12_13,
        MIGRATION_13_14,
        MIGRATION_14_15,
    )
