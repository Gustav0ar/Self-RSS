ALTER TABLE `article_reads` ADD `bulk_id` text;--> statement-breakpoint
CREATE INDEX `article_reads_bulk_idx` ON `article_reads` (`user_id`,`bulk_id`);--> statement-breakpoint
ALTER TABLE `article_user_states` ADD `opened_at` integer;--> statement-breakpoint
UPDATE article_user_states SET opened_at = json_extract(position, '$.recordedAt')
WHERE position IS NOT NULL AND json_valid(position);--> statement-breakpoint
CREATE INDEX `article_user_states_history_idx` ON `article_user_states` (`user_id`,`opened_at`);