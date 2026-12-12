import type { ReadingHistoryEntry, ReadingPosition } from '@self-feed/shared';
import { and, desc, eq, isNotNull, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { articles, feeds, articleUserStates as state } from '../db/schema.js';
import { articleReadingPosition } from './article-state.persistence.js';

export class ArticleActivity {
	constructor(private db: Database) {}

	readingPosition(userId: string, articleId: string, position?: ReadingPosition) {
		return articleReadingPosition(this.db, userId, articleId, position);
	}

	recent(userId: string): ReadingHistoryEntry[] {
		return this.db
			.select({
				id: articles.id,
				title: articles.title,
				author: articles.author,
				excerpt: articles.excerpt,
				feedTitle: feeds.title,
				position: state.position,
				openedAt: sql<number>`${state.openedAt}`,
			})
			.from(state)
			.innerJoin(articles, eq(articles.id, state.articleId))
			.innerJoin(feeds, and(eq(feeds.id, articles.feedId), eq(feeds.userId, userId)))
			.where(and(eq(state.userId, userId), isNotNull(state.openedAt)))
			.orderBy(desc(state.openedAt), desc(state.articleId))
			.limit(50)
			.all();
	}

	opened(userId: string, articleId: string, at: number) {
		const openedAt = Math.min(Date.now(), at);
		return this.db
			.insert(state)
			.values({ userId, articleId, openedAt })
			.onConflictDoUpdate({
				target: [state.userId, state.articleId],
				set: { openedAt: sql`max(coalesce(${state.openedAt},0),${openedAt})` },
			})
			.returning({ position: state.position })
			.get();
	}

	undo(userId: string, undoId: string) {
		// An unread followed by a fresh read creates a new row without this batch id.
		return this.db.transaction(
			(tx) => {
				const matched = sql`user_id=${userId} AND bulk_id=${undoId} AND source='mark_all' AND read_at >= ${Math.floor(Date.now() / 1000) - 300}`;
				const grouped = tx.all<{
					id: string;
					n: number;
				}>(sql`SELECT a.feed_id AS id,count(*) AS n FROM articles a
                JOIN (SELECT article_id FROM article_reads WHERE ${matched}) r ON a.id=r.article_id GROUP BY a.feed_id`);
				const count = grouped.reduce((sum, r) => sum + r.n, 0);
				const feedIds = grouped.map((r) => r.id);
				if (!count) return { count, feedIds };
				tx.run(sql`UPDATE article_user_states SET read_revision=read_revision+1,updated_at=unixepoch()
                WHERE user_id=${userId} AND article_id IN (SELECT article_id FROM article_reads WHERE ${matched})`);
				tx.run(sql`DELETE FROM article_reads WHERE ${matched}`);
				return { count, feedIds };
			},
			{ behavior: 'immediate' },
		);
	}
}
