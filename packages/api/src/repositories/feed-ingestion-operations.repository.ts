import { and, asc, inArray, isNotNull, lte, type SQLWrapper, sql } from 'drizzle-orm';
import {
	feedDiscoveryCandidates,
	feedFetchJobs,
	feedFetchSnapshots,
	feedRefreshRequests,
	feedSnapshotDeliveries,
} from '../db/schema.js';
import { getFastSqliteClient } from '../db/sqlite-fast.js';
import type {
	DurableIngestionCleanupResult,
	DurableIngestionOperationalSnapshot,
} from '../services/durable-ingestion-ops.types.js';
import { FeedIngestionDeliveryWorkRepository } from './feed-ingestion-delivery-work.repository.js';

const OPERATIONAL_SNAPSHOT_SQL = `
	WITH due_jobs AS (
		SELECT jobs.available_at
		FROM feed_fetch_jobs jobs
		JOIN feed_sources sources ON sources.id = jobs.source_id
		JOIN feed_origins origins ON origins.id = jobs.origin_id
		WHERE jobs.status = 'queued' AND jobs.available_at <= ?1
		AND jobs.attempts < jobs.max_attempts
		AND sources.state IN ('active', 'paused')
		AND (sources.backoff_until IS NULL OR sources.backoff_until <= ?1)
		AND ((jobs.kind = 'manual' AND (sources.last_fetch_at IS NULL OR sources.last_fetch_at + sources.min_interval_seconds <= ?1))
			OR (jobs.kind <> 'manual' AND sources.next_fetch_at <= ?1))
		AND (origins.next_allowed_request_at IS NULL OR origins.next_allowed_request_at <= ?1)
		AND (origins.retry_after_until IS NULL OR origins.retry_after_until <= ?1)
		AND (origins.blocked_until IS NULL OR origins.blocked_until <= ?1)
	)
	SELECT
		(SELECT count(*) FROM feed_fetch_jobs WHERE status = 'queued') AS queuedFetchJobs,
		(SELECT count(*) FROM feed_fetch_jobs WHERE status = 'running') AS runningFetchJobs,
		(SELECT count(*) FROM feed_fetch_jobs WHERE status = 'dead') AS deadFetchJobs,
		(SELECT count(*) FROM due_jobs) AS dueFetchJobs,
		coalesce((SELECT max(0, ?1 - min(available_at)) FROM due_jobs), 0) AS oldestDueFetchAge,
		coalesce((SELECT max(0, ?1 - min(created_at)) FROM feed_fetch_jobs WHERE status = 'queued'), 0) AS oldestQueuedFetchAge,
		(SELECT count(*) FROM feed_fetch_snapshots WHERE parse_state IN ('pending', 'failed') AND raw_body IS NOT NULL) AS parseBacklog,
		(SELECT count(*) FROM feed_snapshot_deliveries WHERE status = 'pending') AS pendingDeliveries,
		(SELECT count(*) FROM feed_snapshot_deliveries WHERE status = 'running') AS runningDeliveries,
		(SELECT count(*) FROM feed_snapshot_deliveries WHERE status = 'dead') AS failedDeliveries,
		coalesce((SELECT max(0, ?1 - min(available_at)) FROM feed_snapshot_deliveries WHERE status = 'pending' AND available_at <= ?1), 0) AS oldestDueDeliveryAge,
		(SELECT count(*) FROM feed_refresh_requests WHERE status IN ('pending', 'running')) AS activeRefreshRequests,
		(SELECT count(*) FROM feed_refresh_requests WHERE status = 'completed_with_errors') AS errorRefreshRequests,
		(SELECT count(*) FROM feed_sources WHERE state = 'active' AND (backoff_until IS NULL OR backoff_until <= ?1)) AS activeSources,
		(SELECT count(*) FROM feed_sources WHERE state = 'active' AND backoff_until > ?1) AS backoffSources,
		(SELECT count(*) FROM feed_sources WHERE state = 'paused') AS pausedSources,
		(SELECT count(*) FROM feed_origins WHERE blocked_until > ?1 OR retry_after_until > ?1) AS blockedOrigins,
		(SELECT count(*) FROM feed_origins WHERE circuit_state = 'open') AS openOrigins
`;

// Refresh status joins a request item to its job, snapshot delivery and sync run.
// Keep that chain until the request itself has been pruned.
export function noRetainedRefreshItem(jobId: SQLWrapper, feedId?: SQLWrapper) {
	return sql`NOT EXISTS (
		SELECT 1 FROM feed_refresh_request_items retained_item
		WHERE retained_item.job_id = ${jobId}
		${feedId ? sql`AND retained_item.feed_id = ${feedId}` : sql``}
	)`;
}

