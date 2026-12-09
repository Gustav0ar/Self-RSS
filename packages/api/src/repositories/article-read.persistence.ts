import type { Database as BunDatabase } from 'bun:sqlite';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
	articleMedia,
	articleReads,
	articleSaves,
	articles,
	articleUserStates,
	feeds,
} from '../db/schema.js';

function getSqliteClient(db: Database): BunDatabase | null {
	const client = (db as { $client?: BunDatabase }).$client;
	return client && typeof client.query === 'function' ? client : null;
}

const fromUnixSeconds = (value: number | null): Date | null =>
	value == null ? null : new Date(value * 1000);

const ARTICLE_STATES_BATCH_SQL = `
	SELECT a.id AS id,
		ar.user_id IS NOT NULL AS isRead,
		s.user_id IS NOT NULL AS isSaved,
		coalesce(aus.read_revision, 0) AS readRevision,
		coalesce(aus.saved_revision, 0) AS savedRevision
	FROM json_each(?) AS ids
	INNER JOIN articles a ON a.id = ids.value
	INNER JOIN feeds f ON +a.feed_id = f.id AND f.user_id = ?
	LEFT JOIN article_reads ar ON ar.article_id = a.id AND ar.user_id = ?
	LEFT JOIN article_saves s ON s.article_id = a.id AND s.user_id = ?
	LEFT JOIN article_user_states aus ON aus.article_id = a.id AND aus.user_id = ?
`;

const ARTICLE_ETAG_META_SQL = `
	SELECT a.id AS id,
		a.hash AS hash,
		a.content_version AS contentVersion,
		ar.user_id IS NOT NULL AS isRead,
		s.user_id IS NOT NULL AS isSaved,
		coalesce(aus.read_revision, 0) AS readRevision,
		coalesce(aus.saved_revision, 0) AS savedRevision
	FROM articles a
	INNER JOIN feeds f ON +a.feed_id = f.id AND f.user_id = ?
	LEFT JOIN article_reads ar ON ar.article_id = a.id AND ar.user_id = ?
	LEFT JOIN article_saves s ON s.article_id = a.id AND s.user_id = ?
	LEFT JOIN article_user_states aus ON aus.article_id = a.id AND aus.user_id = ?
	WHERE a.id = ?
	LIMIT 1
`;

const ARTICLE_DETAILS_BATCH_SQL = `
	SELECT a.id AS id,
		a.feed_id AS feedId,
		a.guid AS guid,
		a.canonical_url AS canonicalUrl,
		a.title AS title,
		a.author AS author,
		a.excerpt AS excerpt,
		a.content_html AS contentHtml,
		a.content_text AS contentText,
		a.hero_image_url AS heroImageUrl,
		a.published_at AS publishedAt,
		a.fetched_at AS fetchedAt,
		a.hash AS hash,
		a.content_status AS contentStatus,
		a.content_version AS contentVersion,
		a.enrichment_queued_at AS enrichmentQueuedAt,
		a.enrichment_attempted_at AS enrichmentAttemptedAt,
		a.enriched_at AS enrichedAt,
		a.enrichment_error AS enrichmentError,
		f.title AS feedTitle,
		f.favicon_url AS feedFaviconUrl,
		f.site_url AS feedSiteUrl,
		ar.user_id IS NOT NULL AS isRead,
		s.user_id IS NOT NULL AS isSaved,
		coalesce(aus.read_revision, 0) AS readRevision,
		coalesce(aus.saved_revision, 0) AS savedRevision
	FROM json_each(?) AS ids
	INNER JOIN articles a ON a.id = ids.value
	INNER JOIN feeds f ON +a.feed_id = f.id AND f.user_id = ?
	LEFT JOIN article_reads ar ON ar.article_id = a.id AND ar.user_id = ?
	LEFT JOIN article_saves s ON s.article_id = a.id AND s.user_id = ?
	LEFT JOIN article_user_states aus ON aus.article_id = a.id AND aus.user_id = ?
`;

