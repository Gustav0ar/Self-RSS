import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { feedDiscoveryCandidates, feedSources, type feeds } from '../db/schema.js';
import {
	fromRequiredUnixSeconds,
	fromUnixSeconds,
	getFastSqliteClient,
} from '../db/sqlite-fast.js';

const SOURCES_BY_IDS_SQL = `
	SELECT id AS id, normalized_url AS normalizedUrl, state AS state,
		last_error_code AS lastErrorCode, last_error_details AS lastErrorDetails,
		last_fetch_at AS lastFetchAt, last_success_at AS lastSuccessAt,
		next_fetch_at AS nextFetchAt, backoff_until AS backoffUntil
	FROM feed_sources
	WHERE id IN (SELECT value FROM json_each(?))
`;

const PENDING_CANDIDATES_SQL = `
	SELECT id AS id, request_id AS requestId,
		normalized_candidate_url AS normalizedCandidateUrl,
		title AS title, type AS type, expires_at AS expiresAt,
		selection_metadata AS selectionMetadata
	FROM feed_discovery_candidates
	WHERE user_id = ? AND status = 'pending' AND expires_at > unixepoch()
`;

interface RawLifecycleSourceRow {
	id: string;
	normalizedUrl: string;
	state: string;
	lastErrorCode: string | null;
	lastErrorDetails: string | null;
	lastFetchAt: number | null;
	lastSuccessAt: number | null;
	nextFetchAt: number;
	backoffUntil: number | null;
}

interface RawLifecycleCandidateRow {
	id: string;
	requestId: string;
	normalizedCandidateUrl: string;
	title: string | null;
	type: string;
	expiresAt: number;
	selectionMetadata: string | null;
}

function latestOfThree(
	a: Date | null | undefined,
	b: Date | null | undefined,
	c: Date | null | undefined,
): Date | null {
	let latest: Date | null = a ?? null;
	if (b && (!latest || b > latest)) latest = b;
	if (c && (!latest || c > latest)) latest = c;
	return latest;
}

export async function buildDurableFeedLifecycle(db: Database, feed: typeof feeds.$inferSelect) {
	const data = await loadLifecycleData(db, feed.userId, [feed]);
	return serializeLifecycle(feed, data, new Date());
}

export async function buildDurableFeedLifecycles(
	db: Database,
	userId: string,
	feedRows: (typeof feeds.$inferSelect)[],
) {
	if (feedRows.length === 0) return [];
	const data = await loadLifecycleData(db, userId, feedRows);
	const now = new Date();
	return feedRows.map((feed) => ({ feed, lifecycle: serializeLifecycle(feed, data, now) }));
}

