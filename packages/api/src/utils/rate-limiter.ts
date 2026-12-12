import { createHash } from 'node:crypto';
import type Redis from 'ioredis';
import { getEnv } from '../config/index.js';
import { CacheKeys } from '../db/redis.js';
import { createLogger } from './logger.js';

const logger = createLogger();
const STANDARD_READ_RATE_LIMIT_MAX = 100;
const ARTICLE_READ_RATE_LIMIT_MAX = 300;
const ARTICLE_MUTATE_RATE_LIMIT_MAX = 180;
const TEST_READ_RATE_LIMIT_MAX = 1_000;
const DAILY_COUNTER_TTL_MS = 48 * 60 * 60 * 1_000;

const INCREMENT_WITH_TTL_SCRIPT = `
local cost = tonumber(ARGV[2]) or 1
local current = redis.call("INCRBY", KEYS[1], cost)
if current == cost then
	redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
return current
`;
const INCREMENT_WITH_TTL_SHA = createHash('sha1').update(INCREMENT_WITH_TTL_SCRIPT).digest('hex');

// Checks session revocation tombstone first (without incrementing the rate limit if revoked),
// collapsing auth revocation + rate limiting into a single Redis round-trip.
const CHECK_REVOKED_AND_INCREMENT_SCRIPT = `
if redis.call("EXISTS", KEYS[2]) == 1 then
	return -1
end
local cost = tonumber(ARGV[2]) or 1
local current = redis.call("INCRBY", KEYS[1], cost)
if current == cost then
	redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
return current
`;
const CHECK_REVOKED_AND_INCREMENT_SHA = createHash('sha1')
	.update(CHECK_REVOKED_AND_INCREMENT_SCRIPT)
	.digest('hex');

function getReadRateLimit(productionMaxRequests = STANDARD_READ_RATE_LIMIT_MAX) {
	return {
		windowMs: 60_000,
		maxRequests: process.env.NODE_ENV === 'test' ? TEST_READ_RATE_LIMIT_MAX : productionMaxRequests,
	};
}

export interface RateLimitConfig {
	windowMs: number;
	maxRequests: number;
	cost?: number;
	failureMode?: 'open' | 'closed';
}

export class RateLimiter {
	constructor(private redis: Redis) {}

	private async incrementWithTtl(redisKey: string, ttlMs: number, cost?: number): Promise<number> {
		const args = cost === undefined ? [String(ttlMs)] : [String(ttlMs), String(cost)];
		let result: unknown;
		if (typeof this.redis.evalsha === 'function') {
			try {
				result = await this.redis.evalsha(INCREMENT_WITH_TTL_SHA, 1, redisKey, ...args);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				if (message.includes('NOSCRIPT')) {
					result = await this.redis.eval(INCREMENT_WITH_TTL_SCRIPT, 1, redisKey, ...args);
				} else {
					throw err;
				}
			}
		} else {
			result = await this.redis.eval(INCREMENT_WITH_TTL_SCRIPT, 1, redisKey, ...args);
		}
		if (typeof result !== 'number' && typeof result !== 'string') {
			throw new Error('Invalid Redis rate limit counter response');
		}
		const current = Number(result);
		if (!Number.isSafeInteger(current) || current < 1) {
			throw new Error('Invalid Redis rate limit counter response');
		}
		return current;
	}

	/**
	 * Combines a session revocation tombstone check and rate-limit increment in one
	 * Redis Lua round-trip. Returns `revoked: true` without incrementing if revoked,
	 * or `redisError: true` so the caller can fall back to SQLite session verification.
	 */
	async checkWithSessionRevocation(
		key: string,
		config: RateLimitConfig,
		revokedSessionKey: string,
	): Promise<{ allowed: boolean; remaining: number; revoked: boolean; redisError: boolean }> {
		const redisKey = CacheKeys.rateLimit(key);
		try {
			let result: unknown;
			if (typeof this.redis.evalsha === 'function') {
				try {
					result = await this.redis.evalsha(
						CHECK_REVOKED_AND_INCREMENT_SHA,
						2,
						redisKey,
						revokedSessionKey,
						String(config.windowMs),
						String(config.cost ?? 1),
					);
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					if (message.includes('NOSCRIPT')) {
						result = await this.redis.eval(
							CHECK_REVOKED_AND_INCREMENT_SCRIPT,
							2,
							redisKey,
							revokedSessionKey,
							String(config.windowMs),
							String(config.cost ?? 1),
						);
					} else {
						throw err;
					}
				}
			} else {
				result = await this.redis.eval(
					CHECK_REVOKED_AND_INCREMENT_SCRIPT,
					2,
					redisKey,
					revokedSessionKey,
					String(config.windowMs),
					String(config.cost ?? 1),
				);
			}
			const current = Number(result);
			if (current === -1) {
				return { allowed: false, remaining: 0, revoked: true, redisError: false };
			}
			if (!Number.isSafeInteger(current) || current < 1) {
				throw new Error('Invalid Redis rate limit counter response');
			}
			const remaining = Math.max(0, config.maxRequests - current);
			return {
				allowed: current <= config.maxRequests,
				remaining,
				revoked: false,
				redisError: false,
			};
		} catch (error) {
			const failureMode = config.failureMode ?? 'open';
			logger.warn('Rate limiter Redis unavailable during combined session/rate-limit check', {
				key,
				failureMode,
				error: error instanceof Error ? error.message : String(error),
			});
			return {
				allowed: failureMode !== 'closed',
				remaining: failureMode === 'closed' ? 0 : Infinity,
				revoked: false,
				redisError: true,
			};
		}
	}