const ARTICLE_MEDIA_BATCH_SQL = `
	SELECT m.id AS id,
		m.article_id AS articleId,
		m.type AS type,
		m.provider AS provider,
		m.url AS url,
		m.embed_url AS embedUrl,
		m.width AS width,
		m.height AS height,
		m.position AS position
	FROM json_each(?) AS ids
	INNER JOIN article_media m ON m.article_id = ids.value
	ORDER BY m.position ASC
`;

interface RawStateRow {
	id: string;
	isRead: number;
	isSaved: number;
	readRevision: number;
	savedRevision: number;
}

interface RawEtagMetaRow {
	id: string;
	hash: string;
	contentVersion: number;
	isRead: number;
	isSaved: number;
	readRevision: number;
	savedRevision: number;
}

interface RawDetailRow {
	id: string;
	feedId: string;
	guid: string;
	canonicalUrl: string | null;
	title: string;
	author: string | null;
	excerpt: string | null;
	contentHtml: string | null;
	contentText: string | null;
	heroImageUrl: string | null;
	publishedAt: number | null;
	fetchedAt: number;
	hash: string;
	contentStatus: string;
	contentVersion: number;
	enrichmentQueuedAt: number | null;
	enrichmentAttemptedAt: number | null;
	enrichedAt: number | null;
	enrichmentError: string | null;
	feedTitle: string;
	feedFaviconUrl: string | null;
	feedSiteUrl: string | null;
	isRead: number;
	isSaved: number;
	readRevision: number;
	savedRevision: number;
}

type MediaRow = typeof articleMedia.$inferSelect;

function mapRawDetailRow(row: RawDetailRow) {
	return {
		...row,
		publishedAt: fromUnixSeconds(row.publishedAt),
		fetchedAt: new Date(row.fetchedAt * 1000),
		enrichmentQueuedAt: fromUnixSeconds(row.enrichmentQueuedAt),
		enrichmentAttemptedAt: fromUnixSeconds(row.enrichmentAttemptedAt),
		enrichedAt: fromUnixSeconds(row.enrichedAt),
		isRead: Boolean(row.isRead),
		isSaved: Boolean(row.isSaved),
	};
}

/** Current state for a bounded cached page, without loading article bodies. */
export async function findArticleStatesForUser(db: Database, userId: string, articleIds: string[]) {
	if (articleIds.length === 0) return [];
	const sqlite = getSqliteClient(db);
	if (sqlite) {
		const rows = sqlite
			.query(ARTICLE_STATES_BATCH_SQL)
			.all(JSON.stringify(articleIds), userId, userId, userId, userId) as RawStateRow[];
		return rows.map((row) => ({
			id: row.id,
			isRead: Boolean(row.isRead),
			isSaved: Boolean(row.isSaved),
			readRevision: row.readRevision,
			savedRevision: row.savedRevision,
		}));
	}
	return db
		.select({
			id: articles.id,
			isRead: sql`${articleReads.userId} IS NOT NULL`.mapWith(Boolean),
			isSaved: sql`${articleSaves.userId} IS NOT NULL`.mapWith(Boolean),
			readRevision: sql<number>`coalesce(${articleUserStates.readRevision}, 0)`,
			savedRevision: sql<number>`coalesce(${articleUserStates.savedRevision}, 0)`,
		})
		.from(articles)
		.innerJoin(feeds, and(eq(sql`+${articles.feedId}`, feeds.id), eq(feeds.userId, userId)))
		.leftJoin(
			articleReads,
			and(eq(articleReads.articleId, articles.id), eq(articleReads.userId, userId)),
		)
		.leftJoin(
			articleSaves,
			and(eq(articleSaves.articleId, articles.id), eq(articleSaves.userId, userId)),
		)
		.leftJoin(
			articleUserStates,
			and(eq(articleUserStates.articleId, articles.id), eq(articleUserStates.userId, userId)),
		)
		.where(inArray(articles.id, articleIds));
}

