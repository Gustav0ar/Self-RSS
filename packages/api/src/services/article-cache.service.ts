import type Redis from 'ioredis';
import { CacheKeys, CacheTTL } from '../db/redis.js';
import type { ArticleRepository } from '../repositories/article.repository.js';
import type { FeedRepository } from '../repositories/feed.repository.js';
import { encodeCachedArticleCursor } from '../utils/article-cursor.js';
import { createLogger } from '../utils/logger.js';
import {
	type ArticleListCacheMeta,
	CACHED_ARTICLE_LIMIT,
	type CachedArticleList,
	type CacheMetrics,
	cacheableArticleRows,
	cacheMetricType,
	INVALIDATE_USER_CACHE_SCRIPT,
	INVALIDATE_USER_CACHE_SHA,
} from './article-cache.model.js';
import { REDIS_SCAN_BATCH, scanKeys } from './redis-scan.js';

const logger = createLogger();

// Warming lock TTL - prevents duplicate warming within this window
const WARMING_LOCK_TTL = 30; // seconds
const ACTIVITY_TRACK_THROTTLE_MS = 30_000;
const ACTIVE_USERS_ZSET_KEY = 'users:lastseen';
const scopedCacheSetKey = (userId: string) => `articles:list:scopes:${userId}`;

function isSortedLatestDesc(articles: readonly { displayedAt: string; id: string }[]): boolean {
	for (let i = 1; i < articles.length; i += 1) {
		const prev = articles[i - 1]!;
		const cur = articles[i]!;
		if (prev.displayedAt < cur.displayedAt) return false;
		if (prev.displayedAt === cur.displayedAt && prev.id < cur.id) return false;
	}
	return true;
}

export class ArticleCacheService {
	private readonly lastTrackedAt = new Map<string, number>();

	constructor(
		private articleRepo: ArticleRepository,
		private feedRepo: FeedRepository,
		private redis: Redis,
		private cacheMetrics?: CacheMetrics,
	) {}

	/**
	 * Get cached article list. Returns null if cache miss or stale generation.
	 * Checks generation to handle race conditions - if cache was invalidated while
	 * user was reading, return null to force fresh fetch.
	 */
	async getCachedArticleList(
		userId: string,
		options: {
			feedId?: string;
			categoryId?: string;
			unreadOnly?: boolean;
			savedOnly?: boolean;
			sort?: string;
			limit: number;
		},
	): Promise<CachedArticleList | null> {
		// The warmed list intentionally contains only the latest unread+read
		// snapshot. It cannot faithfully answer oldest-first or unread-only
		// initial pages because older unread rows may sit outside that bounded
		// snapshot. Let those views hit SQLite, where the complete scoped set is
		// available.
		if (options.unreadOnly || options.savedOnly || options.sort === 'oldest') {
			return null;
		}

		// Try scoped cache first
		let cacheKey: string | null = null;

		if (options.feedId) {
			cacheKey = CacheKeys.articleListByFeed(userId, options.feedId);
		} else if (options.categoryId) {
			cacheKey = CacheKeys.articleListByCategory(userId, options.categoryId);
		} else {
			cacheKey = CacheKeys.articleListCache(userId);
		}

		const metricType = cacheMetricType(options);
		const genKey = CacheKeys.articleCacheGeneration(userId);
		let cached: string | null;
		let genStr: string | null | undefined;
		if (typeof this.redis.mget === 'function') {
			const values = await this.redis.mget(cacheKey, genKey);
			cached = values[0] ?? null;
			genStr = values[1] ?? null;
		} else {
			cached = await this.redis.get(cacheKey);
		}
		if (!cached) {
			this.cacheMetrics?.recordCacheMiss(metricType);
			return null;
		}

		try {
			const data: CachedArticleList = JSON.parse(cached);

			// Check generation - if it doesn't match, cache was invalidated during read
			const currentGeneration =
				genStr !== undefined
					? genStr
						? Number.parseInt(genStr, 10)
						: 0
					: await this.getGeneration(userId);
			if (data.meta.generation !== currentGeneration) {
				logger.debug('Cache generation mismatch, treating as miss', {
					userId,
					cachedGen: data.meta.generation,
					currentGen: currentGeneration,
				});
				this.cacheMetrics?.recordCacheMiss(metricType);
				return null;
			}

			// Fast path: warmed lists are tagged sorted=true and already ordered descending.
			const ordered =
				data.meta.sorted || isSortedLatestDesc(data.articles)
					? data.articles
					: [...data.articles].sort((a, b) => {
							const timeDelta = Date.parse(b.displayedAt) - Date.parse(a.displayedAt);
							return timeDelta || b.id.localeCompare(a.id);
						});

			// Apply limit + cursor
			const cursorIndex = options.limit > 0 ? options.limit : 20;
			const hasMore =
				ordered.length > cursorIndex || (cursorIndex >= ordered.length && data.hasMore);
			const items = ordered
				.slice(0, cursorIndex)
				.map((article) =>
					typeof article.isSaved === 'boolean' ? article : { ...article, isSaved: false },
				);

			this.cacheMetrics?.recordCacheHit(metricType);
			return {
				articles: items,
				cursor: hasMore
					? encodeCachedArticleCursor(items[items.length - 1] ?? null, options.sort)
					: null,
				hasMore,
				meta: data.meta,
			};
		} catch (err) {
			logger.warn('Failed to parse cached article list, treating as miss', {
				userId,
				error: err instanceof Error ? err.message : String(err),
			});
			await this.redis.del(cacheKey);
			this.cacheMetrics?.recordCacheMiss(metricType);
			return null;
		}
	}