	async check(
		key: string,
		config: RateLimitConfig,
	): Promise<{ allowed: boolean; remaining: number }> {
		const redisKey = CacheKeys.rateLimit(key);
		try {
			const current = await this.incrementWithTtl(redisKey, config.windowMs, config.cost);
			const remaining = Math.max(0, config.maxRequests - current);
			return { allowed: current <= config.maxRequests, remaining };
		} catch (error) {
			const failureMode = config.failureMode ?? 'open';
			logger.warn('Rate limiter Redis unavailable during check', {
				key,
				failureMode,
				error: error instanceof Error ? error.message : String(error),
			});
			return failureMode === 'closed'
				? { allowed: false, remaining: 0 }
				: { allowed: true, remaining: Infinity };
		}
	}

	/**
	 * Increment a daily counter and return the new value. The key is suffixed
	 * with the current UTC date so the counter rolls over at midnight without
	 * any cron. The key is created with a 48h TTL to bound its lifetime.
	 *
	 * Unlike `check`, this does not enforce a cap — the caller is expected
	 * to compare the returned count against its own quota and decide
	 * whether to reject. This lets the caller return a quota-specific error
	 * code or message instead of the generic 429 from the rate limiter.
	 *
	 * Fails closed (throws) when Redis is unavailable to prevent quota bypass.
	 */
	async incrementDailyCount(baseKey: string): Promise<number> {
		const today = new Date().toISOString().slice(0, 10);
		const redisKey = CacheKeys.rateLimit(`${baseKey}:${today}`);
		try {
			// 48h covers the longest possible day boundary in any timezone.
			return await this.incrementWithTtl(redisKey, DAILY_COUNTER_TTL_MS);
		} catch (error) {
			logger.error('Rate limiter Redis unavailable during daily count increment', {
				key: baseKey,
				error: error instanceof Error ? error.message : String(error),
			});
			throw new Error('Rate limit service unavailable');
		}
	}

	/**
	 * Release a reserved daily counter slot. Fails closed when Redis is unavailable.
	 */
	async releaseDailyCount(baseKey: string): Promise<void> {
		const today = new Date().toISOString().slice(0, 10);
		const redisKey = CacheKeys.rateLimit(`${baseKey}:${today}`);
		try {
			const current = await this.redis.decr(redisKey);
			if (current <= 0) {
				await this.redis.del(redisKey);
			}
		} catch (error) {
			logger.error('Rate limiter Redis unavailable during daily count release', {
				key: baseKey,
				error: error instanceof Error ? error.message : String(error),
			});
			throw new Error('Rate limit service unavailable');
		}
	}
}

export const RATE_LIMITS = {
	get auth() {
		const maxRequests = process.env.NODE_ENV === 'test' ? 100 : getEnv().RATE_LIMIT_AUTH_MAX;
		return { windowMs: 60_000, maxRequests, failureMode: 'closed' as const };
	},
	get feedCreate() {
		return {
			windowMs: 60_000,
			maxRequests: getEnv().RATE_LIMIT_FEED_CREATE_MAX,
			failureMode: 'closed' as const,
		};
	},
	get feedExport() {
		return { windowMs: 60_000, maxRequests: 30 };
	},
	get feedImport() {
		return { windowMs: 60_000, maxRequests: 20, failureMode: 'closed' as const };
	},
	get feedSync() {
		return { windowMs: 60_000, maxRequests: 60, failureMode: 'closed' as const };
	},
	get articleEnrich() {
		return { windowMs: 60_000, maxRequests: 120, failureMode: 'closed' as const };
	},
	get search() {
		return { windowMs: 60_000, maxRequests: getEnv().RATE_LIMIT_SEARCH_MAX };
	},
	// Read-heavy endpoints - higher limits
	get articlesRead() {
		return getReadRateLimit(ARTICLE_READ_RATE_LIMIT_MAX);
	},
	get articlesMutate() {
		return {
			windowMs: 60_000,
			maxRequests: ARTICLE_MUTATE_RATE_LIMIT_MAX,
			failureMode: 'closed' as const,
		};
	},
	get categoriesRead() {
		return getReadRateLimit();
	},
	get categoriesMutate() {
		return { windowMs: 60_000, maxRequests: 30, failureMode: 'closed' as const };
	},
	get preferencesRead() {
		return getReadRateLimit();
	},
	get preferencesMutate() {
		return { windowMs: 60_000, maxRequests: 30, failureMode: 'closed' as const };
	},
	get statsRead() {
		return getReadRateLimit();
	},
	get analyticsEvents() {
		return { windowMs: 60_000, maxRequests: 30, failureMode: 'closed' as const };
	},
	get feedsRead() {
		return getReadRateLimit();
	},
	get feedsMutate() {
		return { windowMs: 60_000, maxRequests: 30, failureMode: 'closed' as const };
	},
	get admin() {
		return { windowMs: 60_000, maxRequests: 10, failureMode: 'closed' as const };
	},
} as const;

// Re-export enforceRateLimit for convenience (originally in rate-limit.ts)
export { enforceRateLimit } from './rate-limit.js';