/** Lightweight metadata lookup for conditional ETag (304) validation without reading HTML/media blobs. */
export async function findArticleEtagMetaForUser(db: Database, userId: string, articleId: string) {
	const sqlite = getSqliteClient(db);
	if (sqlite) {
		const row = sqlite
			.query(ARTICLE_ETAG_META_SQL)
			.get(userId, userId, userId, userId, articleId) as RawEtagMetaRow | null;
		if (!row) return null;
		return {
			id: row.id,
			hash: row.hash,
			contentVersion: row.contentVersion,
			isRead: Boolean(row.isRead),
			isSaved: Boolean(row.isSaved),
			readRevision: row.readRevision,
			savedRevision: row.savedRevision,
		};
	}
	const [row] = await db
		.select({
			id: articles.id,
			hash: articles.hash,
			contentVersion: articles.contentVersion,
			isRead: sql<boolean>`${articleReads.userId} IS NOT NULL`,
			isSaved: sql<boolean>`${articleSaves.userId} IS NOT NULL`,
			readRevision: sql<number>`coalesce(${articleUserStates.readRevision}, 0)`,
			savedRevision: sql<number>`coalesce(${articleUserStates.savedRevision}, 0)`,
		})
		.from(articles)
		.innerJoin(feeds, and(eq(sql`+${articles.feedId}`, feeds.id), eq(feeds.userId, userId)))
		.leftJoin(
			articleReads,
			and(eq(articleReads.articleId, articles.id), eq(articleReads.userId, userId)),
		)
		.leftJoin(
			articleSaves,
			and(eq(articleSaves.articleId, articles.id), eq(articleSaves.userId, userId)),
		)
		.leftJoin(
			articleUserStates,
			and(eq(articleUserStates.articleId, articles.id), eq(articleUserStates.userId, userId)),
		)
		.where(eq(articles.id, articleId))
		.limit(1);

	return row ?? null;
}

export async function findArticleDetailForUser(db: Database, userId: string, articleId: string) {
	const [article] = await db
		.select({
			id: articles.id,
			feedId: articles.feedId,
			guid: articles.guid,
			canonicalUrl: articles.canonicalUrl,
			title: articles.title,
			author: articles.author,
			excerpt: articles.excerpt,
			contentHtml: articles.contentHtml,
			contentText: articles.contentText,
			heroImageUrl: articles.heroImageUrl,
			publishedAt: articles.publishedAt,
			fetchedAt: articles.fetchedAt,
			hash: articles.hash,
			contentStatus: articles.contentStatus,
			contentVersion: articles.contentVersion,
			enrichmentQueuedAt: articles.enrichmentQueuedAt,
			enrichmentAttemptedAt: articles.enrichmentAttemptedAt,
			enrichedAt: articles.enrichedAt,
			enrichmentError: articles.enrichmentError,
			feedTitle: feeds.title,
			feedFaviconUrl: feeds.faviconUrl,
			feedSiteUrl: feeds.siteUrl,
			isRead: sql<boolean>`${articleReads.userId} IS NOT NULL`,
			isSaved: sql<boolean>`${articleSaves.userId} IS NOT NULL`,
			readRevision: sql<number>`coalesce(${articleUserStates.readRevision}, 0)`,
			savedRevision: sql<number>`coalesce(${articleUserStates.savedRevision}, 0)`,
		})
		.from(articles)
		.innerJoin(feeds, and(eq(sql`+${articles.feedId}`, feeds.id), eq(feeds.userId, userId)))
		.leftJoin(
			articleReads,
			and(eq(articleReads.articleId, articles.id), eq(articleReads.userId, userId)),
		)
		.leftJoin(
			articleSaves,
			and(eq(articleSaves.articleId, articles.id), eq(articleSaves.userId, userId)),
		)
		.leftJoin(
			articleUserStates,
			and(eq(articleUserStates.articleId, articles.id), eq(articleUserStates.userId, userId)),
		)
		.where(eq(articles.id, articleId))
		.limit(1);

	if (!article) {
		return null;
	}

	const media = await db
		.select()
		.from(articleMedia)
		.where(eq(articleMedia.articleId, articleId))
		.orderBy(asc(articleMedia.position));

	return { ...article, media };
}

