import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type Redis from 'ioredis';
import type { Database } from '../db/client.js';
import { CacheKeys, CacheTTL } from '../db/redis.js';
import { getFastSqliteClient } from '../db/sqlite-fast.js';
import type { FeedIngestionRepository } from '../repositories/feed-ingestion.repository.js';
import type {
	DurableIngestionOperationalSnapshot,
	FeedPipelineMode,
} from '../services/durable-ingestion-ops.types.js';

interface HealthRouteOptions {
	requireWorkerHeartbeat?: boolean;
	ingestionRepository?: FeedIngestionRepository;
	pipelineMode?: FeedPipelineMode;
}

export function createHealthRoutes(db?: Database, redis?: Redis, options: HealthRouteOptions = {}) {
	const health = new Hono();

	health.get('/health', (c) => {
		return c.json({ status: 'ok', timestamp: new Date().toISOString() });
	});

	health.get('/ready', async (c) => {
		const timestamp = new Date().toISOString();
		const feedPipelineMode = options.pipelineMode ?? 'legacy';
		if (!db || !redis) {
			return c.json({
				status: 'ok',
				timestamp,
				feedPipelineMode,
				checks: { database: 'skipped', redis: 'skipped' },
			});
		}

		type HealthResult = {
			database: 'ok' | 'timeout' | 'error';
			redis: 'ok' | 'timeout' | 'error';
			worker: { status: string; timestamp?: string | null; ageMs?: number };
			ingestion:
				| ({ status: 'informational' } & DurableIngestionOperationalSnapshot)
				| { status: 'unavailable' };
		};

		let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
		const timeoutPromise = new Promise<'timeout'>((resolve) => {
			timeoutHandle = setTimeout(() => resolve('timeout'), 5000);
		});

		const sqlite = getFastSqliteClient(db);
		const dbCheck = sqlite
			? Promise.resolve().then(() => {
					try {
						sqlite.query('SELECT 1').get();
						return 'ok' as const;
					} catch {
						return 'error' as const;
					}
				})
			: Promise.race([
					Promise.resolve(db.all(sql`select 1`))
						.then(() => 'ok' as const)
						.catch(() => 'error' as const),
					timeoutPromise,
				]);

		let redisCheck: Promise<'ok' | 'timeout' | 'error'>;
		let heartbeatPromise: Promise<ReturnType<typeof parseWorkerHeartbeat>>;
		if (typeof redis.pipeline === 'function') {
			const pipePromise = Promise.race([
				redis
					.pipeline()
					.ping()
					.get(CacheKeys.workerHeartbeat('feed-worker'))
					.exec()
					.then((res) => ({ kind: 'ok' as const, res }))
					.catch(() => ({ kind: 'error' as const })),
				timeoutPromise.then(() => ({ kind: 'timeout' as const })),
			]);
			redisCheck = pipePromise.then((outcome) => {
				if (outcome.kind === 'timeout') return 'timeout' as const;
				if (outcome.kind === 'error' || !outcome.res) return 'error' as const;
				return outcome.res[0]?.[0] ? ('error' as const) : ('ok' as const);
			});
			heartbeatPromise = pipePromise.then((outcome) => {
				if (outcome.kind !== 'ok' || !outcome.res) return { status: 'stale' as const };
				const [getErr, rawHeartbeat] = outcome.res[1] ?? [new Error('missing'), null];
				if (getErr) return { status: 'stale' as const };
				return parseWorkerHeartbeat(typeof rawHeartbeat === 'string' ? rawHeartbeat : null);
			});
		} else {
			redisCheck = Promise.race([
				redis
					.ping()
					.then(() => 'ok' as const)
					.catch(() => 'error' as const),
				timeoutPromise,
			]);
			heartbeatPromise = readWorkerHeartbeat(redis).catch(() => ({
				status: 'stale' as const,
			}));
		}
		const ingestionPromise = options.ingestionRepository
			? options.ingestionRepository
					.getOperationalSnapshot()
					.then((snapshot) => ({ status: 'informational' as const, ...snapshot }))
					.catch(() => ({ status: 'unavailable' as const }))
			: Promise.resolve({ status: 'unavailable' as const });

		let dbResult: 'ok' | 'timeout' | 'error';
		let redisResult: 'ok' | 'timeout' | 'error';
		let workerHeartbeat: ReturnType<typeof parseWorkerHeartbeat>;
		let ingestion: HealthResult['ingestion'];
		try {
			[dbResult, redisResult, workerHeartbeat, ingestion] = await Promise.all([
				dbCheck,
				redisCheck,
				heartbeatPromise,
				ingestionPromise,
			]);
		} finally {
			if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
		}
		const results = { database: dbResult, redis: redisResult };

		const dbOk = results.database === 'ok';
		const redisOk = results.redis === 'ok';
		const workerReady = workerHeartbeat.status === 'ok';

		let status: 'ok' | 'degraded' | 'error' = 'ok';
		if (options.requireWorkerHeartbeat && !workerReady) {
			status = 'error';
		} else if (!dbOk || !redisOk) {
			status = 'error';
		}

		const checks: HealthResult = {
			database: results.database,
			redis: results.redis,
			worker: workerHeartbeat,
			ingestion,
		};

		return c.json(
			{
				status,
				timestamp,
				feedPipelineMode,
				checks,
				...(status !== 'ok' && { worker: workerHeartbeat }),
			},
			status === 'ok' ? 200 : 503,
		);
	});

	return health;
}

async function readWorkerHeartbeat(redis: Redis) {
	const rawHeartbeat = await redis.get(CacheKeys.workerHeartbeat('feed-worker'));
	return parseWorkerHeartbeat(rawHeartbeat);
}

function parseWorkerHeartbeat(rawHeartbeat: string | null) {
	if (!rawHeartbeat) {
		return { status: 'missing' as const };
	}

	try {
		const parsed = JSON.parse(rawHeartbeat) as { timestamp?: unknown };
		const timestamp = typeof parsed.timestamp === 'string' ? parsed.timestamp : null;
		const ageMs = timestamp ? Date.now() - new Date(timestamp).getTime() : Number.POSITIVE_INFINITY;
		const maxAgeMs = CacheTTL.workerHeartbeat * 1000;
		if (!timestamp || !Number.isFinite(ageMs) || ageMs > maxAgeMs) {
			return { status: 'stale' as const, timestamp, ageMs };
		}
		return { status: 'ok' as const, timestamp, ageMs };
	} catch {
		return { status: 'stale' as const };
	}
}
