import { createHash } from 'node:crypto';
import type { ArticleRepository } from '../repositories/article.repository.js';
import { encodeArticleCursor } from '../utils/article-cursor.js';
import type { MetricsService } from './metrics.service.js';

// Users see recent articles first, so cache only the hot initial page window.
export const CACHED_ARTICLE_LIMIT = 100;

export interface CachedArticleList {
	articles: CachedArticle[];
	cursor: string | null;
	hasMore: boolean;
	meta: ArticleListCacheMeta;
}

export interface CachedArticle {
	id: string;
	feedId: string;
	feedTitle: string;
	feedFaviconUrl: string | null;
	canonicalUrl: string | null;
	title: string;
	author: string | null;
	excerpt: string | null;
	heroImageUrl: string | null;
	publishedAt: string | null;
	displayedAt: string;
	isRead: boolean;
	isSaved: boolean;
	contentStatus: string;
	contentVersion: number;
}

export interface ArticleListCacheMeta {
	syncedAt: string;
	newArticlesCount: number;
	scope?: string;
	generation: number;
	sorted?: boolean;
}

export const INVALIDATE_USER_CACHE_SCRIPT = `
local gen = redis.call("INCR", KEYS[1])
local scopesKey = KEYS[2]
local delKeys = {}
for i = 3, #KEYS do
	delKeys[#delKeys + 1] = KEYS[i]
end
if ARGV[1] == "1" then
	local scoped = redis.call("SMEMBERS", scopesKey)
	if #scoped > 0 then
		delKeys[#delKeys + 1] = scopesKey
		for i = 1, #scoped do
			delKeys[#delKeys + 1] = scoped[i]
		end
	end
end
if #delKeys > 0 then
	for i = 1, #delKeys, 1000 do
		local last = math.min(i + 999, #delKeys)
		redis.call("DEL", unpack(delKeys, i, last))
	end
end
return gen
`;
export const INVALIDATE_USER_CACHE_SHA = createHash('sha1')
	.update(INVALIDATE_USER_CACHE_SCRIPT)
	.digest('hex');

export type CacheMetrics = Pick<MetricsService, 'recordCacheHit' | 'recordCacheMiss'>;

export function cacheMetricType(options: { feedId?: string; categoryId?: string }): string {
	if (options.feedId) return 'article_list_feed';
	if (options.categoryId) return 'article_list_category';
	return 'article_list';
}

export function cacheableArticleRows(
	result: Awaited<ReturnType<ArticleRepository['findByFeeds']>>,
): {
	articles: CachedArticle[];
	cursor: string | null;
	hasMore: boolean;
	rows: typeof result;
} {
	const hasMore = result.length > CACHED_ARTICLE_LIMIT;
	const rows = result.slice(0, CACHED_ARTICLE_LIMIT);
	return {
		rows,
		articles: rows.map((article) => ({
			id: article.id,
			feedId: article.feedId,
			feedTitle: article.feedTitle,
			feedFaviconUrl: article.feedFaviconUrl,
			canonicalUrl: article.canonicalUrl,
			title: article.title,
			author: article.author,
			excerpt: article.excerpt,
			heroImageUrl: article.heroImageUrl,
			publishedAt: article.publishedAt?.toISOString() ?? null,
			displayedAt: (article.publishedAt ?? article.fetchedAt).toISOString(),
			isRead: Boolean(article.isRead),
			isSaved: Boolean(article.isSaved),
			contentStatus: article.contentStatus,
			contentVersion: article.contentVersion,
		})),
		cursor: hasMore ? encodeArticleCursor(rows[rows.length - 1] ?? null, 'latest') : null,
		hasMore,
	};
}
