CREATE INDEX IF NOT EXISTS `article_state_mutations_article_id_idx` ON `article_state_mutations` (`article_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `feed_refresh_requests_scope_feed_idx` ON `feed_refresh_requests` (`scope_feed_id`) WHERE `scope_feed_id` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `feed_refresh_requests_scope_category_idx` ON `feed_refresh_requests` (`scope_category_id`) WHERE `scope_category_id` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `feed_discovery_candidates_category_idx` ON `feed_discovery_candidates` (`category_id`) WHERE `category_id` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `feed_fetch_jobs_snapshot_idx` ON `feed_fetch_jobs` (`snapshot_id`) WHERE `snapshot_id` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `feed_refresh_request_items_source_idx` ON `feed_refresh_request_items` (`source_id`) WHERE `source_id` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `categories_parent_category_idx` ON `categories` (`parent_category_id`) WHERE `parent_category_id` IS NOT NULL;
--> statement-breakpoint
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
	prefix='2 3 4'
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
ANALYZE;
