import { ApiClientError } from './api';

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

export interface ArticleStateMutationResponse {
	conflict: boolean;
	read?: boolean;
	saved?: boolean;
	revision: number;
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

export function applyOutboxAcknowledgement(
	pendingEntries: OfflineArticleMutation[] | null,
	mutation: OfflineArticleMutation,
	conflictRevision?: number,
): OfflineArticleMutation[] {
	const pending = pendingEntries ?? [];
	return conflictRevision === undefined
		? pending.filter((entry) => entry.mutationId !== mutation.mutationId)
		: pending.map((entry) =>
				entry.articleId === mutation.articleId && entry.kind === mutation.kind
					? { ...entry, mutationId: crypto.randomUUID(), baseRevision: conflictRevision }
					: entry,
			);
}

export function buildArticleMutationRequest(mutation: OfflineArticleMutation): {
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

export function isTransientMutationError(error: unknown): boolean {
	if (!(error instanceof ApiClientError)) return true;
	return (
		error.status === 401 ||
		error.status === 408 ||
		error.status === 425 ||
		error.status === 429 ||
		error.status >= 500
	);
}