// While older work is pending, retain the latest successful delivery as proof
// of publisher order. The write fence needs only one such row per feed/source.
function latestAppliedSnapshotForPendingFeed(feedId: SQLWrapper, snapshotId: SQLWrapper) {
	return sql`EXISTS (
		SELECT 1 FROM feed_snapshot_deliveries waiting
		JOIN feed_fetch_snapshots pending_snapshot ON pending_snapshot.id = waiting.snapshot_id
		WHERE waiting.feed_id = ${feedId} AND waiting.status IN ('pending', 'running')
			AND ${snapshotId} = (
				SELECT newer.id FROM feed_fetch_snapshots newer
				JOIN feed_snapshot_deliveries applied ON applied.snapshot_id = newer.id AND applied.feed_id = waiting.feed_id
				JOIN sync_runs run ON run.id = applied.id AND run.status = 'success'
				WHERE newer.source_id = pending_snapshot.source_id
					AND (newer.fetched_at, newer.rowid) > (pending_snapshot.fetched_at, pending_snapshot.rowid)
				ORDER BY newer.fetched_at DESC, newer.rowid DESC LIMIT 1
			)
	)`;
}

export function noProtectedSnapshotDelivery(cutoff?: Date) {
	return sql`NOT EXISTS (
		SELECT 1 FROM feed_snapshot_deliveries retained_delivery
		WHERE retained_delivery.snapshot_id = ${feedFetchSnapshots.id}
			AND (
				retained_delivery.status IN ('pending', 'running')
				${cutoff ? sql`OR coalesce(retained_delivery.completed_at, retained_delivery.dead_at, retained_delivery.updated_at) > ${Math.floor(cutoff.getTime() / 1_000)}` : sql``}
				OR ${latestAppliedSnapshotForPendingFeed(sql`retained_delivery.feed_id`, sql`retained_delivery.snapshot_id`)}
			)
	)`;
}

export class FeedIngestionOperationsRepository extends FeedIngestionDeliveryWorkRepository {
	async getOperationalSnapshot(now = new Date()): Promise<DurableIngestionOperationalSnapshot> {
		const nowSeconds = Math.floor(now.getTime() / 1_000);
		const sqlite = getFastSqliteClient(this.db);
		const row = sqlite
			? (sqlite.query(OPERATIONAL_SNAPSHOT_SQL).get(nowSeconds) as Record<string, number> | null)
			: ((
					this.db.all(sql`
			WITH due_jobs AS (
				SELECT jobs.available_at
				FROM feed_fetch_jobs jobs
				JOIN feed_sources sources ON sources.id = jobs.source_id
				JOIN feed_origins origins ON origins.id = jobs.origin_id
				WHERE jobs.status = 'queued' AND jobs.available_at <= ${nowSeconds}
				AND jobs.attempts < jobs.max_attempts
				AND sources.state IN ('active', 'paused')
				AND (sources.backoff_until IS NULL OR sources.backoff_until <= ${nowSeconds})
				AND ((jobs.kind = 'manual' AND (sources.last_fetch_at IS NULL OR sources.last_fetch_at + sources.min_interval_seconds <= ${nowSeconds}))
					OR (jobs.kind <> 'manual' AND sources.next_fetch_at <= ${nowSeconds}))
				AND (origins.next_allowed_request_at IS NULL OR origins.next_allowed_request_at <= ${nowSeconds})
				AND (origins.retry_after_until IS NULL OR origins.retry_after_until <= ${nowSeconds})
				AND (origins.blocked_until IS NULL OR origins.blocked_until <= ${nowSeconds})
			)
			SELECT
				(SELECT count(*) FROM feed_fetch_jobs WHERE status = 'queued') AS queuedFetchJobs,
				(SELECT count(*) FROM feed_fetch_jobs WHERE status = 'running') AS runningFetchJobs,
				(SELECT count(*) FROM feed_fetch_jobs WHERE status = 'dead') AS deadFetchJobs,
				(SELECT count(*) FROM due_jobs) AS dueFetchJobs,
				coalesce((SELECT max(0, ${nowSeconds} - min(available_at)) FROM due_jobs), 0) AS oldestDueFetchAge,
				coalesce((SELECT max(0, ${nowSeconds} - min(created_at)) FROM feed_fetch_jobs WHERE status = 'queued'), 0) AS oldestQueuedFetchAge,
				(SELECT count(*) FROM feed_fetch_snapshots WHERE parse_state IN ('pending', 'failed') AND raw_body IS NOT NULL) AS parseBacklog,
				(SELECT count(*) FROM feed_snapshot_deliveries WHERE status = 'pending') AS pendingDeliveries,
				(SELECT count(*) FROM feed_snapshot_deliveries WHERE status = 'running') AS runningDeliveries,
				(SELECT count(*) FROM feed_snapshot_deliveries WHERE status = 'dead') AS failedDeliveries,
				coalesce((SELECT max(0, ${nowSeconds} - min(available_at)) FROM feed_snapshot_deliveries WHERE status = 'pending' AND available_at <= ${nowSeconds}), 0) AS oldestDueDeliveryAge,
				(SELECT count(*) FROM feed_refresh_requests WHERE status IN ('pending', 'running')) AS activeRefreshRequests,
				(SELECT count(*) FROM feed_refresh_requests WHERE status = 'completed_with_errors') AS errorRefreshRequests,
				(SELECT count(*) FROM feed_sources WHERE state = 'active' AND (backoff_until IS NULL OR backoff_until <= ${nowSeconds})) AS activeSources,
				(SELECT count(*) FROM feed_sources WHERE state = 'active' AND backoff_until > ${nowSeconds}) AS backoffSources,
				(SELECT count(*) FROM feed_sources WHERE state = 'paused') AS pausedSources,
				(SELECT count(*) FROM feed_origins WHERE blocked_until > ${nowSeconds} OR retry_after_until > ${nowSeconds}) AS blockedOrigins,
				(SELECT count(*) FROM feed_origins WHERE circuit_state = 'open') AS openOrigins
		`) as Array<Record<string, number>>
				)[0] ?? null);
		return {
			fetchJobs: {
				queued: row?.queuedFetchJobs ?? 0,
				running: row?.runningFetchJobs ?? 0,
				dead: row?.deadFetchJobs ?? 0,
				due: row?.dueFetchJobs ?? 0,
				oldestDueAgeSeconds: row?.oldestDueFetchAge ?? 0,
				oldestQueuedAgeSeconds: row?.oldestQueuedFetchAge ?? 0,
			},
			parseBacklog: row?.parseBacklog ?? 0,
			deliveries: {
				pending: row?.pendingDeliveries ?? 0,
				running: row?.runningDeliveries ?? 0,
				failed: row?.failedDeliveries ?? 0,
				oldestDueAgeSeconds: row?.oldestDueDeliveryAge ?? 0,
			},
			refreshRequests: {
				active: row?.activeRefreshRequests ?? 0,
				error: row?.errorRefreshRequests ?? 0,
			},
			sources: {
				active: row?.activeSources ?? 0,
				backoff: row?.backoffSources ?? 0,
				paused: row?.pausedSources ?? 0,
			},
			origins: { blocked: row?.blockedOrigins ?? 0, circuitOpen: row?.openOrigins ?? 0 },
		};
	}

