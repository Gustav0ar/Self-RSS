import type { ArticleDetail, ArticleListItem } from '@self-feed/shared';
import type { QueryClient } from '@tanstack/react-query';
import type { OfflineArticleMutationKind, OfflineMutationFlushResult } from '@/lib/offline-store';
import { findCachedArticleSnapshot } from './article-cache-updates';
import { findCachedArticleListItem } from './article-saved-cache-updates';
import { articleQueryKey } from './cache-query-helpers';

export interface RollbackBaseline {
	state: boolean | undefined;
	target: boolean | undefined;
	active: number;
	snapshot: ArticleListItem | null;
}

// Overlapping toggles share the state before the first optimistic change.
// Keep it only until the last mutation settles, updating it from server results.
const baselines = new WeakMap<QueryClient, Map<string, RollbackBaseline>>();
const mutationSeqByClient = new WeakMap<
	QueryClient,
	{ seq: number; byKey: Map<string, number>; lastStateByKey: Map<string, boolean> }
>();

function getSeqState(client: QueryClient) {
	let state = mutationSeqByClient.get(client);
	if (!state) {
		state = { seq: 0, byKey: new Map(), lastStateByKey: new Map() };
		mutationSeqByClient.set(client, state);
	}
	return state;
}

function recordMutationTouch(client: QueryClient, key: string, nextState?: boolean) {
	const state = getSeqState(client);
	state.seq += 1;
	state.byKey.set(key, state.seq);
	if (nextState !== undefined) {
		state.lastStateByKey.set(key, nextState);
	}
}

export function getArticleMutationSeq(client: QueryClient): number {
	return mutationSeqByClient.get(client)?.seq ?? 0;
}

function getOverlappingMutationState(
	client: QueryClient,
	articleId: string,
	kind: OfflineArticleMutationKind,
	sinceSeq: number,
): boolean | undefined {
	const key = `${kind}:${articleId}`;
	const active = baselines.get(client)?.get(key);
	if (active) return active.target;
	const seqState = mutationSeqByClient.get(client);
	const touchedSeq = seqState?.byKey.get(key) ?? 0;
	if (touchedSeq > sinceSeq) {
		return seqState?.lastStateByKey.get(key);
	}
	return undefined;
}

/**
 * Projects a freshly fetched article detail onto any optimistic or recently
 * settled read/saved mutation that overlapped with the HTTP request so stale
 * GET responses cannot revert local state or double-apply unread deltas.
 */
export function projectArticleDetailWithLocalState(
	client: QueryClient,
	detail: ArticleDetail,
	requestStartSeq: number,
): ArticleDetail {
	const readOverride = getOverlappingMutationState(client, detail.id, 'read', requestStartSeq);
	const savedOverride = getOverlappingMutationState(client, detail.id, 'saved', requestStartSeq);
	if (readOverride === undefined && savedOverride === undefined) {
		return detail;
	}
	const key = articleQueryKey(detail.id);
	const existing = client.getQueryData<ArticleDetail>(key);
	return {
		...detail,
		isRead:
			readOverride !== undefined
				? (existing?.isRead ?? findCachedArticleSnapshot(client, detail.id)?.isRead ?? readOverride)
				: detail.isRead,
		isSaved:
			savedOverride !== undefined
				? (existing?.isSaved ??
					findCachedArticleListItem(client, detail.id)?.isSaved ??
					savedOverride)
				: detail.isSaved,
	};
}

/**
 * Stores a background-warmed article detail without clobbering optimistic or
 * settled read/saved transitions that overlapped with the batch request.
 */
export function storeWarmedArticleDetail(
	client: QueryClient,
	detail: ArticleDetail,
	requestStartSeq: number,
) {
	const merged = projectArticleDetailWithLocalState(client, detail, requestStartSeq);
	client.setQueryData(articleQueryKey(detail.id), merged);
}

export function beginArticleMutation(
	client: QueryClient,
	articleId: string,
	kind: OfflineArticleMutationKind,
	state: boolean | undefined,
	snapshot: ArticleListItem | null = null,
	target?: boolean,
) {
	const entries = baselines.get(client) ?? new Map<string, RollbackBaseline>();
	baselines.set(client, entries);
	const key = `${kind}:${articleId}`;
	recordMutationTouch(client, key, target);
	const baseline = entries.get(key) ?? { state, target, active: 0, snapshot };
	if (target !== undefined) baseline.target = target;
	baseline.active += 1;
	entries.set(key, baseline);
	return baseline;
}

export function getSavedMutationSnapshot(client: QueryClient, articleId: string) {
	return baselines.get(client)?.get(`saved:${articleId}`)?.snapshot;
}

// An unsave may remove the only cached row. Keep its rollback copy in sync
// until saving settles, including read mutations that finish in the meantime.
export function updateSavedMutationReadState(
	client: QueryClient,
	articleId: string,
	read: boolean,
) {
	const baseline = baselines.get(client)?.get(`saved:${articleId}`);
	if (baseline?.snapshot) baseline.snapshot = { ...baseline.snapshot, isRead: read };
}

export function finishArticleMutation(
	client: QueryClient,
	articleId: string,
	kind: OfflineArticleMutationKind,
	baseline: RollbackBaseline | undefined,
) {
	const entries = baselines.get(client);
	const key = `${kind}:${articleId}`;
	recordMutationTouch(client, key, baseline?.target);
	if (baseline && entries?.get(key) === baseline && --baseline.active === 0) entries.delete(key);
}

export function settledArticleState(
	results: OfflineMutationFlushResult[],
	articleId: string,
	kind: OfflineArticleMutationKind,
	baseline: RollbackBaseline | undefined,
) {
	const relevant = results.filter(
		(result) => result.mutation.articleId === articleId && result.mutation.kind === kind,
	);
	for (const result of relevant) {
		if (baseline && result.authoritativeState !== undefined)
			baseline.state = result.authoritativeState;
	}
	const terminal = relevant.at(-1);
	return terminal?.status === 'discarded' ? baseline?.state : terminal?.authoritativeState;
}
