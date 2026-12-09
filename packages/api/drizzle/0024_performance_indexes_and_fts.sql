DROP TRIGGER IF EXISTS `articles_fts_ai`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `articles_fts_ad`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `articles_fts_au`;
--> statement-breakpoint
DROP TABLE IF EXISTS `articles_fts`;
--> statement-breakpoint
CREATE VIRTUAL TABLE `articles_fts` USING fts5(
	`title`,
	`content_text`,
	content='articles',
	content_rowid='rowid',
	prefix='2 3'
);
--> statement-breakpoint
INSERT INTO `articles_fts`(`articles_fts`) VALUES('rebuild');
--> statement-breakpoint
CREATE TRIGGER `articles_fts_ai` AFTER INSERT ON `articles`
BEGIN
	INSERT INTO `articles_fts`(`rowid`, `title`, `content_text`)
	VALUES (new.`rowid`, new.`title`, new.`content_text`);
END;
--> statement-breakpoint
CREATE TRIGGER `articles_fts_ad` AFTER DELETE ON `articles`
BEGIN
	INSERT INTO `articles_fts`(`articles_fts`, `rowid`, `title`, `content_text`)
	VALUES ('delete', old.`rowid`, old.`title`, old.`content_text`);
END;
--> statement-breakpoint
CREATE TRIGGER `articles_fts_au` AFTER UPDATE OF `title`, `content_text` ON `articles`
BEGIN
	INSERT INTO `articles_fts`(`articles_fts`, `rowid`, `title`, `content_text`)
	VALUES ('delete', old.`rowid`, old.`title`, old.`content_text`);
	INSERT INTO `articles_fts`(`rowid`, `title`, `content_text`)
	VALUES (new.`rowid`, new.`title`, new.`content_text`);
END;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `sync_runs_feed_started_idx` ON `sync_runs` (`feed_id`, `started_at` DESC, `id` DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `article_state_mutations_created_idx` ON `article_state_mutations` (`created_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `user_metrics_daily_date_idx` ON `user_metrics_daily` (`date`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `auth_sessions_revoked_idx` ON `auth_sessions` (`revoked_at`) WHERE `revoked_at` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `articles_enrichment_queue_v2_idx` ON `articles` (`content_status`, `next_enrichment_at`, `fetched_at` DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `article_media_article_pos_idx` ON `article_media` (`article_id`, `position`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `feed_fetch_snapshots_pending_raw_idx` ON `feed_fetch_snapshots` (`parse_state`, `body_expires_at`) WHERE `raw_body` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `feed_fetch_jobs_status_updated_idx` ON `feed_fetch_jobs` (`status`, `updated_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `feed_snapshot_deliveries_status_updated_idx` ON `feed_snapshot_deliveries` (`status`, `updated_at`);
--> statement-breakpoint
ANALYZE;
