import { and, asc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { categories, feeds } from '../db/schema.js';
import {
	fromRequiredUnixSeconds,
	fromUnixSeconds,
	getFastSqliteClient,
	toUnixSeconds,
} from '../db/sqlite-fast.js';

type FeedRow = typeof feeds.$inferSelect;

interface RawFeedRow {
	id: string;
	userId: string;
	categoryId: string;
	title: string;
	siteUrl: string | null;
	feedUrl: string;
	sourceId: string | null;
	pendingSourceId: string | null;
	customTitle: string | null;
	replacementRequestedAt: number | null;
	refreshBlockedUntil: number | null;
	lastSyncErrorCode: string | null;
	faviconUrl: string | null;
	description: string | null;
	pollingIntervalMinutes: number;
	lastSyncedAt: number | null;
	lastSyncError: string | null;
	lastSyncErrorAt: number | null;
	nextSyncAt: number;
	syncStatus: string;
	createdAt: number;
	updatedAt: number;
}

const FEED_SELECT_COLS = `
	id AS id, user_id AS userId, category_id AS categoryId, title AS title,
	site_url AS siteUrl, feed_url AS feedUrl, source_id AS sourceId,
	pending_source_id AS pendingSourceId, custom_title AS customTitle,
	replacement_requested_at AS replacementRequestedAt,
	refresh_blocked_until AS refreshBlockedUntil,
	last_sync_error_code AS lastSyncErrorCode, favicon_url AS faviconUrl,
	description AS description, polling_interval_minutes AS pollingIntervalMinutes,
	last_synced_at AS lastSyncedAt, last_sync_error AS lastSyncError,
	last_sync_error_at AS lastSyncErrorAt, next_sync_at AS nextSyncAt,
	sync_status AS syncStatus, created_at AS createdAt, updated_at AS updatedAt
`;

const FIND_ALL_BY_USER_SQL = `SELECT ${FEED_SELECT_COLS} FROM feeds WHERE user_id = ? ORDER BY title ASC`;
const COUNT_BY_USER_SQL = 'SELECT count(*) AS count FROM feeds WHERE user_id = ?';
const FIND_BY_ID_SQL = `SELECT ${FEED_SELECT_COLS} FROM feeds WHERE id = ? AND user_id = ? LIMIT 1`;
const FIND_BY_URLS_SQL = `SELECT ${FEED_SELECT_COLS} FROM feeds WHERE user_id = ? AND feed_url IN (SELECT value FROM json_each(?))`;
const INSERT_FEED_SQL = `
	INSERT INTO feeds (
		id, user_id, category_id, title, site_url, feed_url, source_id,
		pending_source_id, custom_title, replacement_requested_at, refresh_blocked_until,
		last_sync_error_code, favicon_url, description, polling_interval_minutes,
		last_synced_at, last_sync_error, last_sync_error_at, next_sync_at,
		sync_status, created_at, updated_at
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

function mapFeedRow(r: RawFeedRow): FeedRow {
	return {
		id: r.id,
		userId: r.userId,
		categoryId: r.categoryId,
		title: r.title,
		siteUrl: r.siteUrl,
		feedUrl: r.feedUrl,
		sourceId: r.sourceId,
		pendingSourceId: r.pendingSourceId,
		customTitle: r.customTitle,
		replacementRequestedAt: fromUnixSeconds(r.replacementRequestedAt),
		refreshBlockedUntil: fromUnixSeconds(r.refreshBlockedUntil),
		lastSyncErrorCode: r.lastSyncErrorCode,
		faviconUrl: r.faviconUrl,
		description: r.description,
		pollingIntervalMinutes: r.pollingIntervalMinutes,
		lastSyncedAt: fromUnixSeconds(r.lastSyncedAt),
		lastSyncError: r.lastSyncError,
		lastSyncErrorAt: fromUnixSeconds(r.lastSyncErrorAt),
		nextSyncAt: fromRequiredUnixSeconds(r.nextSyncAt),
		syncStatus: r.syncStatus,
		createdAt: fromRequiredUnixSeconds(r.createdAt),
		updatedAt: fromRequiredUnixSeconds(r.updatedAt),
	};
}

export class FeedRepository {
	constructor(private db: Database) {}

	async findAllByUser(userId: string) {
		const sqlite = getFastSqliteClient(this.db);
		if (sqlite) {
			const rows = sqlite.query(FIND_ALL_BY_USER_SQL).all(userId) as RawFeedRow[];
			return rows.map(mapFeedRow);
		}
		return this.db.select().from(feeds).where(eq(feeds.userId, userId)).orderBy(asc(feeds.title));
	}

	async countByUser(userId: string): Promise<number> {
		const sqlite = getFastSqliteClient(this.db);
		if (sqlite) {
			const row = sqlite.query(COUNT_BY_USER_SQL).get(userId) as { count: number } | null;
			return row?.count ?? 0;
		}
		const [row] = await this.db
			.select({ count: sql<number>`count(*)` })
			.from(feeds)
			.where(eq(feeds.userId, userId));
		return row?.count ?? 0;
	}

	async findByCategory(userId: string, categoryId: string) {
		const categoryRows = this.db.all<{ id: string }>(sql`
			WITH RECURSIVE category_scope(id) AS (
				SELECT ${categories.id}
				FROM ${categories}
				WHERE ${categories.id} = ${categoryId}
					AND ${categories.userId} = ${userId}
				UNION ALL
				SELECT child.id
				FROM categories AS child
				INNER JOIN category_scope AS parent ON child.parent_category_id = parent.id
				WHERE child.user_id = ${userId}
			)
			SELECT id FROM category_scope
		`);
		const categoryIds = categoryRows.map((row) => row.id);
		if (categoryIds.length === 0) {
			return [];
		}

		return this.db.query.feeds.findMany({
			where: and(eq(feeds.userId, userId), inArray(feeds.categoryId, categoryIds)),
			orderBy: [feeds.title],
		});
	}

	async findById(id: string, userId: string) {
		const sqlite = getFastSqliteClient(this.db);
		if (sqlite) {
			const row = sqlite.query(FIND_BY_ID_SQL).get(id, userId) as RawFeedRow | null;
			return row ? mapFeedRow(row) : undefined;
		}
		return this.db.query.feeds.findFirst({
			where: and(eq(feeds.id, id), eq(feeds.userId, userId)),
		});
	}

	async findByUrl(userId: string, feedUrl: string) {
		return this.db.query.feeds.findFirst({
			where: and(eq(feeds.userId, userId), eq(feeds.feedUrl, feedUrl)),
		});
	}

	async findByUrls(userId: string, feedUrls: string[]) {
		if (feedUrls.length === 0) {
			return [];
		}
		const sqlite = getFastSqliteClient(this.db);
		if (sqlite) {
			const rows = sqlite
				.query(FIND_BY_URLS_SQL)
				.all(userId, JSON.stringify(feedUrls)) as RawFeedRow[];
			return rows.map(mapFeedRow);
		}
		return this.db.query.feeds.findMany({
			where: and(eq(feeds.userId, userId), inArray(feeds.feedUrl, feedUrls)),
		});
	}

	async create(data: {
		userId: string;
		categoryId: string;
		title: string;
		feedUrl: string;
		siteUrl?: string | null;
		faviconUrl?: string | null;
		description?: string | null;
	}) {
		const [feed] = await this.db.insert(feeds).values(data).returning();
		return feed!;
	}

	/**
	 * Bulk insert feeds inside a single transaction. Used by the OPML import
	 * path to amortize round-trips when the file declares hundreds of feeds.
	 */
	async createMany(rows: (typeof feeds.$inferInsert)[]) {
		if (rows.length === 0) return [];
		const now = new Date();
		const sqlite = getFastSqliteClient(this.db);
		if (sqlite) {
			const nowSec = toUnixSeconds(now);
			const nowRounded = fromRequiredUnixSeconds(nowSec);
			const stmt = sqlite.query(INSERT_FEED_SQL);
			return sqlite.transaction(() => {
				const inserted: FeedRow[] = new Array(rows.length);
				for (let i = 0; i < rows.length; i += 1) {
					const row = rows[i]!;
					const id = row.id ?? crypto.randomUUID();
					const nextSyncAt = row.nextSyncAt ?? nowRounded;
					const createdAt = row.createdAt ?? nowRounded;
					const updatedAt = row.updatedAt ?? nowRounded;
					const pollingIntervalMinutes = row.pollingIntervalMinutes ?? 5;
					const syncStatus = row.syncStatus ?? 'idle';
					stmt.run(
						id,
						row.userId,
						row.categoryId,
						row.title,
						row.siteUrl ?? null,
						row.feedUrl,
						row.sourceId ?? null,
						row.pendingSourceId ?? null,
						row.customTitle ?? null,
						row.replacementRequestedAt ? toUnixSeconds(row.replacementRequestedAt) : null,
						row.refreshBlockedUntil ? toUnixSeconds(row.refreshBlockedUntil) : null,
						row.lastSyncErrorCode ?? null,
						row.faviconUrl ?? null,
						row.description ?? null,
						pollingIntervalMinutes,
						row.lastSyncedAt ? toUnixSeconds(row.lastSyncedAt) : null,
						row.lastSyncError ?? null,
						row.lastSyncErrorAt ? toUnixSeconds(row.lastSyncErrorAt) : null,
						toUnixSeconds(nextSyncAt),
						syncStatus,
						toUnixSeconds(createdAt),
						toUnixSeconds(updatedAt),
					);
					inserted[i] = {
						id,
						userId: row.userId,
						categoryId: row.categoryId,
						title: row.title,
						siteUrl: row.siteUrl ?? null,
						feedUrl: row.feedUrl,
						sourceId: row.sourceId ?? null,
						pendingSourceId: row.pendingSourceId ?? null,
						customTitle: row.customTitle ?? null,
						replacementRequestedAt: row.replacementRequestedAt ?? null,
						refreshBlockedUntil: row.refreshBlockedUntil ?? null,
						lastSyncErrorCode: row.lastSyncErrorCode ?? null,
						faviconUrl: row.faviconUrl ?? null,
						description: row.description ?? null,
						pollingIntervalMinutes,
						lastSyncedAt: row.lastSyncedAt ?? null,
						lastSyncError: row.lastSyncError ?? null,
						lastSyncErrorAt: row.lastSyncErrorAt ?? null,
						nextSyncAt,
						syncStatus,
						createdAt,
						updatedAt,
					};
				}
				return inserted;
			})();
		}
		const populated = rows.map((row) => ({
			...row,
			nextSyncAt: row.nextSyncAt ?? now,
		}));
		return this.db.transaction((tx) => {
			return tx.insert(feeds).values(populated).returning().all();
		});
	}

	async update(id: string, userId: string, data: Partial<typeof feeds.$inferInsert>) {
		const [feed] = await this.db
			.update(feeds)
			.set({ ...data, updatedAt: new Date() })
			.where(and(eq(feeds.id, id), eq(feeds.userId, userId)))
			.returning();
		return feed;
	}

	async delete(id: string, userId: string) {
		const [feed] = await this.db
			.delete(feeds)
			.where(and(eq(feeds.id, id), eq(feeds.userId, userId)))
			.returning();
		return feed;
	}

	async findDueForSync(limit: number) {
		return this.db.query.feeds.findMany({
			where: and(
				or(eq(feeds.syncStatus, 'idle'), eq(feeds.syncStatus, 'error')),
				sql`${feeds.nextSyncAt} <= unixepoch()`,
			),
			orderBy: [asc(feeds.nextSyncAt)],
			limit,
		});
	}

	async resetStaleSyncing(staleBefore: Date) {
		const now = new Date();
		return this.db
			.update(feeds)
			.set({
				syncStatus: 'error',
				nextSyncAt: now,
				lastSyncError: 'Previous sync was interrupted before it could finish',
				lastSyncErrorAt: now,
				updatedAt: now,
			})
			.where(and(eq(feeds.syncStatus, 'syncing'), lt(feeds.updatedAt, staleBefore)))
			.returning({
				id: feeds.id,
				userId: feeds.userId,
				title: feeds.title,
			});
	}
}