	async cleanupOperationalHistory(options: {
		now?: Date;
		retentionDays: number;
		batchSize: number;
	}): Promise<DurableIngestionCleanupResult> {
		const now = options.now ?? new Date();
		const cutoff = new Date(
			now.getTime() - Math.max(1, Math.floor(options.retentionDays)) * 24 * 60 * 60 * 1_000,
		);
		const batchSize = Math.max(1, Math.min(1_000, Math.floor(options.batchSize)));
		return this.db.transaction((tx) => {
			const expiringBodyIds = tx
				.select({ id: feedFetchSnapshots.id })
				.from(feedFetchSnapshots)
				.where(
					and(
						inArray(feedFetchSnapshots.parseState, ['pending', 'failed']),
						isNotNull(feedFetchSnapshots.rawBody),
						lte(feedFetchSnapshots.bodyExpiresAt, now),
					),
				)
				.orderBy(asc(feedFetchSnapshots.bodyExpiresAt), asc(feedFetchSnapshots.id))
				.limit(batchSize)
				.all()
				.map((row) => row.id);
			if (expiringBodyIds.length > 0) {
				tx.update(feedFetchSnapshots)
					.set({
						rawBody: null,
						rawBodyBytes: 0,
						parseState: 'expired',
						parseErrorCode: 'raw_body_expired',
						parseErrorDetails: 'Raw body expired before parsing completed',
						cleanupAfter: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
					})
					.where(inArray(feedFetchSnapshots.id, expiringBodyIds))
					.run();
			}

			const discoveryIds = tx
				.select({ id: feedDiscoveryCandidates.id })
				.from(feedDiscoveryCandidates)
				.where(lte(feedDiscoveryCandidates.expiresAt, now))
				.orderBy(asc(feedDiscoveryCandidates.expiresAt), asc(feedDiscoveryCandidates.id))
				.limit(batchSize)
				.all()
				.map((row) => row.id);
			if (discoveryIds.length > 0) {
				tx.delete(feedDiscoveryCandidates)
					.where(inArray(feedDiscoveryCandidates.id, discoveryIds))
					.run();
			}

			const refreshRequestIds = tx
				.select({ id: feedRefreshRequests.id })
				.from(feedRefreshRequests)
				.where(
					and(
						inArray(feedRefreshRequests.status, ['completed', 'completed_with_errors']),
						lte(feedRefreshRequests.completedAt, cutoff),
						sql`NOT EXISTS (
							SELECT 1 FROM feed_refresh_request_items active_item
							WHERE active_item.request_id = ${feedRefreshRequests.id}
							AND active_item.status IN ('pending', 'running')
						)`,
					),
				)
				.orderBy(asc(feedRefreshRequests.completedAt), asc(feedRefreshRequests.id))
				.limit(batchSize)
				.all()
				.map((row) => row.id);
			if (refreshRequestIds.length > 0) {
				tx.delete(feedRefreshRequests)
					.where(inArray(feedRefreshRequests.id, refreshRequestIds))
					.run();
			}

			const snapshotIds = tx
				.select({ id: feedFetchSnapshots.id })
				.from(feedFetchSnapshots)
				.where(
					and(
						inArray(feedFetchSnapshots.parseState, ['parsed', 'expired']),
						lte(feedFetchSnapshots.cleanupAfter, now),
						noRetainedRefreshItem(feedFetchSnapshots.jobId),
						sql`(${feedFetchSnapshots.retainUntil} IS NULL OR ${feedFetchSnapshots.retainUntil} <= ${Math.floor(now.getTime() / 1_000)})`,
						noProtectedSnapshotDelivery(cutoff),
					),
				)
				.orderBy(asc(feedFetchSnapshots.cleanupAfter), asc(feedFetchSnapshots.id))
				.limit(batchSize)
				.all()
				.map((row) => row.id);
			if (snapshotIds.length > 0) {
				tx.delete(feedFetchSnapshots).where(inArray(feedFetchSnapshots.id, snapshotIds)).run();
			}

			const deliveryIds = tx
				.select({ id: feedSnapshotDeliveries.id })
				.from(feedSnapshotDeliveries)
				.where(
					and(
						inArray(feedSnapshotDeliveries.status, ['completed', 'dead']),
						sql`NOT ${latestAppliedSnapshotForPendingFeed(feedSnapshotDeliveries.feedId, feedSnapshotDeliveries.snapshotId)}`,
						noRetainedRefreshItem(
							sql`(SELECT job_id FROM feed_fetch_snapshots WHERE id = ${feedSnapshotDeliveries.snapshotId})`,
							feedSnapshotDeliveries.feedId,
						),
						sql`coalesce(${feedSnapshotDeliveries.completedAt}, ${feedSnapshotDeliveries.deadAt}, ${feedSnapshotDeliveries.updatedAt}) <= ${Math.floor(cutoff.getTime() / 1_000)}`,
					),
				)
				.orderBy(asc(feedSnapshotDeliveries.updatedAt), asc(feedSnapshotDeliveries.id))
				.limit(batchSize)
				.all()
				.map((row) => row.id);
			if (deliveryIds.length > 0) {
				tx.delete(feedSnapshotDeliveries)
					.where(inArray(feedSnapshotDeliveries.id, deliveryIds))
					.run();
			}

			const fetchJobIds = tx
				.select({ id: feedFetchJobs.id })
				.from(feedFetchJobs)
				.where(
					and(
						inArray(feedFetchJobs.status, ['completed', 'dead']),
						sql`coalesce(${feedFetchJobs.completedAt}, ${feedFetchJobs.deadAt}, ${feedFetchJobs.updatedAt}) <= ${Math.floor(cutoff.getTime() / 1_000)}`,
						noRetainedRefreshItem(feedFetchJobs.id),
						sql`NOT EXISTS (
							SELECT 1 FROM feed_fetch_snapshots job_snapshot
							JOIN feed_snapshot_deliveries active_delivery
							ON active_delivery.snapshot_id = job_snapshot.id
							WHERE job_snapshot.job_id = ${feedFetchJobs.id}
							AND active_delivery.status IN ('pending', 'running')
						)`,
					),
				)
				.orderBy(asc(feedFetchJobs.updatedAt), asc(feedFetchJobs.id))
				.limit(batchSize)
				.all()
				.map((row) => row.id);
			if (fetchJobIds.length > 0) {
				tx.delete(feedFetchJobs).where(inArray(feedFetchJobs.id, fetchJobIds)).run();
			}

			return {
				expiredSnapshotBodies: expiringBodyIds.length,
				refreshRequests: refreshRequestIds.length,
				fetchJobs: fetchJobIds.length,
				deliveries: deliveryIds.length,
				snapshots: snapshotIds.length,
				discoveryCandidates: discoveryIds.length,
			};
		});
	}
}