/** Load a bounded batch of full article details and their media in two queries. */
export async function findArticleDetailsForUser(
	db: Database,
	userId: string,
	articleIds: string[],
) {
	if (articleIds.length === 0) return [];

	const sqlite = getSqliteClient(db);
	if (sqlite) {
		const rawRows = sqlite
			.query(ARTICLE_DETAILS_BATCH_SQL)
			.all(JSON.stringify(articleIds), userId, userId, userId, userId) as RawDetailRow[];
		if (rawRows.length === 0) return [];

		const foundIdsJson = JSON.stringify(rawRows.map((row) => row.id));
		const allMedia = sqlite.query(ARTICLE_MEDIA_BATCH_SQL).all(foundIdsJson) as MediaRow[];
		const mediaByArticleId = new Map<string, MediaRow[]>();
		for (const item of allMedia) {
			const list = mediaByArticleId.get(item.articleId);
			if (list) list.push(item);
			else mediaByArticleId.set(item.articleId, [item]);
		}
		return rawRows.map((row) => ({
			...mapRawDetailRow(row),
			media: mediaByArticleId.get(row.id) ?? [],
		}));
	}

	const rows = await db
		.select({
			id: articles.id,
			feedId: articles.feedId,
			guid: articles.guid,
			canonicalUrl: articles.canonicalUrl,
			title: articles.title,
			author: articles.author,
			excerpt: articles.excerpt,
			contentHtml: articles.contentHtml,
			contentText: articles.contentText,
			heroImageUrl: articles.heroImageUrl,
			publishedAt: articles.publishedAt,
			fetchedAt: articles.fetchedAt,
			hash: articles.hash,
			contentStatus: articles.contentStatus,
			contentVersion: articles.contentVersion,
			enrichmentQueuedAt: articles.enrichmentQueuedAt,
			enrichmentAttemptedAt: articles.enrichmentAttemptedAt,
			enrichedAt: articles.enrichedAt,
			enrichmentError: articles.enrichmentError,
			feedTitle: feeds.title,
			feedFaviconUrl: feeds.faviconUrl,
			feedSiteUrl: feeds.siteUrl,
			isRead: sql<boolean>`${articleReads.userId} IS NOT NULL`,
			isSaved: sql<boolean>`${articleSaves.userId} IS NOT NULL`,
			readRevision: sql<number>`coalesce(${articleUserStates.readRevision}, 0)`,
			savedRevision: sql<number>`coalesce(${articleUserStates.savedRevision}, 0)`,
		})
		.from(articles)
		.innerJoin(feeds, and(eq(sql`+${articles.feedId}`, feeds.id), eq(feeds.userId, userId)))
		.leftJoin(
			articleReads,
			and(eq(articleReads.articleId, articles.id), eq(articleReads.userId, userId)),
		)
		.leftJoin(
			articleSaves,
			and(eq(articleSaves.articleId, articles.id), eq(articleSaves.userId, userId)),
		)
		.leftJoin(
			articleUserStates,
			and(eq(articleUserStates.articleId, articles.id), eq(articleUserStates.userId, userId)),
		)
		.where(inArray(articles.id, articleIds));

	if (rows.length === 0) return [];

	const foundIds = rows.map((row) => row.id);
	const allMedia = await db
		.select()
		.from(articleMedia)
		.where(inArray(articleMedia.articleId, foundIds))
		.orderBy(asc(articleMedia.position));

	const mediaByArticleId = new Map<string, typeof allMedia>();
	for (const item of allMedia) {
		const list = mediaByArticleId.get(item.articleId);
		if (list) {
			list.push(item);
		} else {
			mediaByArticleId.set(item.articleId, [item]);
		}
	}

	return rows.map((row) => ({
		...row,
		media: mediaByArticleId.get(row.id) ?? [],
	}));
}
