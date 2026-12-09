import { articleUpdatedEventSchema } from '@self-feed/shared';
import type { AppDeps } from '../config/deps.js';
import { CacheKeys } from '../db/redis.js';
import { DurableFeedScheduler } from '../services/durable-feed-scheduler.js';
import { DurableFeedWorker } from '../services/durable-feed-worker.js';
import type { DurableLoopName } from '../services/durable-ingestion-ops.types.js';
import { DurableIngestionTelemetry } from '../services/durable-ingestion-telemetry.js';
import { runNonOverlappingLoop } from '../services/durable-worker-loop.js';
import { FeedSnapshotDeliveryService } from '../services/feed-snapshot-delivery.service.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('durable-feed-runtime');

export function selectFeedPipelineWorkers(mode: 'legacy' | 'v2') {
	return mode === 'v2'
		? { legacyPublisherWorkers: false, durablePublisherWorkers: true }
		: { legacyPublisherWorkers: true, durablePublisherWorkers: false };
}

export function createDurableDeliveryWorker(deps: AppDeps) {
	return new FeedSnapshotDeliveryService(deps.repos.feedIngestion, deps.repos.article, {
		afterCommit: async ({ feedId, userId, insertedArticleIds, updatedArticles }) => {
			const hasChanges = insertedArticleIds.length > 0 || updatedArticles.length > 0;
			const invalidations: Promise<unknown>[] = [];
			if (hasChanges) {
				invalidations.push(
					deps.services.articleCache.invalidateCache(userId, {
						updatedArticleIds: updatedArticles.map((article) => article.id),
					}),
				);
			}
			if (insertedArticleIds.length > 0) {
				invalidations.push(deps.redis.del(CacheKeys.unreadCount(userId)).catch(() => undefined));
			}
			if (invalidations.length > 0) {
				await Promise.all(invalidations);
			}
			const updatedAt = new Date().toISOString();
			const publishes: Promise<unknown>[] = [
				deps.services.realtime.publishEvent(userId, {
					type: 'feed.health.updated',
					eventId: crypto.randomUUID(),
					feedId,
					severity: 'healthy',
					syncStatus: 'idle',
					lastSyncedAt: updatedAt,
					lastSyncError: null,
					lastSyncErrorAt: null,
					updatedAt,
				}),
			];
			for (const { id: articleId, contentVersion, contentStatus } of updatedArticles) {
				publishes.push(
					deps.services.realtime.publishEvent(
						userId,
						articleUpdatedEventSchema.parse({
							type: 'article.updated',
							eventId: crypto.randomUUID(),
							feedId,
							updatedAt,
							articleId,
							contentVersion,
							contentStatus,
						}),
					),
				);
			}
			if (insertedArticleIds.length > 0) {
				publishes.push(
					deps.services.realtime.publishEvent(userId, {
						type: 'articles.new',
						eventId: crypto.randomUUID(),
						feedId,
						articleIds: insertedArticleIds,
						count: insertedArticleIds.length,
						updatedAt,
					}),
				);
			}
			await Promise.all(publishes);
		},
	});
}

export function startDurableIngestionRuntime(
	deps: AppDeps,
	options: {
		timeoutMs: number;
		maxContentLength: number;
		concurrency: number;
		allowPrivateHosts: boolean;
		relayUrl?: string;
		relayToken?: string;
		allowedRelayHosts?: readonly string[];
		contact?: string;
		historyRetentionDays: number;
		cleanupBatchSize: number;
	},
) {
	const controller = new AbortController();
	const telemetry = new DurableIngestionTelemetry(deps.services.metrics, deps.redis);
	const scheduler = new DurableFeedScheduler(deps.repos.feedIngestion, { batchSize: 100 });
	const fetchWorker = new DurableFeedWorker(deps.repos.feedIngestion, {
		networkConcurrency: Math.min(4, options.concurrency),
		requestTimeoutMs: options.timeoutMs,
		maxBodyBytes: options.maxContentLength,
		allowPrivateHosts: options.allowPrivateHosts,
		relay: {
			relayUrl: options.relayUrl,
			relayToken: options.relayToken,
			allowedHosts: options.allowedRelayHosts,
		},
		contact: options.contact,
		handleDiscovery: (input) => deps.services.durableFeed.persistDiscoveryCandidates(input),
		telemetry,
	});
	const deliveryWorkerId = `durable-delivery-${crypto.randomUUID()}`;
	const deliveryWorker = createDurableDeliveryWorker(deps);
	const guarded = (name: DurableLoopName, tick: () => Promise<unknown>) => async () => {
		try {
			await tick();
		} catch (error) {
			if (controller.signal.aborted) return;
			telemetry.recordLoopError(name);
			logger.error('Durable ingestion cycle failed', {
				cycle: name,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
	const loops = [
		runNonOverlappingLoop({
			tick: guarded('schedule', () => scheduler.tick()),
			intervalMs: 30_000,
			signal: controller.signal,
		}),
		runNonOverlappingLoop({
			tick: guarded('fetch', () => fetchWorker.drainOnce(controller.signal)),
			intervalMs: 250,
			signal: controller.signal,
		}),
		runNonOverlappingLoop({
			tick: guarded('delivery', () => deliveryWorker.drainOnce(deliveryWorkerId, { limit: 20 })),
			intervalMs: 250,
			signal: controller.signal,
		}),
		runNonOverlappingLoop({
			tick: guarded('cleanup', async () => {
				const result = await deps.repos.feedIngestion.cleanupOperationalHistory({
					retentionDays: options.historyRetentionDays,
					batchSize: options.cleanupBatchSize,
				});
				telemetry.recordCleanup(result);
			}),
			intervalMs: 60 * 60 * 1_000,
			signal: controller.signal,
		}),
	];
	logger.info('Durable feed ingestion runtime started');
	return {
		async stop() {
			controller.abort(new DOMException('Worker is shutting down', 'AbortError'));
			await Promise.allSettled(loops);
			logger.info('Durable feed ingestion runtime stopped');
		},
	};
}