	/**
	 * Try to acquire warming lock. Returns false if warming is already in progress.
	 * This prevents duplicate warming from syncFeed and scheduled warming.
	 */
	async tryAcquireWarmingLock(userId: string): Promise<boolean> {
		const lockKey = CacheKeys.articleCacheWarming(userId);
		// NX = only set if not exists, EX = expire time
		const result = await this.redis.set(lockKey, '1', 'EX', WARMING_LOCK_TTL, 'NX');
		return result === 'OK';
	}

	/**
	 * Release warming lock (optional - it auto-expires)
	 */
	async releaseWarmingLock(userId: string): Promise<void> {
		const lockKey = CacheKeys.articleCacheWarming(userId);
		await this.redis.del(lockKey);
	}

	/**
	 * Pre-compute and cache article list for a user.
	 * Only populates if warming lock can be acquired (dedup).
	 */
	async populateCache(userId: string): Promise<void> {
		// Try to acquire lock - skip if another warming is in progress
		if (!(await this.tryAcquireWarmingLock(userId))) {
			logger.debug('Skipping cache population - warming already in progress', { userId });
			return;
		}

		try {
			await this.doPopulateCache(userId);
		} finally {
			// Lock will auto-expire, but release early to be responsive
			await this.releaseWarmingLock(userId);
		}
	}

