import type { ApiResponse, User } from '@self-feed/shared';
import { dehydrate, hydrate, type QueryClient } from '@tanstack/react-query';
import { ApiClientError, apiFetch } from './api';
import {
	dismissOfflineRejections,
	notifyOfflineChange,
	offlineRejectionCount,
	onCrossTabOfflineChange,
	reportOfflineRejection,
} from './offline-changes';
import {
	deleteOfflineValue,
	memoryFallbackStore,
	OFFLINE_SCHEMA_VERSION,
	offlineCacheKey,
	offlineNamespace,
	openOfflineDatabase,
	readBootstrapRecords,
	readOfflineValue,
	updateOfflinePair,
	updateOfflineValue,
	writeSignedOutHint,
} from './offline-idb';

export { isSignedOutHintSet } from './offline-idb';

import { leasedUser, OFFLINE_ACCESS_LEASE_MS, type PersistedOfflineUser } from './offline-identity';
import {
	cachedArticleIds,
	isPersistedQueryCache,
	mergeQuerySnapshots,
	type PersistedQueryCache,
	selectableQueries,
	shouldPersistQuery,
} from './offline-query-cache';
import { type OfflineSnapshot, readOfflineRecords } from './offline-snapshot';

const MAX_OUTBOX_ENTRIES = 1_000;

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

interface ArticleRevisionState {
	read?: number;
	saved?: number;
}

