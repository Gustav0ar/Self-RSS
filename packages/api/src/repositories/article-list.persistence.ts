import type { Database as BunDatabase } from 'bun:sqlite';
import type { Database } from '../db/client.js';
import {
	fromRequiredUnixSeconds,
	fromUnixSeconds,
	getFastSqliteClient,
} from '../db/sqlite-fast.js';
import { decodeArticleCursor } from '../utils/article-cursor.js';
import type { ArticleScope } from './article-query.helpers.js';

export interface ArticleListQueryOptions {
	limit: number;
	cursor?: string;
	sort?: string;
	unreadOnly?: boolean;
	savedOnly?: boolean;
}

export interface ArticleListRow {
	id: string;
	feedId: string;
	canonicalUrl: string | null;
	title: string;
	author: string | null;
	excerpt: string | null;
	heroImageUrl: string | null;
	contentStatus: string;
	contentVersion: number;
	publishedAt: Date | null;
	fetchedAt: Date;
	feedTitle: string;
	feedFaviconUrl: string | null;
	isRead: boolean;
	isSaved: boolean;
	readRevision: number;
	savedRevision: number;
}

interface RawArticleListRow {
	id: string;
	feedId: string;
	canonicalUrl: string | null;
	title: string;
	author: string | null;
	excerpt: string | null;
	heroImageUrl: string | null;
	contentStatus: string;
	contentVersion: number;
	publishedAt: number | null;
	fetchedAt: number;
	feedTitle: string;
	feedFaviconUrl: string | null;
	isRead: number;
	isSaved: number;
	readRevision: number;
	savedRevision: number;
}

const SELECT_COLUMNS = `
	a.id AS id,
	a.feed_id AS feedId,
	a.canonical_url AS canonicalUrl,
	a.title AS title,
	a.author AS author,
	a.excerpt AS excerpt,
	a.hero_image_url AS heroImageUrl,
	a.content_status AS contentStatus,
	a.content_version AS contentVersion,
	a.published_at AS publishedAt,
	a.fetched_at AS fetchedAt,
	f.title AS feedTitle,
	f.favicon_url AS feedFaviconUrl,
	ar.user_id IS NOT NULL AS isRead,
	%SAVED_EXPR% AS isSaved,
	coalesce(aus.read_revision, 0) AS readRevision,
	coalesce(aus.saved_revision, 0) AS savedRevision
`;

const CATEGORY_CTE = `WITH RECURSIVE category_scope(id) AS (
	SELECT id FROM categories WHERE id = ? AND user_id = ?
	UNION ALL
	SELECT child.id FROM categories child
	INNER JOIN category_scope parent ON child.parent_category_id = parent.id
	WHERE child.user_id = ?
)`;

function mapArticleListRows(rows: RawArticleListRow[]): ArticleListRow[] {
	const out: ArticleListRow[] = new Array(rows.length);
	for (let i = 0; i < rows.length; i += 1) {
		const r = rows[i]!;
		out[i] = {
			id: r.id,
			feedId: r.feedId,
			canonicalUrl: r.canonicalUrl,
			title: r.title,
			author: r.author,
			excerpt: r.excerpt,
			heroImageUrl: r.heroImageUrl,
			contentStatus: r.contentStatus,
			contentVersion: r.contentVersion,
			publishedAt: fromUnixSeconds(r.publishedAt),
			fetchedAt: fromRequiredUnixSeconds(r.fetchedAt),
			feedTitle: r.feedTitle,
			feedFaviconUrl: r.feedFaviconUrl,
			isRead: Boolean(r.isRead),
			isSaved: Boolean(r.isSaved),
			readRevision: r.readRevision,
			savedRevision: r.savedRevision,
		};
	}
	return out;
}

function buildCursorClause(
	sort: string | undefined,
	cursor: string | undefined,
	params: (string | number)[],
): string {
	const decoded = decodeArticleCursor(cursor, sort);
	if (!decoded) return '';
	params.push(decoded.seconds, decoded.seconds, decoded.id);
	return sort === 'oldest'
		? ' AND (coalesce(a.published_at, a.fetched_at) > ? OR (coalesce(a.published_at, a.fetched_at) = ? AND a.id > ?))'
		: ' AND (coalesce(a.published_at, a.fetched_at) < ? OR (coalesce(a.published_at, a.fetched_at) = ? AND a.id < ?))';
}