	/**
	 * Internal method that actually populates the cache.
	 */
	private async doPopulateCache(userId: string): Promise<void> {
		const cacheKey = CacheKeys.articleListCache(userId);
		const metaKey = CacheKeys.articleListCacheMeta(userId);
		const generation = await this.getGeneration(userId);

		try {
			const feeds = await this.feedRepo.findAllByUser(userId);
			const feedIds = feeds.map((f) => f.id);

			if (feedIds.length === 0) {
				const empty: CachedArticleList = {
					articles: [],
					cursor: null,
					hasMore: false,
					meta: {
						syncedAt: new Date().toISOString(),
						newArticlesCount: 0,
						scope: 'all',
						generation,
					},
				};
				if (!(await this.isGenerationCurrent(userId, generation))) {
					return;
				}
				await this.writeScopedCache(userId, cacheKey, empty);
				return;
			}

			// Only cache the most recent articles - users see recent first
			const result = await this.articleRepo.findByFeeds(userId, feedIds, {
				limit: CACHED_ARTICLE_LIMIT,
				sort: 'latest',
				unreadOnly: false,
			});

			const cacheable = cacheableArticleRows(result);

			// Check for new articles since last sync
			const metaStr = await this.redis.get(metaKey);
			let newArticlesCount = 0;
			if (metaStr) {
				try {
					const prevMeta: ArticleListCacheMeta = JSON.parse(metaStr);
					const prevTime = new Date(prevMeta.syncedAt).getTime();
					newArticlesCount = cacheable.rows.filter(
						(a) => new Date(a.fetchedAt).getTime() > prevTime,
					).length;
				} catch {
					// Ignore
				}
			}

			const cached: CachedArticleList = {
				articles: cacheable.articles,
				cursor: cacheable.cursor,
				hasMore: cacheable.hasMore,
				meta: {
					syncedAt: new Date().toISOString(),
					newArticlesCount,
					scope: 'all',
					generation,
					sorted: true,
				},
			};

			if (!(await this.isGenerationCurrent(userId, generation))) {
				logger.debug('Skipping stale article cache population', { userId, generation });
				return;
			}

			await Promise.all([
				this.redis.setex(cacheKey, CacheTTL.articleList, JSON.stringify(cached)),
				this.redis.setex(metaKey, CacheTTL.articleList * 3, JSON.stringify(cached.meta)),
			]);

			logger.debug('Article cache populated', {
				userId,
				articleCount: cached.articles.length,
				newArticlesCount,
				generation,
			});
		} catch (err) {
			logger.error('Failed to populate article cache', {
				userId,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	/**
	 * Populate cache for a specific feed (used for targeted warming)
	 */
	async populateFeedCache(userId: string, feedId: string): Promise<void> {
		if (!(await this.tryAcquireWarmingLock(userId))) {
			return;
		}

		try {
			const cacheKey = CacheKeys.articleListByFeed(userId, feedId);
			const generation = await this.getGeneration(userId);

			const result = await this.articleRepo.findByFeeds(userId, [feedId], {
				limit: CACHED_ARTICLE_LIMIT,
				sort: 'latest',
				unreadOnly: false,
			});

			const cacheable = cacheableArticleRows(result);

			const cached: CachedArticleList = {
				articles: cacheable.articles,
				cursor: cacheable.cursor,
				hasMore: cacheable.hasMore,
				meta: {
					syncedAt: new Date().toISOString(),
					newArticlesCount: 0,
					scope: `feed:${feedId}`,
					generation,
					sorted: true,
				},
			};

			if (!(await this.isGenerationCurrent(userId, generation))) {
				return;
			}
			await this.writeScopedCache(userId, cacheKey, cached);
		} catch (err) {
			logger.error('Failed to populate feed cache', {
				userId,
				feedId,
				error: err instanceof Error ? err.message : String(err),
			});
		} finally {
			await this.releaseWarmingLock(userId);
		}
	}

	/**
	 * Populate cache for a specific category (used for targeted warming)
	 */
	async populateCategoryCache(userId: string, categoryId: string): Promise<void> {
		if (!(await this.tryAcquireWarmingLock(userId))) {
			return;
		}

		try {
			const cacheKey = CacheKeys.articleListByCategory(userId, categoryId);
			const generation = await this.getGeneration(userId);

			const feeds = await this.feedRepo.findByCategory(userId, categoryId);
			const feedIds = feeds.map((f) => f.id);

			if (feedIds.length === 0) {
				const empty: CachedArticleList = {
					articles: [],
					cursor: null,
					hasMore: false,
					meta: {
						syncedAt: new Date().toISOString(),
						newArticlesCount: 0,
						scope: `category:${categoryId}`,
						generation,
					},
				};
				if (!(await this.isGenerationCurrent(userId, generation))) {
					return;
				}
				await this.writeScopedCache(userId, cacheKey, empty);
				return;
			}

			const result = await this.articleRepo.findByFeeds(userId, feedIds, {
				limit: CACHED_ARTICLE_LIMIT,
				sort: 'latest',
				unreadOnly: false,
			});

			const cacheable = cacheableArticleRows(result);

			const cached: CachedArticleList = {
				articles: cacheable.articles,
				cursor: cacheable.cursor,
				hasMore: cacheable.hasMore,
				meta: {
					syncedAt: new Date().toISOString(),
					newArticlesCount: 0,
					scope: `category:${categoryId}`,
					generation,
				},
			};

			if (!(await this.isGenerationCurrent(userId, generation))) {
				return;
			}
			await this.writeScopedCache(userId, cacheKey, cached);
		} catch (err) {
			logger.error('Failed to populate category cache', {
				userId,
				categoryId,
				error: err instanceof Error ? err.message : String(err),
			});
		} finally {
			await this.releaseWarmingLock(userId);
		}
	}

	/**
	 * Invalidate all caches for a user and increment generation.
	 * This handles race conditions - if a user was reading during invalidation,
	 * they'll detect the generation mismatch and fetch fresh data.
	 */
	async invalidateCache(
		userId: string,
		options: { cleanupScoped?: boolean; updatedArticleIds?: string[] } = {},
	): Promise<void> {
		const genKey = CacheKeys.articleCacheGeneration(userId);
		const scopesKey = scopedCacheSetKey(userId);
		const cacheKey = CacheKeys.articleListCache(userId);
		const metaKey = CacheKeys.articleListCacheMeta(userId);
		const detailKeys = (options.updatedArticleIds ?? []).map((id) =>
			CacheKeys.articleDetail(userId, id),
		);
		const cleanupScoped = options.cleanupScoped !== false;

		if (typeof this.redis.evalsha === 'function' && typeof this.redis.eval === 'function') {
			const keys = [genKey, scopesKey, cacheKey, metaKey, ...detailKeys];
			const flag = cleanupScoped ? '1' : '0';
			try {
				await this.redis.evalsha(INVALIDATE_USER_CACHE_SHA, keys.length, ...keys, flag);
				return;
			} catch (err) {
				if (err instanceof Error && err.message.includes('NOSCRIPT')) {
					await this.redis.eval(INVALIDATE_USER_CACHE_SCRIPT, keys.length, ...keys, flag);
					return;
				}
				throw err;
			}
		}

		await this.incrementGeneration(userId);
		await this.redis.del(cacheKey, metaKey, ...detailKeys);
		if (!cleanupScoped) return;
		if (typeof this.redis.smembers === 'function') {
			const keys = await this.redis.smembers(scopesKey);
			if (keys.length > 0) await this.redis.del(scopesKey, ...keys);
			return;
		}
		const keys = await scanKeys(this.redis, `articles:list:${userId}:*`);
		if (keys.length > 0) await this.redis.del(...keys);
	}

	private async writeScopedCache(
		userId: string,
		cacheKey: string,
		payload: CachedArticleList,
	): Promise<void> {
		const serialized = JSON.stringify(payload);
		if (typeof this.redis.pipeline === 'function') {
			const scopesKey = scopedCacheSetKey(userId);
			const pipe = this.redis.pipeline();
			pipe.setex(cacheKey, CacheTTL.articleList, serialized);
			pipe.sadd(scopesKey, cacheKey);
			pipe.expire(scopesKey, CacheTTL.articleList * 2);
			await pipe.exec();
			return;
		}
		await this.redis.setex(cacheKey, CacheTTL.articleList, serialized);
	}

	/**
	 * Check if cache is warm for a user
	 */
	async isCacheWarm(userId: string): Promise<boolean> {
		const cacheKey = CacheKeys.articleListCache(userId);
		const exists = await this.redis.exists(cacheKey);
		return exists > 0;
	}

	/**
	 * Track user activity for priority warming
	 */
	async trackUserActivity(userId: string): Promise<void> {
		const now = Date.now();
		if (typeof this.redis.zadd === 'function') {
			const last = this.lastTrackedAt.get(userId);
			if (last !== undefined && now - last < ACTIVITY_TRACK_THROTTLE_MS) {
				return;
			}
			this.lastTrackedAt.set(userId, now);
			if (this.lastTrackedAt.size > 2000) {
				this.lastTrackedAt.clear();
			}
			await this.redis.zadd(ACTIVE_USERS_ZSET_KEY, now, userId);
			return;
		}
		const key = CacheKeys.userLastSeen(userId);
		await this.redis.setex(key, 60 * 60 * 24, new Date(now).toISOString()); // 24h TTL
	}

	/**
	 * Get users who were recently active (for priority warming)
	 */
	async getRecentlyActiveUserIds(
		withinMinutes: number = 10,
		limit: number = 25,
	): Promise<string[]> {
		if (limit <= 0) return [];

		const threshold = Date.now() - withinMinutes * 60 * 1000;
		if (typeof this.redis.zrevrangebyscore === 'function') {
			const ids = await this.redis.zrevrangebyscore(
				ACTIVE_USERS_ZSET_KEY,
				'+inf',
				threshold,
				'LIMIT',
				0,
				limit,
			);
			return ids;
		}
		const pattern = `user:lastseen:*`;
		const results: string[] = [];
		const seenUserIds = new Set<string>();
		let cursor = '0';

		do {
			const [nextCursor, keys] = await this.redis.scan(
				cursor,
				'MATCH',
				pattern,
				'COUNT',
				REDIS_SCAN_BATCH,
			);
			cursor = nextCursor;

			if (keys.length === 0) {
				continue;
			}

			// Use MGET for efficiency instead of N individual GET calls.
			const values = await this.redis.mget(...keys);
			for (let i = 0; i < keys.length; i++) {
				const key = keys[i];
				const lastSeen = values[i];
				if (!key || !lastSeen) {
					continue;
				}

				const timestamp = new Date(lastSeen).getTime();
				if (timestamp <= threshold) {
					continue;
				}

				// Extract userId from key pattern: user:lastseen:{userId}
				const userId = key.split(':')[2];
				if (userId && !seenUserIds.has(userId)) {
					seenUserIds.add(userId);
					results.push(userId);
					if (results.length >= limit) {
						return results;
					}
				}
			}
		} while (cursor !== '0');

		return results;
	}

	/**
	 * Get current cache generation for a user
	 */
	async getGeneration(userId: string): Promise<number> {
		const genKey = CacheKeys.articleCacheGeneration(userId);
		const gen = await this.redis.get(genKey);
		return gen ? parseInt(gen, 10) : 0;
	}

	private async isGenerationCurrent(userId: string, generation: number): Promise<boolean> {
		return (await this.getGeneration(userId)) === generation;
	}

	/**
	 * Increment cache generation for a user (called on invalidation)
	 */
	private async incrementGeneration(userId: string): Promise<void> {
		const genKey = CacheKeys.articleCacheGeneration(userId);
		// INCR is atomic and creates key if doesn't exist
		await this.redis.incr(genKey);
	}
}