async function loadLifecycleData(
	db: Database,
	userId: string,
	feedRows: (typeof feeds.$inferSelect)[],
) {
	const sourceIdSet = new Set<string>();
	for (const feed of feedRows) {
		if (feed.sourceId !== null) sourceIdSet.add(feed.sourceId);
		if (feed.pendingSourceId !== null) sourceIdSet.add(feed.pendingSourceId);
	}
	const sourceIds = [...sourceIdSet];
	const sqlite = getFastSqliteClient(db);
	if (sqlite) {
		const rawSources =
			sourceIds.length > 0
				? (sqlite
						.query(SOURCES_BY_IDS_SQL)
						.all(JSON.stringify(sourceIds)) as RawLifecycleSourceRow[])
				: [];
		const sourcesById = new Map<
			string,
			{
				id: string;
				normalizedUrl: string;
				state: string;
				lastErrorCode: string | null;
				lastErrorDetails: string | null;
				lastFetchAt: Date | null;
				lastSuccessAt: Date | null;
				nextFetchAt: Date;
				backoffUntil: Date | null;
			}
		>();
		for (let i = 0; i < rawSources.length; i += 1) {
			const s = rawSources[i]!;
			sourcesById.set(s.id, {
				id: s.id,
				normalizedUrl: s.normalizedUrl,
				state: s.state,
				lastErrorCode: s.lastErrorCode,
				lastErrorDetails: s.lastErrorDetails,
				lastFetchAt: fromUnixSeconds(s.lastFetchAt),
				lastSuccessAt: fromUnixSeconds(s.lastSuccessAt),
				nextFetchAt: fromRequiredUnixSeconds(s.nextFetchAt),
				backoffUntil: fromUnixSeconds(s.backoffUntil),
			});
		}

		const rawCandidates = sqlite
			.query(PENDING_CANDIDATES_SQL)
			.all(userId) as RawLifecycleCandidateRow[];
		const candidatesByFeedId = new Map<
			string,
			Array<{
				id: string;
				requestId: string;
				normalizedCandidateUrl: string;
				title: string | null;
				type: string;
				expiresAt: Date;
				selectionMetadata: Record<string, unknown> | null;
			}>
		>();
		for (let i = 0; i < rawCandidates.length; i += 1) {
			const c = rawCandidates[i]!;
			let meta: Record<string, unknown> | null = null;
			if (c.selectionMetadata) {
				try {
					meta = JSON.parse(c.selectionMetadata) as Record<string, unknown>;
				} catch {
					meta = null;
				}
			}
			const feedId = meta?.feedId;
			if (typeof feedId !== 'string') continue;
			const mapped = {
				id: c.id,
				requestId: c.requestId,
				normalizedCandidateUrl: c.normalizedCandidateUrl,
				title: c.title,
				type: c.type,
				expiresAt: fromRequiredUnixSeconds(c.expiresAt),
				selectionMetadata: meta,
			};
			const existing = candidatesByFeedId.get(feedId);
			if (existing) existing.push(mapped);
			else candidatesByFeedId.set(feedId, [mapped]);
		}
		return { sourcesById, candidatesByFeedId };
	}

	const [sources, candidates] = await Promise.all([
		sourceIds.length > 0
			? db
					.select({
						id: feedSources.id,
						normalizedUrl: feedSources.normalizedUrl,
						state: feedSources.state,
						lastErrorCode: feedSources.lastErrorCode,
						lastErrorDetails: feedSources.lastErrorDetails,
						lastFetchAt: feedSources.lastFetchAt,
						lastSuccessAt: feedSources.lastSuccessAt,
						nextFetchAt: feedSources.nextFetchAt,
						backoffUntil: feedSources.backoffUntil,
					})
					.from(feedSources)
					.where(inArray(feedSources.id, sourceIds))
			: [],
		db
			.select({
				id: feedDiscoveryCandidates.id,
				requestId: feedDiscoveryCandidates.requestId,
				normalizedCandidateUrl: feedDiscoveryCandidates.normalizedCandidateUrl,
				title: feedDiscoveryCandidates.title,
				type: feedDiscoveryCandidates.type,
				expiresAt: feedDiscoveryCandidates.expiresAt,
				selectionMetadata: feedDiscoveryCandidates.selectionMetadata,
			})
			.from(feedDiscoveryCandidates)
			.where(
				and(
					eq(feedDiscoveryCandidates.userId, userId),
					eq(feedDiscoveryCandidates.status, 'pending'),
					sql`${feedDiscoveryCandidates.expiresAt} > unixepoch()`,
				),
			),
	]);
	const candidatesByFeedId = new Map<string, typeof candidates>();
	for (const candidate of candidates) {
		const feedId = candidate.selectionMetadata?.feedId;
		if (typeof feedId !== 'string') continue;
		const existing = candidatesByFeedId.get(feedId);
		if (existing) existing.push(candidate);
		else candidatesByFeedId.set(feedId, [candidate]);
	}
	return {
		sourcesById: new Map(sources.map((source) => [source.id, source])),
		candidatesByFeedId,
	};
}

function serializeLifecycle(
	feed: typeof feeds.$inferSelect,
	data: Awaited<ReturnType<typeof loadLifecycleData>>,
	now: Date,
) {
	const source = feed.sourceId ? data.sourcesById.get(feed.sourceId) : undefined;
	const pendingSource = feed.pendingSourceId
		? data.sourcesById.get(feed.pendingSourceId)
		: undefined;
	const effective = pendingSource ?? source;
	const lifecycleStatus = feed.pendingSourceId
		? feed.syncStatus
		: source?.state === 'paused'
			? 'paused'
			: source?.backoffUntil && source.backoffUntil > now
				? 'backoff'
				: source?.lastErrorCode
					? 'error'
					: source
						? 'active'
						: feed.syncStatus;
	return {
		lifecycleStatus,
		sourceId: feed.sourceId,
		pendingSourceId: feed.pendingSourceId,
		pendingFeedUrl: pendingSource?.normalizedUrl ?? null,
		sourceState: effective?.state ?? null,
		sourceErrorCode: effective?.lastErrorCode ?? feed.lastSyncErrorCode,
		sourceErrorDetails: effective?.lastErrorDetails ?? feed.lastSyncError,
		lastFetchAt: effective?.lastFetchAt?.toISOString() ?? null,
		lastSuccessAt: effective?.lastSuccessAt?.toISOString() ?? null,
		nextEligibleFetchAt:
			latestOfThree(
				effective?.nextFetchAt,
				effective?.backoffUntil,
				feed.refreshBlockedUntil,
			)?.toISOString() ?? null,
		replacementRequestedAt: feed.replacementRequestedAt?.toISOString() ?? null,
		discovery: {
			required: feed.syncStatus === 'discovery_required',
			candidates: (data.candidatesByFeedId.get(feed.id) ?? []).map((candidate) => ({
				id: candidate.id,
				requestId: candidate.requestId,
				url: candidate.normalizedCandidateUrl,
				title: candidate.title,
				type: candidate.type,
				expiresAt: candidate.expiresAt.toISOString(),
			})),
		},
	};
}