function querySavedTwoPhase(
	sqlite: BunDatabase,
	scope: ArticleScope,
	options: ArticleListQueryOptions,
): ArticleListRow[] {
	const params: (string | number)[] = [];
	const orderDir = options.sort === 'oldest' ? 'ASC' : 'DESC';

	let ctePrefix = 'WITH ';
	let scopePredicate = '';
	if (scope.categoryId) {
		ctePrefix = `${CATEGORY_CTE}, `;
		params.push(scope.categoryId, scope.userId, scope.userId);
	}
	// Bindings for top_saved
	params.push(scope.userId); // f.user_id = ?
	if (options.unreadOnly) {
		params.push(scope.userId); // ar.user_id = ?
	}
	params.push(scope.userId); // s.user_id = ?
	if (scope.feedId) {
		scopePredicate += ' AND a.feed_id = ?';
		params.push(scope.feedId);
	}
	if (scope.categoryId) {
		scopePredicate += ' AND f.category_id IN (SELECT id FROM category_scope)';
	}
	if (options.unreadOnly) {
		scopePredicate += ' AND ar.user_id IS NULL';
	}
	const cursorClause = buildCursorClause(options.sort, options.cursor, params);
	params.push(options.limit + 1);
	// Outer joins
	params.push(scope.userId, scope.userId);

	const unreadJoin = options.unreadOnly
		? 'LEFT JOIN article_reads ar ON ar.article_id = a.id AND ar.user_id = ?'
		: '';
	const sqlText = `${ctePrefix}top_saved AS (
		SELECT a.rowid AS a_rowid, coalesce(a.published_at, a.fetched_at) AS sort_ts, a.id AS a_id
		FROM article_saves s
		INNER JOIN articles a ON a.id = s.article_id
		INNER JOIN feeds f ON +a.feed_id = f.id AND f.user_id = ?
		${unreadJoin}
		WHERE s.user_id = ?${scopePredicate}${cursorClause}
		ORDER BY sort_ts ${orderDir}, a.id ${orderDir}
		LIMIT ?
	)
	SELECT ${SELECT_COLUMNS.replace('%SAVED_EXPR%', '1')}
	FROM top_saved ts
	INNER JOIN articles a ON a.rowid = ts.a_rowid
	INNER JOIN feeds f ON f.id = a.feed_id
	LEFT JOIN article_reads ar ON ar.article_id = a.id AND ar.user_id = ?
	LEFT JOIN article_user_states aus ON aus.article_id = a.id AND aus.user_id = ?
	ORDER BY ts.sort_ts ${orderDir}, ts.a_id ${orderDir}`;

	const rows = sqlite.query(sqlText).all(...params) as RawArticleListRow[];
	return mapArticleListRows(rows);
}

/** Fast cached prepared-statement path for `ArticleRepository.findByScope`. */
export function findArticlesByScopeFast(
	db: Database,
	scope: ArticleScope,
	options: ArticleListQueryOptions,
): ArticleListRow[] | null {
	const sqlite = getFastSqliteClient(db);
	if (!sqlite) return null;

	if (options.savedOnly) {
		return querySavedTwoPhase(sqlite, scope, options);
	}

	const params: (string | number)[] = [];
	const orderDir = options.sort === 'oldest' ? 'ASC' : 'DESC';
	const useSortIndex = !scope.feedId;

	let ctePrefix = '';
	if (scope.categoryId) {
		ctePrefix = `${CATEGORY_CTE} `;
		params.push(scope.categoryId, scope.userId, scope.userId);
	}

	// LEFT JOIN bindings
	params.push(scope.userId, scope.userId, scope.userId);

	// WHERE predicates
	const whereParts: string[] = ['f.user_id = ?'];
	params.push(scope.userId);
	if (scope.feedId) {
		whereParts.push('a.feed_id = ?');
		params.push(scope.feedId);
	}
	if (scope.categoryId) {
		whereParts.push('f.category_id IN (SELECT id FROM category_scope)');
	}
	if (options.unreadOnly) {
		whereParts.push('ar.user_id IS NULL');
	}
	const cursorClause = buildCursorClause(options.sort, options.cursor, params);
	params.push(options.limit + 1);

	const feedJoinCond = useSortIndex ? '+a.feed_id = f.id' : 'a.feed_id = f.id';
	const sqlText = `${ctePrefix}SELECT ${SELECT_COLUMNS.replace('%SAVED_EXPR%', 's.user_id IS NOT NULL')}
		FROM articles a
		INNER JOIN feeds f ON ${feedJoinCond}
		LEFT JOIN article_reads ar ON ar.article_id = a.id AND ar.user_id = ?
		LEFT JOIN article_saves s ON s.article_id = a.id AND s.user_id = ?
		LEFT JOIN article_user_states aus ON aus.article_id = a.id AND aus.user_id = ?
		WHERE ${whereParts.join(' AND ')}${cursorClause}
		ORDER BY coalesce(a.published_at, a.fetched_at) ${orderDir}, a.id ${orderDir}
		LIMIT ?`;

	const rows = sqlite.query(sqlText).all(...params) as RawArticleListRow[];
	return mapArticleListRows(rows);
}

