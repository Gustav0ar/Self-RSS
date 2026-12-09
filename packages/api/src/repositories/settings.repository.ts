import { and, between, desc, eq, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { appSettings, auditLogs, feeds, syncRuns, userMetricsDaily } from '../db/schema.js';
import {
	fromRequiredUnixSeconds,
	fromUnixSeconds,
	getFastSqliteClient,
} from '../db/sqlite-fast.js';

interface RawSyncRunRow {
	id: string;
	feedId: string;
	feedTitle: string;
	startedAt: number;
	finishedAt: number | null;
	status: string;
	httpStatus: number | null;
	itemCount: number;
	errorMessage: string | null;
}

export interface DailyMetricRow {
	userId: string;
	date: string;
	articlesReadCount: number;
	feedsSyncedCount: number;
	searchCount: number;
	articlesSavedCount: number;
	offlineRestoresCount: number;
	articlesCompletedCount: number;
	feedFailuresCount: number;
}

const FIND_RECENT_SYNC_RUNS_SQL = `
	SELECT sr.id AS id, sr.feed_id AS feedId, f.title AS feedTitle,
		sr.started_at AS startedAt, sr.finished_at AS finishedAt,
		sr.status AS status, sr.http_status AS httpStatus,
		sr.item_count AS itemCount, sr.error_message AS errorMessage
	FROM sync_runs sr
	INNER JOIN feeds f ON +sr.feed_id = f.id
	WHERE f.user_id = ?
	ORDER BY sr.started_at DESC
	LIMIT ?
`;

const FIND_FEED_SYNC_RUNS_SQL = `
	SELECT sr.id AS id, sr.feed_id AS feedId, f.title AS feedTitle,
		sr.started_at AS startedAt, sr.finished_at AS finishedAt,
		sr.status AS status, sr.http_status AS httpStatus,
		sr.item_count AS itemCount, sr.error_message AS errorMessage
	FROM sync_runs sr
	INNER JOIN feeds f ON sr.feed_id = f.id
	WHERE sr.feed_id = ? AND f.user_id = ?
	ORDER BY sr.started_at DESC, sr.id DESC
	LIMIT ? OFFSET ?
`;

const INCREMENT_READ_COUNT_SQL = `
	INSERT INTO user_metrics_daily (user_id, date, is_active, articles_read_count)
	VALUES (?, ?, 1, ?)
	ON CONFLICT(user_id, date) DO UPDATE SET
		is_active = 1,
		articles_read_count = articles_read_count + excluded.articles_read_count
`;

const INCREMENT_SYNC_COUNT_SQL = `
	INSERT INTO user_metrics_daily (user_id, date, is_active, feeds_synced_count, feed_failures_count)
	VALUES (?, ?, 0, ?, ?)
	ON CONFLICT(user_id, date) DO UPDATE SET
		feeds_synced_count = feeds_synced_count + excluded.feeds_synced_count,
		feed_failures_count = feed_failures_count + excluded.feed_failures_count
`;

const INCREMENT_SEARCH_COUNT_SQL = `
	INSERT INTO user_metrics_daily (user_id, date, is_active, search_count)
	VALUES (?, ?, 1, 1)
	ON CONFLICT(user_id, date) DO UPDATE SET
		is_active = 1,
		search_count = search_count + 1
`;

const INCREMENT_PRODUCT_COUNTS_SQL = `
	INSERT INTO user_metrics_daily (
		user_id, date, is_active, articles_saved_count,
		offline_restores_count, articles_completed_count
	) VALUES (?, ?, 1, ?, ?, ?)
	ON CONFLICT(user_id, date) DO UPDATE SET
		is_active = 1,
		articles_saved_count = articles_saved_count + excluded.articles_saved_count,
		offline_restores_count = offline_restores_count + excluded.offline_restores_count,
		articles_completed_count = articles_completed_count + excluded.articles_completed_count
`;

const GET_DAILY_METRICS_SQL = `
	SELECT user_id AS userId, date AS date,
		articles_read_count AS articlesReadCount,
		feeds_synced_count AS feedsSyncedCount,
		search_count AS searchCount,
		articles_saved_count AS articlesSavedCount,
		offline_restores_count AS offlineRestoresCount,
		articles_completed_count AS articlesCompletedCount,
		feed_failures_count AS feedFailuresCount
	FROM user_metrics_daily
	WHERE user_id = ? AND date >= date('now', '-' || ? || ' day')
	ORDER BY date ASC
`;

function mapSyncRunRow(r: RawSyncRunRow) {
	return {
		id: r.id,
		feedId: r.feedId,
		feedTitle: r.feedTitle,
		startedAt: fromRequiredUnixSeconds(r.startedAt),
		finishedAt: fromUnixSeconds(r.finishedAt),
		status: r.status,
		httpStatus: r.httpStatus,
		itemCount: r.itemCount,
		errorMessage: r.errorMessage,
	};
}

export class AppSettingsRepository {
	constructor(private db: Database) {}

	async get() {
		const settings = await this.db.query.appSettings.findFirst({
			where: eq(appSettings.id, 1),
		});
		return settings ?? { id: 1, registrationLocked: false, updatedAt: new Date() };
	}

	async update(data: { registrationLocked?: boolean }) {
		const [settings] = await this.db
			.insert(appSettings)
			.values({ id: 1, ...data, updatedAt: new Date() })
			.onConflictDoUpdate({
				target: appSettings.id,
				set: { ...data, updatedAt: new Date() },
			})
			.returning();
		return settings!;
	}
}

export class SyncRunRepository {
	constructor(private db: Database) {}

	async create(feedId: string) {
		const [run] = await this.db.insert(syncRuns).values({ feedId }).returning();
		return run!;
	}

	async complete(
		id: string,
		data: { status: string; httpStatus?: number; itemCount: number; errorMessage?: string },
	) {
		const [run] = await this.db
			.update(syncRuns)
			.set({ ...data, finishedAt: new Date() })
			.where(eq(syncRuns.id, id))
			.returning();
		return run;
	}

	async findRecentByUser(userId: string, limit: number) {
		const sqlite = getFastSqliteClient(this.db);
		if (sqlite) {
			const rows = sqlite.query(FIND_RECENT_SYNC_RUNS_SQL).all(userId, limit) as RawSyncRunRow[];
			return rows.map(mapSyncRunRow);
		}
		return this.db
			.select({
				id: syncRuns.id,
				feedId: syncRuns.feedId,
				feedTitle: feeds.title,
				startedAt: syncRuns.startedAt,
				finishedAt: syncRuns.finishedAt,
				status: syncRuns.status,
				httpStatus: syncRuns.httpStatus,
				itemCount: syncRuns.itemCount,
				errorMessage: syncRuns.errorMessage,
			})
			.from(syncRuns)
			.innerJoin(feeds, eq(sql`+${syncRuns.feedId}`, feeds.id))
			.where(eq(feeds.userId, userId))
			.orderBy(desc(syncRuns.startedAt))
			.limit(limit);
	}

	async findByFeedForUser(userId: string, feedId: string, limit: number, offset: number) {
		const sqlite = getFastSqliteClient(this.db);
		if (sqlite) {
			const rows = sqlite
				.query(FIND_FEED_SYNC_RUNS_SQL)
				.all(feedId, userId, limit + 1, offset) as RawSyncRunRow[];
			return rows.map(mapSyncRunRow);
		}
		return this.db
			.select({
				id: syncRuns.id,
				feedId: syncRuns.feedId,
				feedTitle: feeds.title,
				startedAt: syncRuns.startedAt,
				finishedAt: syncRuns.finishedAt,
				status: syncRuns.status,
				httpStatus: syncRuns.httpStatus,
				itemCount: syncRuns.itemCount,
				errorMessage: syncRuns.errorMessage,
			})
			.from(syncRuns)
			.innerJoin(feeds, eq(syncRuns.feedId, feeds.id))
			.where(and(eq(syncRuns.feedId, feedId), eq(feeds.userId, userId)))
			.orderBy(desc(syncRuns.startedAt), desc(syncRuns.id))
			.limit(limit + 1)
			.offset(offset);
	}
}

export class MetricsRepository {
	constructor(private db: Database) {}

	async incrementReadCount(userId: string, amount = 1) {
		const today = new Date().toISOString().slice(0, 10);
		const sqlite = getFastSqliteClient(this.db);
		if (sqlite) {
			sqlite.query(INCREMENT_READ_COUNT_SQL).run(userId, today, amount);
			return;
		}
		await this.db
			.insert(userMetricsDaily)
			.values({ userId, date: today, articlesReadCount: amount })
			.onConflictDoUpdate({
				target: [userMetricsDaily.userId, userMetricsDaily.date],
				set: {
					isActive: true,
					articlesReadCount: sql`${userMetricsDaily.articlesReadCount} + ${amount}`,
				},
			});
	}

	async incrementSyncCount(userId: string, status: 'success' | 'failed') {
		const today = new Date().toISOString().slice(0, 10);
		const synced = status === 'success' ? 1 : 0;
		const failed = status === 'failed' ? 1 : 0;
		const sqlite = getFastSqliteClient(this.db);
		if (sqlite) {
			sqlite.query(INCREMENT_SYNC_COUNT_SQL).run(userId, today, synced, failed);
			return;
		}
		await this.db
			.insert(userMetricsDaily)
			.values({
				userId,
				date: today,
				isActive: false,
				feedsSyncedCount: synced,
				feedFailuresCount: failed,
			})
			.onConflictDoUpdate({
				target: [userMetricsDaily.userId, userMetricsDaily.date],
				set: {
					feedsSyncedCount: sql`${userMetricsDaily.feedsSyncedCount} + excluded.feeds_synced_count`,
					feedFailuresCount: sql`${userMetricsDaily.feedFailuresCount} + excluded.feed_failures_count`,
				},
			});
	}

	async incrementSearchCount(userId: string) {
		const today = new Date().toISOString().slice(0, 10);
		const sqlite = getFastSqliteClient(this.db);
		if (sqlite) {
			sqlite.query(INCREMENT_SEARCH_COUNT_SQL).run(userId, today);
			return;
		}
		await this.db
			.insert(userMetricsDaily)
			.values({ userId, date: today, searchCount: 1 })
			.onConflictDoUpdate({
				target: [userMetricsDaily.userId, userMetricsDaily.date],
				set: {
					isActive: true,
					searchCount: sql`${userMetricsDaily.searchCount} + 1`,
				},
			});
	}

	async incrementProductCounts(
		userId: string,
		counts: {
			articlesSaved?: number;
			offlineRestores?: number;
			articlesCompleted?: number;
		},
		date = new Date().toISOString().slice(0, 10),
	) {
		const articlesSaved = counts.articlesSaved ?? 0;
		const offlineRestores = counts.offlineRestores ?? 0;
		const articlesCompleted = counts.articlesCompleted ?? 0;
		const sqlite = getFastSqliteClient(this.db);
		if (sqlite) {
			sqlite
				.query(INCREMENT_PRODUCT_COUNTS_SQL)
				.run(userId, date, articlesSaved, offlineRestores, articlesCompleted);
			return;
		}
		await this.db
			.insert(userMetricsDaily)
			.values({
				userId,
				date,
				articlesSavedCount: articlesSaved,
				offlineRestoresCount: offlineRestores,
				articlesCompletedCount: articlesCompleted,
			})
			.onConflictDoUpdate({
				target: [userMetricsDaily.userId, userMetricsDaily.date],
				set: {
					isActive: true,
					articlesSavedCount: sql`${userMetricsDaily.articlesSavedCount} + ${articlesSaved}`,
					offlineRestoresCount: sql`${userMetricsDaily.offlineRestoresCount} + ${offlineRestores}`,
					articlesCompletedCount: sql`${userMetricsDaily.articlesCompletedCount} + ${articlesCompleted}`,
				},
			});
	}

	async getDailyMetrics(userId: string, days: number) {
		const sqlite = getFastSqliteClient(this.db);
		if (sqlite) {
			return sqlite.query(GET_DAILY_METRICS_SQL).all(userId, days) as DailyMetricRow[];
		}
		return this.db.query.userMetricsDaily.findMany({
			columns: { isActive: false },
			where: and(
				eq(userMetricsDaily.userId, userId),
				sql`${userMetricsDaily.date} >= date('now', '-' || ${days} || ' day')`,
			),
			orderBy: [userMetricsDaily.date],
		});
	}

	async getProductMetricsBetween(start: string, end: string) {
		return this.db
			.select({
				userId: userMetricsDaily.userId,
				isActive: userMetricsDaily.isActive,
				date: userMetricsDaily.date,
				articlesSavedCount: userMetricsDaily.articlesSavedCount,
				offlineRestoresCount: userMetricsDaily.offlineRestoresCount,
				articlesCompletedCount: userMetricsDaily.articlesCompletedCount,
				feedFailuresCount: userMetricsDaily.feedFailuresCount,
			})
			.from(userMetricsDaily)
			.where(between(userMetricsDaily.date, start, end))
			.orderBy(userMetricsDaily.date);
	}
}

export class AuditLogRepository {
	constructor(private db: Database) {}

	async create(data: {
		adminUserId: string;
		action: string;
		resource: string;
		details?: Record<string, unknown>;
	}) {
		const [entry] = await this.db.insert(auditLogs).values(data).returning();
		return entry!;
	}
}
