import type { Database as BunDatabase } from 'bun:sqlite';
import { getRawDb } from '../db/client.js';
import { decodeArticleCursor } from '../utils/article-cursor.js';
import {
	type ArticleScope,
	mapSearchRow,
	type RawSearchRow,
	type SearchRow,
	toFtsQuery,
} from './article-query.helpers.js';

export function searchArticles(
	rawDbOverride: BunDatabase | undefined,
	userId: string,
	query: string,
	feedIds: string[],
	limit: number,
	cursor?: string,
): SearchRow[] {
	if (feedIds.length === 0) return [];
	const ftsQuery = toFtsQuery(query);
	if (!ftsQuery) return [];

	const params: (string | number)[] = [ftsQuery, ...feedIds];
	const cursorCondition = appendSearchCursor(params, cursor);
	params.push(limit + 1, userId, userId, userId);
	const feedIdPlaceholders = feedIds.map(() => '?').join(', ');
	const querySql = buildTwoPhaseSearchSql(`a.feed_id IN (${feedIdPlaceholders})`, cursorCondition);
	return runSearch(rawDbOverride, querySql, params);
}

export function searchArticlesByScope(
	rawDbOverride: BunDatabase | undefined,
	scope: ArticleScope,
	query: string,
	limit: number,
	cursor?: string,
): SearchRow[] {
	const ftsQuery = toFtsQuery(query);
	if (!ftsQuery) return [];

	const params: (string | number)[] = [ftsQuery];
	let scopeFilter: string;
	if (scope.categoryId) {
		scopeFilter =
			'a.feed_id IN (WITH RECURSIVE category_scope(id) AS (SELECT id FROM categories WHERE id = ? AND user_id = ? UNION ALL SELECT child.id FROM categories child INNER JOIN category_scope parent ON child.parent_category_id = parent.id WHERE child.user_id = ?) SELECT id FROM feeds WHERE user_id = ? AND category_id IN (SELECT id FROM category_scope)';
		params.push(scope.categoryId, scope.userId, scope.userId, scope.userId);
		if (scope.feedId) {
			scopeFilter += ' AND id = ?';
			params.push(scope.feedId);
		}
		scopeFilter += ')';
	} else if (scope.feedId) {
		scopeFilter = 'a.feed_id IN (SELECT id FROM feeds WHERE user_id = ? AND id = ?)';
		params.push(scope.userId, scope.feedId);
	} else {
		scopeFilter = 'a.feed_id IN (SELECT id FROM feeds WHERE user_id = ?)';
		params.push(scope.userId);
	}

	const cursorCondition = appendSearchCursor(params, cursor);
	params.push(limit + 1, scope.userId, scope.userId, scope.userId);
	const querySql = buildTwoPhaseSearchSql(scopeFilter, cursorCondition);
	return runSearch(rawDbOverride, querySql, params);
}

function appendSearchCursor(params: (string | number)[], cursor?: string) {
	const decodedCursor = decodeArticleCursor(cursor, 'latest');
	if (decodedCursor?.ftsRank == null) return '';
	params.push(
		decodedCursor.ftsRank,
		decodedCursor.ftsRank,
		decodedCursor.seconds,
		decodedCursor.seconds,
		decodedCursor.id,
	);
	return ' AND (articles_fts.rank > ? OR (articles_fts.rank = ? AND (coalesce(a.published_at, a.fetched_at) < ? OR (coalesce(a.published_at, a.fetched_at) = ? AND a.id < ?))))';
}

/**
 * Two-phase Top-K FTS5 query: rank and slice inside `top_hits` using only FTS5 +
 * article scope/timestamps, then join feed metadata and user state tables for at
 * most `limit + 1` winners instead of every matching document.
 */
function buildTwoPhaseSearchSql(scopeFilter: string, cursorCondition: string) {
	return `WITH top_hits AS (SELECT a.rowid AS a_rowid, articles_fts.rank AS fts_rank FROM articles_fts INNER JOIN articles a ON a.rowid = articles_fts.rowid WHERE articles_fts MATCH ? AND ${scopeFilter}${cursorCondition} ORDER BY articles_fts.rank ASC, coalesce(a.published_at, a.fetched_at) DESC, a.id DESC LIMIT ?) SELECT a.id, a.feed_id as feedId, a.canonical_url as canonicalUrl, a.title, a.author, a.excerpt, a.hero_image_url as heroImageUrl, a.published_at as publishedAt, a.fetched_at as fetchedAt, a.content_status as contentStatus, a.content_version as contentVersion, f.title as feedTitle, f.favicon_url as feedFaviconUrl, ar.user_id IS NOT NULL as isRead, article_saves.user_id IS NOT NULL as isSaved, coalesce(aus.read_revision, 0) as readRevision, coalesce(aus.saved_revision, 0) as savedRevision, th.fts_rank as ftsRank FROM top_hits th INNER JOIN articles a ON a.rowid = th.a_rowid INNER JOIN feeds f ON a.feed_id = f.id LEFT JOIN article_reads ar ON a.id = ar.article_id AND ar.user_id = ? LEFT JOIN article_saves ON a.id = article_saves.article_id AND article_saves.user_id = ? LEFT JOIN article_user_states aus ON a.id = aus.article_id AND aus.user_id = ? ORDER BY th.fts_rank ASC, coalesce(a.published_at, a.fetched_at) DESC, a.id DESC`;
}

function runSearch(
	rawDbOverride: BunDatabase | undefined,
	querySql: string,
	params: (string | number)[],
): SearchRow[] {
	const rawDb = rawDbOverride ?? getRawDb();
	if (!rawDb) return [];
	const rows = rawDb.query(querySql).all(...params) as RawSearchRow[];
	return rows.map(mapSearchRow);
}