/** Fast cached prepared-statement path for `ArticleRepository.findByFeeds`. */
export function findArticlesByFeedsFast(
	db: Database,
	userId: string,
	feedIds: string[],
	options: ArticleListQueryOptions,
): ArticleListRow[] | null {
	const sqlite = getFastSqliteClient(db);
	if (!sqlite) return null;
	if (feedIds.length === 0) return [];

	const params: (string | number)[] = [];
	const orderDir = options.sort === 'oldest' ? 'ASC' : 'DESC';
	const useSortIndex = !options.savedOnly && feedIds.length > 3;

	params.push(userId, userId, userId); // ar, s, aus joins

	const whereParts: string[] = [];
	if (feedIds.length === 1) {
		whereParts.push('a.feed_id = ?');
		params.push(feedIds[0]!);
	} else {
		whereParts.push(
			useSortIndex
				? '+a.feed_id IN (SELECT value FROM json_each(?))'
				: 'a.feed_id IN (SELECT value FROM json_each(?))',
		);
		params.push(JSON.stringify(feedIds));
	}
	if (options.unreadOnly) {
		whereParts.push('ar.user_id IS NULL');
	}
	const cursorClause = buildCursorClause(options.sort, options.cursor, params);
	params.push(options.limit + 1);

	const feedJoinCond = useSortIndex ? '+a.feed_id = f.id' : 'a.feed_id = f.id';
	const savesJoin = options.savedOnly
		? 'INNER JOIN article_saves s ON s.article_id = a.id AND s.user_id = ?'
		: 'LEFT JOIN article_saves s ON s.article_id = a.id AND s.user_id = ?';
	const savedExpr = options.savedOnly ? '1' : 's.user_id IS NOT NULL';

	const sqlText = `SELECT ${SELECT_COLUMNS.replace('%SAVED_EXPR%', savedExpr)}
		FROM articles a
		INNER JOIN feeds f ON ${feedJoinCond}
		LEFT JOIN article_reads ar ON ar.article_id = a.id AND ar.user_id = ?
		${savesJoin}
		LEFT JOIN article_user_states aus ON aus.article_id = a.id AND aus.user_id = ?
		WHERE ${whereParts.join(' AND ')}${cursorClause}
		ORDER BY coalesce(a.published_at, a.fetched_at) ${orderDir}, a.id ${orderDir}
		LIMIT ?`;

	const rows = sqlite.query(sqlText).all(...params) as RawArticleListRow[];
	return mapArticleListRows(rows);
}

const COUNT_ALL_BY_USER_SQL =
	'SELECT count(*) AS count FROM articles a INNER JOIN feeds f ON a.feed_id = f.id WHERE f.user_id = ?';
const COUNT_BY_FEED_SQL =
	'SELECT count(*) AS count FROM articles a INNER JOIN feeds f ON a.feed_id = f.id WHERE f.user_id = ? AND a.feed_id = ?';
const COUNT_READ_ALL_SQL = 'SELECT count(*) AS count FROM article_reads WHERE user_id = ?';
const COUNT_READ_BY_FEED_SQL =
	'SELECT count(*) AS count FROM article_reads r INNER JOIN articles a ON r.article_id = a.id INNER JOIN feeds f ON a.feed_id = f.id WHERE r.user_id = ? AND f.user_id = ? AND a.feed_id = ?';

export function countArticlesByScopeFast(db: Database, scope: ArticleScope): number | null {
	const sqlite = getFastSqliteClient(db);
	if (!sqlite) return null;
	if (!scope.categoryId) {
		const row = scope.feedId
			? (sqlite.query(COUNT_BY_FEED_SQL).get(scope.userId, scope.feedId) as {
					count: number;
				} | null)
			: (sqlite.query(COUNT_ALL_BY_USER_SQL).get(scope.userId) as { count: number } | null);
		return row?.count ?? 0;
	}
	const params: string[] = [scope.categoryId, scope.userId, scope.userId, scope.userId];
	let feedCond = '';
	if (scope.feedId) {
		feedCond = ' AND a.feed_id = ?';
		params.push(scope.feedId);
	}
	const row = sqlite
		.query(
			`${CATEGORY_CTE} SELECT count(*) AS count FROM articles a INNER JOIN feeds f ON a.feed_id = f.id WHERE f.user_id = ? AND f.category_id IN (SELECT id FROM category_scope)${feedCond}`,
		)
		.get(...params) as { count: number } | null;
	return row?.count ?? 0;
}

export function countReadArticlesByScopeFast(db: Database, scope: ArticleScope): number | null {
	const sqlite = getFastSqliteClient(db);
	if (!sqlite) return null;
	if (!scope.feedId && !scope.categoryId) {
		const row = sqlite.query(COUNT_READ_ALL_SQL).get(scope.userId) as { count: number } | null;
		return row?.count ?? 0;
	}
	if (!scope.categoryId && scope.feedId) {
		const row = sqlite
			.query(COUNT_READ_BY_FEED_SQL)
			.get(scope.userId, scope.userId, scope.feedId) as { count: number } | null;
		return row?.count ?? 0;
	}
	const params: string[] = [
		scope.categoryId!,
		scope.userId,
		scope.userId,
		scope.userId,
		scope.userId,
	];
	let feedCond = '';
	if (scope.feedId) {
		feedCond = ' AND a.feed_id = ?';
		params.push(scope.feedId);
	}
	const row = sqlite
		.query(
			`${CATEGORY_CTE} SELECT count(*) AS count FROM article_reads r INNER JOIN articles a ON r.article_id = a.id INNER JOIN feeds f ON a.feed_id = f.id WHERE r.user_id = ? AND f.user_id = ? AND f.category_id IN (SELECT id FROM category_scope)${feedCond}`,
		)
		.get(...params) as { count: number } | null;
	return row?.count ?? 0;
}
