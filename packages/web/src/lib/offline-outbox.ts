import type {
	ApiResponse,
	ArticleMutationAck,
	ArticleStateMutationResponse,
} from '@self-feed/shared';
import { ApiClientError, apiFetch } from './api';

export const MAX_OUTBOX_ENTRIES = 1_000;

export type OfflineArticleMutationKind = 'read' | 'saved';

export interface OfflineArticleMutation {
	mutationId: string;
	articleId: string;
	kind: OfflineArticleMutationKind;
	desiredState: boolean;
	baseRevision?: number;
	source?: 'manual' | 'auto_navigate' | 'auto_open';
	createdAt: number;
}

export interface ArticleRevisionState {
	read?: number;
	saved?: number;
}

export interface OfflineMutationFlushResult {
	mutation: OfflineArticleMutation;
	status: 'applied' | 'reconciled' | 'queued' | 'discarded';
	authoritativeState?: boolean;
	revision?: number;
}

export function buildQueuedOutbox(
	entries: OfflineArticleMutation[] | null,
	revisions: Record<string, ArticleRevisionState> | null,
	kind: OfflineArticleMutationKind,
	articleId: string,
	desiredState: boolean,
	source?: OfflineArticleMutation['source'],
): { mutation: OfflineArticleMutation; next: OfflineArticleMutation[] } {
	const current = entries ?? [];
	const previous = current.find((entry) => entry.articleId === articleId && entry.kind === kind);
	const mutation: OfflineArticleMutation = {
		mutationId: crypto.randomUUID(),
		articleId,
		kind,
		desiredState,
		baseRevision: previous?.baseRevision ?? revisions?.[articleId]?.[kind],
		...(source ? { source } : {}),
		createdAt: Date.now(),
	};
	const next = current
		.filter((entry) => !(entry.articleId === articleId && entry.kind === kind))
		.concat(mutation)
		.sort((left, right) => left.createdAt - right.createdAt);
	if (next.length > MAX_OUTBOX_ENTRIES) {
		throw new Error('Offline mutation storage is full. Reconnect before making more changes.');
	}
	return { mutation, next };
}

// Bound the extra history while retaining every article with a pending edit.
export const REVISION_HISTORY_LIMIT = 1024;

export function acknowledgeOutbox(
	revisions: Record<string, ArticleRevisionState> | null,
	pending: OfflineArticleMutation[] | null,
	results: OfflineMutationFlushResult[],
) {
	const history = new Map(Object.entries(revisions ?? {}));
	const byId = new Map(results.map((result) => [result.mutation.mutationId, result]));
	const remaining: OfflineArticleMutation[] = [];
	for (const entry of pending ?? []) {
		const receipt = byId.get(entry.mutationId);
		if (!receipt) remaining.push(entry);
		else if (receipt.status === 'reconciled') {
			remaining.push({ ...entry, mutationId: crypto.randomUUID(), baseRevision: receipt.revision });
		}
	}
	for (const { mutation, revision } of results) {
		if (revision === undefined) continue;
		const { articleId, kind } = mutation;
		const previous = history.get(articleId);
		history.delete(articleId);
		history.set(articleId, { ...previous, [kind]: Math.max(previous?.[kind] ?? 0, revision) });
	}
	if (history.size > REVISION_HISTORY_LIMIT) {
		const protectedIds = new Set(remaining.map((entry) => entry.articleId));
		for (const id of history.keys()) {
			if (history.size <= REVISION_HISTORY_LIMIT) break;
			if (!protectedIds.has(id)) history.delete(id);
		}
	}
	return { writeA: Object.fromEntries(history), writeB: remaining };
}

function receipt(
	mutation: OfflineArticleMutation,
	result: ArticleStateMutationResponse | null,
): OfflineMutationFlushResult {
	if (result === null) return { mutation, status: 'discarded' };
	const authoritativeState = result[mutation.kind];
	if (
		typeof authoritativeState !== 'boolean' ||
		typeof result.conflict !== 'boolean' ||
		!Number.isSafeInteger(result.revision) ||
		result.revision < 0
	) {
		throw new Error('Invalid article acknowledgement');
	}
	return {
		mutation,
		status: result.conflict ? 'reconciled' : 'applied',
		authoritativeState,
		revision: result.revision,
	};
}

type SingleMutationResponse =
	| ArticleStateMutationResponse
	| (Omit<ArticleStateMutationResponse, 'conflict'> & { success: true })
	| { success: true };

export async function sendOutboxBatch(
	batch: OfflineArticleMutation[],
	signal: AbortSignal,
): Promise<OfflineMutationFlushResult[]> {
	if (batch.length > 1) {
		try {
			const mutations = batch.map(({ createdAt: _, ...entry }) => entry);
			const { data } = await apiFetch<ApiResponse<ArticleMutationAck[]>>('/articles/states', {
				method: 'PATCH',
				body: JSON.stringify({ mutations }),
				signal,
			});
			// Never remove a queued edit on a partial or mismatched success response.
			if (!Array.isArray(data) || data.length !== batch.length) throw new Error('Incomplete batch');
			return batch.map((item, index) => {
				const ack = data[index];
				if (ack?.mutationId !== item.mutationId) throw new Error('Unexpected mutation ID');
				return receipt(item, ack.result);
			});
		} catch (error) {
			// Older servers and invalid legacy entries can still be handled individually.
			if (!(error instanceof ApiClientError) || ![400, 404, 405, 413, 422].includes(error.status))
				throw error;
		}
	}
	const mutation = batch[0]!;
	const { path, body } = buildArticleMutationRequest(mutation);
	try {
		const { data } = await apiFetch<ApiResponse<SingleMutationResponse>>(path, {
			method: 'PATCH',
			signal,
			body: JSON.stringify(body),
		});
		if (!data) throw new Error('Missing article acknowledgement');
		// A legacy single PATCH can acknowledge just the requested state without a revision.
		if ('conflict' in data) return [receipt(mutation, data)];
		if (data.success !== true) throw new Error('Incomplete article acknowledgement');
		if (!('revision' in data)) return [{ mutation, status: 'applied' }];
		return [receipt(mutation, { ...data, conflict: false })];
	} catch (error) {
		if (isTransientMutationError(error)) throw error;
		return [{ mutation, status: 'discarded' }];
	}
}

function buildArticleMutationRequest(mutation: OfflineArticleMutation): {
	path: string;
	body: Record<string, unknown>;
} {
	const path = `/articles/${encodeURIComponent(mutation.articleId)}/${mutation.kind === 'read' ? 'read' : 'saved'}`;
	const body =
		mutation.kind === 'read'
			? {
					read: mutation.desiredState,
					source: mutation.source ?? 'manual',
					mutationId: mutation.mutationId,
					baseRevision: mutation.baseRevision,
				}
			: {
					saved: mutation.desiredState,
					mutationId: mutation.mutationId,
					baseRevision: mutation.baseRevision,
				};
	return { path, body };
}

function isTransientMutationError(error: unknown): boolean {
	if (!(error instanceof ApiClientError)) return true;
	return (
		error.status === 401 ||
		error.status === 408 ||
		error.status === 425 ||
		error.status === 429 ||
		error.status >= 500
	);
}
