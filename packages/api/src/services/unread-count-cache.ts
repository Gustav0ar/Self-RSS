import type Redis from 'ioredis';
import { CacheKeys } from '../db/redis.js';
import type { ArticleRepository } from '../repositories/article.repository.js';

const UNREAD_COUNT_CACHE_TTL_SECONDS = 60;

/**
 * Reads per-feed unread counts for a user, backed by a short-TTL Redis snapshot
 * at `CacheKeys.unreadCount(userId)` that is invalidated on every read-state,
 * feed-sync, and feed-lifecycle mutation.
 */
export async function getUnreadCountByFeedCached(
	articleRepo: ArticleRepository,
	redis: Redis | undefined,
	userId: string,
	feedIds: string[],
	isFullUserScope: boolean,
): Promise<Map<string, number>> {
	if (!redis || typeof redis.get !== 'function' || typeof redis.setex !== 'function') {
		return articleRepo.unreadCountByFeed(userId, feedIds);
	}
	if (feedIds.length === 0) {
		return new Map();
	}

	const key = CacheKeys.unreadCount(userId);
	try {
		const cached = await redis.get(key);
		if (cached) {
			const parsed = JSON.parse(cached) as Record<string, number>;
			if (parsed && typeof parsed === 'object') {
				const result = new Map<string, number>();
				for (const feedId of feedIds) {
					const count = parsed[feedId];
					if (typeof count === 'number' && count > 0) {
						result.set(feedId, count);
					}
				}
				return result;
			}
		}
	} catch {
		// Fall through to SQLite on Redis/JSON failure.
	}

	const counts = await articleRepo.unreadCountByFeed(userId, feedIds);
	if (isFullUserScope) {
		const payload: Record<string, number> = {};
		for (const [feedId, count] of counts) {
			payload[feedId] = count;
		}
		void redis
			.setex(key, UNREAD_COUNT_CACHE_TTL_SECONDS, JSON.stringify(payload))
			.catch(() => undefined);
	}
	return counts;
}