interface ArticleStateMutationResponse {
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

let activeUserId: string | null = null;
let activeSession = new AbortController();
const flushPromises = new Map<string, Promise<OfflineMutationFlushResult[]>>();
const knownOutboxEntries = new Map<string, OfflineArticleMutation[]>();
let bootstrapPreload: {
	userId: string | null;
	cacheRaw: unknown;
	storeEmpty: boolean;
} | null = null;
let inflightBootstrapPromise: Promise<{ signedOut: boolean; user: User | null }> | null = null;

onCrossTabOfflineChange(() => {
	knownOutboxEntries.clear();
	bootstrapPreload = null;
	inflightBootstrapPromise = null;
});

function userKey() {
	return `${offlineNamespace()}:last-user:v${OFFLINE_SCHEMA_VERSION}`;
}

function signedOutKey() {
	return `${offlineNamespace()}:signed-out:v${OFFLINE_SCHEMA_VERSION}`;
}

function outboxKey(userId: string) {
	return `${offlineNamespace()}:outbox:${userId}:v${OFFLINE_SCHEMA_VERSION}`;
}

function revisionsKey(userId: string) {
	return `${offlineNamespace()}:article-revisions:${userId}:v${OFFLINE_SCHEMA_VERSION}`;
}

async function withStoreLock<T>(name: string, operation: () => Promise<T>): Promise<T> {
	if (typeof navigator !== 'undefined' && 'locks' in navigator) {
		return navigator.locks.request(`self-feed:${offlineNamespace()}:${name}`, operation);
	}
	return operation();
}

export function setOfflineSessionUser(userId: string | null) {
	if (userId !== activeUserId) {
		activeSession.abort();
		if (activeUserId) {
			flushPromises.delete(activeUserId);
			knownOutboxEntries.delete(activeUserId);
		}
		if (userId === null) {
			bootstrapPreload = null;
			inflightBootstrapPromise = null;
		} else if (
			bootstrapPreload &&
			bootstrapPreload.userId !== userId &&
			!bootstrapPreload.storeEmpty
		) {
			bootstrapPreload = null;
		}
		activeSession = new AbortController();
		activeUserId = userId;
		if (userId && bootstrapPreload?.storeEmpty) {
			knownOutboxEntries.set(userId, []);
		}
	}
	notifyOfflineChange();
	return activeSession.signal;
}

export async function readOfflineSnapshot(
	userId: string,
	cachedArticles?: ReadonlySet<string>,
): Promise<OfflineSnapshot> {
	const cachedOutbox = knownOutboxEntries.get(userId);
	if (cachedArticles !== undefined && cachedOutbox !== undefined) {
		return {
			pendingCount: cachedOutbox.length,
			storageAvailable: true,
			syncing: flushPromises.has(userId),
			rejectedCount: offlineRejectionCount(userId),
			articleIds: cachedArticles,
		};
	}
	const database = await openOfflineDatabase().catch(() => null);
	const records = database
		? await readOfflineRecords(
				database,
				cachedArticles ? null : offlineCacheKey(userId),
				outboxKey(userId),
				false,
			)
		: null;
	const cache = records?.cache;
	const outbox = records?.outbox ?? memoryFallbackStore.get(outboxKey(userId));
	const entries = Array.isArray(outbox) ? (outbox as OfflineArticleMutation[]) : [];
	if (records !== null) knownOutboxEntries.set(userId, entries);
	else knownOutboxEntries.delete(userId);
	return {
		pendingCount: entries.length,
		storageAvailable: records !== null,
		syncing: flushPromises.has(userId),
		rejectedCount: offlineRejectionCount(userId),
		articleIds:
			records && cachedArticles
				? cachedArticles
				: cachedArticleIds(
						isPersistedQueryCache(cache, userId, offlineNamespace(), OFFLINE_SCHEMA_VERSION)
							? selectableQueries(cache)
							: [],
					),
	};
}

export async function persistQueryClient(queryClient: QueryClient, userId: string): Promise<void> {
	if (activeUserId !== userId) return;
	const { signal } = activeSession;
	const current = dehydrate(queryClient, {
		shouldDehydrateMutation: () => false,
		shouldDehydrateQuery: (query) =>
			query.state.status === 'success' && shouldPersistQuery(query.queryKey),
	});
	const origin = offlineNamespace();
	bootstrapPreload = null;
	await withStoreLock(`cache:${userId}`, () =>
		updateOfflineValue<PersistedQueryCache>(
			offlineCacheKey(userId),
			(cached) => ({
				schemaVersion: OFFLINE_SCHEMA_VERSION,
				ownerId: userId,
				namespace: origin,
				persistedAt: Date.now(),
				bounded: true,
				state: mergeQuerySnapshots(
					isPersistedQueryCache(cached, userId, origin, OFFLINE_SCHEMA_VERSION) ? cached : null,
					current,
				),
			}),
			'relaxed',
			signal,
		),
	);
}

export async function restoreQueryClient(
	queryClient: QueryClient,
	userId: string,
): Promise<boolean> {
	if (activeUserId !== userId) return false;
	const { signal } = activeSession;
	const origin = offlineNamespace();
	let cached: unknown;
	if (bootstrapPreload) {
		const preload = bootstrapPreload;
		bootstrapPreload = null;
		if (preload.storeEmpty) return false;
		cached =
			preload.userId === userId
				? preload.cacheRaw
				: await readOfflineValue<unknown>(offlineCacheKey(userId));
	} else {
		cached = await readOfflineValue<unknown>(offlineCacheKey(userId));
	}
	if (signal.aborted || !isPersistedQueryCache(cached, userId, origin, OFFLINE_SCHEMA_VERSION))
		return false;
	const state = { mutations: [], queries: selectableQueries(cached) };
	if (state.queries.length === 0) {
		await updateOfflineValue(
			offlineCacheKey(userId),
			(current) =>
				isPersistedQueryCache(current, userId, origin, OFFLINE_SCHEMA_VERSION) &&
				selectableQueries(current).length === 0
					? null
					: current,
			'relaxed',
			signal,
		);
		return false;
	}
	hydrate(queryClient, state);
	return true;
}

/** A detail downloaded in another tab must also open without a network request. */
export async function restoreOfflineArticle(queryClient: QueryClient, articleId: string) {
	const userId = activeUserId;
	if (!userId) return;
	const { signal } = activeSession;
	const origin = offlineNamespace();
	const cached = await readOfflineValue<unknown>(offlineCacheKey(userId));
	if (signal.aborted || !isPersistedQueryCache(cached, userId, origin, OFFLINE_SCHEMA_VERSION))
		return;
	const queries = selectableQueries(cached).filter(
		(query) => query.queryKey[0] === 'article' && query.queryKey[1] === articleId,
	);
	hydrate(queryClient, { mutations: [], queries });
}

export async function saveOfflineUser(user: User): Promise<void> {
	if (bootstrapPreload?.storeEmpty) bootstrapPreload = null;
	const cachedAt = Date.now();
	await updateOfflineValue(
		userKey(),
		() =>
			({
				schemaVersion: OFFLINE_SCHEMA_VERSION,
				namespace: offlineNamespace(),
				cachedAt,
				offlineAccessUntil: cachedAt + OFFLINE_ACCESS_LEASE_MS,
				user,
			}) satisfies PersistedOfflineUser,
		'strict',
		activeSession.signal,
	);
}

/**
 * Starts the single-transaction IndexedDB bootstrap read early (e.g. before
 * React mounts) so `AuthProvider` can await the already-running read.
 */
export function warmOfflineBootstrap(): void {
	if (inflightBootstrapPromise || !('indexedDB' in globalThis)) return;
	inflightBootstrapPromise = loadBootstrapOfflineStateInternal().finally(() => {
		inflightBootstrapPromise = null;
	});
}

export function loadBootstrapOfflineState(): Promise<{
	signedOut: boolean;
	user: User | null;
}> {
	if (inflightBootstrapPromise) {
		const pending = inflightBootstrapPromise;
		inflightBootstrapPromise = null;
		return pending;
	}
	return loadBootstrapOfflineStateInternal();
}

async function loadBootstrapOfflineStateInternal(): Promise<{
	signedOut: boolean;
	user: User | null;
}> {
	const origin = offlineNamespace();
	const records = await readBootstrapRecords(
		signedOutKey(),
		userKey(),
		(raw) => leasedUser(raw, origin, OFFLINE_SCHEMA_VERSION)?.id ?? null,
		offlineCacheKey,
		outboxKey,
	);
	if (records.signedOutRaw) {
		bootstrapPreload = null;
		return { signedOut: true, user: null };
	}
	const reader = leasedUser(records.userRaw, origin, OFFLINE_SCHEMA_VERSION);
	if (records.userRaw && !reader) {
		bootstrapPreload = null;
		await updateOfflineValue(
			userKey(),
			(current) => (leasedUser(current, origin, OFFLINE_SCHEMA_VERSION) ? current : null),
			'strict',
		);
	} else if (reader && records.userIdLoaded === reader.id) {
		bootstrapPreload = { userId: reader.id, cacheRaw: records.cacheRaw, storeEmpty: false };
		const entries = Array.isArray(records.outboxRaw)
			? (records.outboxRaw as OfflineArticleMutation[])
			: [];
		knownOutboxEntries.set(reader.id, entries);
	} else if (records.storeEmpty) {
		bootstrapPreload = { userId: null, cacheRaw: null, storeEmpty: true };
	} else {
		bootstrapPreload = null;
	}
	return { signedOut: false, user: reader };
}

export async function loadOfflineUser(): Promise<User | null> {
	const { user } = await loadBootstrapOfflineState();
	return user;
}

export async function setSignedOutLocally(value: boolean): Promise<boolean> {
	if (!('indexedDB' in globalThis)) return false;
	bootstrapPreload = null;
	inflightBootstrapPromise = null;
	writeSignedOutHint(value);
	return updateOfflineValue(
		signedOutKey(),
		() => (value ? { at: Date.now() } : null),
		'strict',
	).catch(() => false);
}

export async function isSignedOutLocally(): Promise<boolean> {
	return Boolean(await readOfflineValue(signedOutKey()));
}

export async function clearOfflineQueryCache(userId = activeUserId): Promise<void> {
	if (userId) await deleteOfflineValue(offlineCacheKey(userId));
}

export async function clearOfflineState(
	userId = activeUserId,
	{ keepPendingChanges = false } = {},
): Promise<void> {
	const clearIdentity = updateOfflineValue<PersistedOfflineUser>(
		userKey(),
		(current) => (current?.user?.id === userId ? null : current),
		'strict',
	).catch(() => false);
	const keys: Promise<unknown>[] = [clearIdentity];
	if (userId) {
		knownOutboxEntries.delete(userId);
		if (bootstrapPreload?.userId === userId) bootstrapPreload = null;
		dismissOfflineRejections(userId);
		keys.push(deleteOfflineValue(offlineCacheKey(userId)));
		if (!keepPendingChanges) {
			keys.push(deleteOfflineValue(outboxKey(userId), 'strict'));
			keys.push(deleteOfflineValue(revisionsKey(userId), 'strict'));
		}
	}
	await Promise.all(keys);
}

export async function queueArticleStateMutation(
	kind: OfflineArticleMutationKind,
	articleId: string,
	desiredState: boolean,
	source?: OfflineArticleMutation['source'],
): Promise<OfflineArticleMutation> {
	const userId = activeUserId;
	if (!userId) throw new Error('Cannot queue an offline mutation without an authenticated user');
	const { signal } = activeSession;
	return withStoreLock(`outbox:${userId}`, async () => {
		let mutation: OfflineArticleMutation | null = null;
		let committedNext: OfflineArticleMutation[] = [];
		const persisted = await updateOfflinePair<
			Record<string, ArticleRevisionState>,
			OfflineArticleMutation[]
		>(
			revisionsKey(userId),
			outboxKey(userId),
			(revisions, entries) => {
				const current = entries ?? [];
				const previous = current.find(
					(entry) => entry.articleId === articleId && entry.kind === kind,
				);
				mutation = {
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
					throw new Error(
						'Offline mutation storage is full. Reconnect before making more changes.',
					);
				}
				committedNext = next;
				return { writeB: next };
			},
			'strict',
			signal,
			false,
		);
		signal.throwIfAborted();
		if (!persisted) {
			knownOutboxEntries.delete(userId);
			throw new Error('Offline storage is unavailable or full');
		}
		if (bootstrapPreload?.storeEmpty) bootstrapPreload = null;
		knownOutboxEntries.set(userId, committedNext);
		notifyOfflineChange(false);
		if (!mutation) throw new Error('Offline mutation could not be queued');
		return mutation;
	});
}

export async function hasPendingArticleStateMutation(
	articleId: string,
	kind: OfflineArticleMutationKind,
): Promise<boolean> {
	return (await getPendingArticleStateMutation(articleId, kind)) !== null;
}

export async function getPendingArticleStateMutation(
	articleId: string,
	kind: OfflineArticleMutationKind,
): Promise<OfflineArticleMutation | null> {
	const userId = activeUserId;
	if (!userId) return null;
	const cachedEntries = knownOutboxEntries.get(userId);
	const entries =
		cachedEntries ?? (await readOfflineValue<OfflineArticleMutation[]>(outboxKey(userId))) ?? [];
	return entries.find((entry) => entry.articleId === articleId && entry.kind === kind) ?? null;
}

function isTransientMutationError(error: unknown) {
	if (!(error instanceof ApiClientError)) return true;
	return (
		error.status === 401 ||
		error.status === 408 ||
		error.status === 425 ||
		error.status === 429 ||
		error.status >= 500
	);
}

export async function flushOfflineArticleMutations(): Promise<OfflineMutationFlushResult[]> {
	const userId = activeUserId;
	if (!userId) return [];
	if (typeof navigator !== 'undefined' && !navigator.onLine) return [];
	const { signal } = activeSession;
	const existingFlush = flushPromises.get(userId);
	if (existingFlush) return existingFlush;
	const cachedInitial = knownOutboxEntries.get(userId);
	if (cachedInitial && cachedInitial.length === 0) return [];
	let notifiedSyncStart = false;
	const flush = withStoreLock(`flush:${userId}`, async () => {
		const results: OfflineMutationFlushResult[] = [];
		let attempts = 0;
		let pendingFromAck: OfflineArticleMutation[] | null = knownOutboxEntries.get(userId) ?? null;
		while (!signal.aborted && attempts < MAX_OUTBOX_ENTRIES) {
			attempts += 1;
			const rawEntries =
				pendingFromAck ??
				(await readOfflineValue<OfflineArticleMutation[]>(outboxKey(userId))) ??
				[];
			pendingFromAck = null;
			const entries =
				rawEntries.length > 1
					? [...rawEntries].sort((left, right) => left.createdAt - right.createdAt)
					: rawEntries;
			const mutation = entries[0];
			if (!mutation || signal.aborted) break;
			if (!notifiedSyncStart) {
				notifiedSyncStart = true;
				notifyOfflineChange(false);
			}
			try {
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
				const response = await apiFetch<ApiResponse<ArticleStateMutationResponse>>(path, {
					method: 'PATCH',
					signal,
					body: JSON.stringify(body),
				});
				if (signal.aborted) break;
				const authoritativeState =
					mutation.kind === 'read' ? response.data.read : response.data.saved;
				const conflictRevision = response.data.conflict ? response.data.revision : undefined;
				let committedOutbox: OfflineArticleMutation[] = [];
				const acknowledged = await withStoreLock(`outbox:${userId}`, () =>
					updateOfflinePair<Record<string, ArticleRevisionState>, OfflineArticleMutation[]>(
						revisionsKey(userId),
						outboxKey(userId),
						(revisions, pendingEntries) => {
							const pending = pendingEntries ?? [];
							const nextOutbox =
								conflictRevision === undefined
									? pending.filter((entry) => entry.mutationId !== mutation.mutationId)
									: pending.map((entry) =>
											entry.articleId === mutation.articleId && entry.kind === mutation.kind
												? {
														...entry,
														mutationId: crypto.randomUUID(),
														baseRevision: conflictRevision,
													}
												: entry,
										);
							committedOutbox = nextOutbox;
							return {
								writeA: {
									...(revisions ?? {}),
									[mutation.articleId]: {
										...revisions?.[mutation.articleId],
										[mutation.kind]: response.data.revision,
									},
								},
								writeB: nextOutbox,
							};
						},
						'strict',
						signal,
						false,
					),
				);
				if (!acknowledged) {
					knownOutboxEntries.delete(userId);
					results.push({ mutation, status: 'queued' });
					break;
				}
				knownOutboxEntries.set(userId, committedOutbox);
				pendingFromAck = committedOutbox;
				results.push({
					mutation,
					status: response.data.conflict ? 'reconciled' : 'applied',
					authoritativeState,
					revision: response.data.revision,
				});
				if (committedOutbox.length === 0) break;
			} catch (error) {
				if (signal.aborted) break;
				if (
					isTransientMutationError(error) ||
					!(await acknowledgeMutation(userId, mutation, signal))
				) {
					results.push({ mutation, status: 'queued' });
					break;
				}
				if (signal.aborted) break;
				reportOfflineRejection(userId);
				results.push({ mutation, status: 'discarded' });
			}
		}
		return signal.aborted ? [] : results;
	}).finally(() => {
		if (flushPromises.get(userId) === flush) flushPromises.delete(userId);
		if (notifiedSyncStart) notifyOfflineChange(false);
	});
	flushPromises.set(userId, flush);
	return flush;
}

async function acknowledgeMutation(
	userId: string,
	mutation: OfflineArticleMutation,
	signal: AbortSignal,
	conflictRevision?: number,
) {
	let committedNext: OfflineArticleMutation[] = [];
	const ok = await withStoreLock(`outbox:${userId}`, () =>
		updateOfflineValue<OfflineArticleMutation[]>(
			outboxKey(userId),
			(entries) => {
				const pending = entries ?? [];
				const next =
					conflictRevision === undefined
						? pending.filter((entry) => entry.mutationId !== mutation.mutationId)
						: pending.map((entry) =>
								entry.articleId === mutation.articleId && entry.kind === mutation.kind
									? { ...entry, mutationId: crypto.randomUUID(), baseRevision: conflictRevision }
									: entry,
							);
				committedNext = next;
				return next;
			},
			'strict',
			signal,
			false,
		),
	);
	if (ok) knownOutboxEntries.set(userId, committedNext);
	else knownOutboxEntries.delete(userId);
	return ok;
}
