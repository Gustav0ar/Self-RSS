import { ARTICLE_MUTATION_BATCH_LIMIT, type User } from '@self-feed/shared';
import { hashKey, hydrate, type QueryClient } from '@tanstack/react-query';
import { bodyKey } from './offline-bodies';
import { writeQuerySnapshot } from './offline-cache-writer';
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
	offlineOpensKey,
	offlinePositionsKey,
	onOfflineDatabaseReset,
	openOfflineDatabase,
	offlineOutboxKey as outboxKey,
	readBootstrapRecords,
	readOfflineValue,
	offlineRevisionsKey as revisionsKey,
	offlineSignedOutKey as signedOutKey,
	updateOfflinePair,
	updateOfflineValue,
	offlineUserKey as userKey,
	withOfflineStoreLock as withStoreLock,
	writeSignedOutHint,
} from './offline-idb';

export { isSignedOutHintSet } from './offline-idb';

import { leasedUser, OFFLINE_ACCESS_LEASE_MS, type PersistedOfflineUser } from './offline-identity';
import {
	type ArticleRevisionState,
	acknowledgeOutbox,
	buildQueuedOutbox,
	MAX_OUTBOX_ENTRIES,
	type OfflineArticleMutation,
	type OfflineArticleMutationKind,
	type OfflineMutationFlushResult,
	sendOutboxBatch,
} from './offline-outbox';
import {
	bodyReference,
	buildCacheMirror,
	cachedArticleIds,
	isCacheMirrorCurrent,
	isPersistedQueryCache,
	type KnownCacheMirror,
	references,
	selectableQueries,
} from './offline-query-cache';
import { type OfflineSnapshot, readOfflineRecords } from './offline-snapshot';

export type {
	OfflineArticleMutation,
	OfflineArticleMutationKind,
	OfflineMutationFlushResult,
} from './offline-outbox';

let activeUserId: string | null = null;
let activeSession = new AbortController();
const flushPromises = new Map<string, Promise<OfflineMutationFlushResult[]>>();
const knownOutboxEntries = new Map<string, OfflineArticleMutation[]>();
const knownCacheMirrors = new Map<string, KnownCacheMirror>();
const knownRevisions = new Map<string, Record<string, ArticleRevisionState>>();
let bootstrapPreload: {
	userId: string | null;
	cacheRaw: unknown;
	storeEmpty: boolean;
} | null = null;
let inflightBootstrapPromise: Promise<{ signedOut: boolean; user: User | null }> | null = null;

function clearVolatileCaches() {
	knownOutboxEntries.clear();
	knownCacheMirrors.clear();
	knownRevisions.clear();
	bootstrapPreload = null;
	inflightBootstrapPromise = null;
}

onCrossTabOfflineChange(clearVolatileCaches);
onOfflineDatabaseReset(clearVolatileCaches);

function getValidCacheMirror(userId: string, origin = offlineNamespace()): KnownCacheMirror | null {
	if (!('indexedDB' in globalThis)) return null;
	const mirror = knownCacheMirrors.get(userId);
	if (!mirror) return null;
	if (!isCacheMirrorCurrent(mirror, origin)) {
		knownCacheMirrors.delete(userId);
		return null;
	}
	return mirror;
}

// Check the durable copy even after React Query garbage-collects the inactive detail.
export function hasSavedText(userId: string, id: string, version: number) {
	const mirror = getValidCacheMirror(userId);
	if (!mirror?.storageAvailable || !mirror.articleIds.has(id)) return false;
	const detail = mirror.entriesByHash.get(hashKey(['article', id]))?.dataRef;
	return (
		!!detail &&
		typeof detail === 'object' &&
		'isSaved' in detail &&
		detail.isSaved === true &&
		'contentVersion' in detail &&
		detail.contentVersion === version
	);
}

export function readingSession() {
	return activeUserId ? { userId: activeUserId, signal: activeSession.signal } : null;
}

export function setOfflineSessionUser(userId: string | null) {
	if (userId !== activeUserId) {
		activeSession.abort();
		if (activeUserId) {
			flushPromises.delete(activeUserId);
			knownOutboxEntries.delete(activeUserId);
			knownCacheMirrors.delete(activeUserId);
			knownRevisions.delete(activeUserId);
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
		if (userId && bootstrapPreload?.storeEmpty && 'indexedDB' in globalThis) {
			knownOutboxEntries.set(userId, []);
			knownCacheMirrors.set(userId, buildCacheMirror(offlineNamespace(), [], true));
		}
	}
	notifyOfflineChange();
	return activeSession.signal;
}

export async function readOfflineSnapshot(
	userId: string,
	cachedArticles?: ReadonlySet<string>,
): Promise<OfflineSnapshot> {
	const origin = offlineNamespace();
	const cachedOutbox = knownOutboxEntries.get(userId);
	const mirror = cachedArticles === undefined ? getValidCacheMirror(userId, origin) : null;
	const resolvedArticles =
		cachedArticles ?? (mirror?.storageAvailable ? mirror.articleIds : undefined);
	if (resolvedArticles !== undefined && cachedOutbox !== undefined && 'indexedDB' in globalThis) {
		return {
			pendingCount: cachedOutbox.length,
			storageAvailable: true,
			syncing: flushPromises.has(userId),
			rejectedCount: offlineRejectionCount(userId),
			articleIds: resolvedArticles,
		};
	}
	const database = await openOfflineDatabase().catch(() => null);
	const records = database
		? await readOfflineRecords(
				database,
				resolvedArticles ? null : offlineCacheKey(userId),
				outboxKey(userId),
				false,
			)
		: null;
	const cache = records?.cache;
	const outbox = records?.outbox ?? memoryFallbackStore.get(outboxKey(userId));
	const entries = Array.isArray(outbox) ? (outbox as OfflineArticleMutation[]) : [];
	if (records !== null) knownOutboxEntries.set(userId, entries);
	else knownOutboxEntries.delete(userId);
	let articleIds: ReadonlySet<string>;
	if (records && resolvedArticles) {
		articleIds = resolvedArticles;
	} else {
		const queries = isPersistedQueryCache(cache, userId, origin, OFFLINE_SCHEMA_VERSION)
			? selectableQueries(cache)
			: [];
		if (records !== null && 'indexedDB' in globalThis) {
			const nextMirror = buildCacheMirror(origin, queries, true);
			knownCacheMirrors.set(userId, nextMirror);
			articleIds = nextMirror.articleIds;
		} else {
			articleIds = cachedArticleIds(queries);
		}
	}
	return {
		pendingCount: entries.length,
		storageAvailable: records !== null,
		syncing: flushPromises.has(userId),
		rejectedCount: offlineRejectionCount(userId),
		articleIds,
	};
}

export async function persistQueryClient(queryClient: QueryClient, userId: string) {
	if (activeUserId !== userId) return;
	bootstrapPreload = null;
	await writeQuerySnapshot(
		queryClient,
		userId,
		activeSession.signal,
		knownCacheMirrors,
		getValidCacheMirror,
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
	hydrate(queryClient, {
		mutations: [],
		queries: state.queries.filter((q) => !bodyReference(q.state.data)),
	});
	const saved = state.queries.flatMap((q) => {
		const ref = bodyReference(q.state.data);
		return ref?.isSaved ? [ref] : [];
	});
	if (saved.length) queryClient.setQueryData(['offline-saved', userId], saved);
	if ('indexedDB' in globalThis && !signal.aborted) {
		knownCacheMirrors.set(userId, buildCacheMirror(origin, state.queries, true));
	}
	return true;
}

/** A detail downloaded in another tab must also open without a network request. */
export async function restoreOfflineArticle(queryClient: QueryClient, articleId: string) {
	const userId = activeUserId;
	if (!userId) return;
	const { signal } = activeSession;
	const origin = offlineNamespace();
	const key = offlineCacheKey(userId);
	const mirror = getValidCacheMirror(userId);
	let query = mirror?.entriesByHash.get(hashKey(['article', articleId]))?.query;
	if (!query) {
		const cached = await readOfflineValue<unknown>(key);
		if (signal.aborted || !isPersistedQueryCache(cached, userId, origin, OFFLINE_SCHEMA_VERSION))
			return;
		query = selectableQueries(cached).find(
			(q) => q.queryKey[0] === 'article' && q.queryKey[1] === articleId,
		);
	}
	if (!query) return;
	const ref = bodyReference(query.state.data);
	if (ref) {
		const body = await readOfflineValue<typeof query>(bodyKey(key, articleId));
		if (
			signal.aborted ||
			body?.queryKey[1] !== articleId ||
			body.state.dataUpdatedAt !== query.state.dataUpdatedAt
		)
			return;
		if (body.state.data && typeof body.state.data === 'object')
			references.set(body.state.data, ref);
		query = body;
	}
	hydrate(queryClient, { mutations: [], queries: [query] });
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
	if (userId) {
		knownCacheMirrors.delete(userId);
		await deleteOfflineValue(offlineCacheKey(userId));
	}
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
		knownCacheMirrors.delete(userId);
		knownRevisions.delete(userId);
		if (bootstrapPreload?.userId === userId) bootstrapPreload = null;
		dismissOfflineRejections(userId);
		keys.push(deleteOfflineValue(offlineCacheKey(userId)));
		keys.push(deleteOfflineValue(revisionsKey(userId), 'strict'));
		if (keepPendingChanges) {
			// Queued edits already carry their base revision. Forget acknowledged reading activity.
			keys.push(
				updateOfflineValue<Record<string, { pending: boolean }>>(
					offlinePositionsKey(userId),
					(rows) => {
						const pending = Object.entries(rows ?? {}).filter(([, row]) => row.pending);
						return pending.length ? Object.fromEntries(pending) : null;
					},
					'strict',
				),
			);
		} else {
			keys.push(deleteOfflineValue(offlinePositionsKey(userId), 'strict'));
			keys.push(deleteOfflineValue(offlineOpensKey(userId), 'strict'));
			keys.push(deleteOfflineValue(outboxKey(userId), 'strict'));
		}
	}
	await Promise.all(keys);
}

export class OfflineWriteError extends Error {}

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
		const cachedRevisions = knownRevisions.get(userId);
		let loadedRevisions: Record<string, ArticleRevisionState> | null = null;
		const appendEntry = (
			revisions: Record<string, ArticleRevisionState> | null,
			entries: OfflineArticleMutation[] | null,
		) => {
			const built = buildQueuedOutbox(entries, revisions, kind, articleId, desiredState, source);
			mutation = built.mutation;
			committedNext = built.next;
			return built.next;
		};
		const persisted = cachedRevisions
			? await updateOfflineValue<OfflineArticleMutation[]>(
					outboxKey(userId),
					(entries) => appendEntry(cachedRevisions, entries),
					'strict',
					signal,
					false,
				)
			: await updateOfflinePair<Record<string, ArticleRevisionState>, OfflineArticleMutation[]>(
					revisionsKey(userId),
					outboxKey(userId),
					(revisions, entries) => {
						loadedRevisions = revisions ?? {};
						return { writeB: appendEntry(revisions, entries) };
					},
					'strict',
					signal,
					false,
				);
		signal.throwIfAborted();
		if (!persisted) {
			knownOutboxEntries.delete(userId);
			knownRevisions.delete(userId);
			throw new OfflineWriteError('Offline storage is unavailable or full');
		}
		if (bootstrapPreload?.storeEmpty) bootstrapPreload = null;
		if (loadedRevisions) knownRevisions.set(userId, loadedRevisions);
		knownOutboxEntries.set(userId, committedNext);
		notifyOfflineChange(false);
		if (!mutation) throw new Error('Offline mutation could not be queued');
		return mutation;
	});
}

// A newer tab can upgrade IndexedDB beyond this bundle's version. Keep online
// edits working without opening an unknown schema or claiming they were queued.
export async function sendUnqueuedArticleMutation(
	{ userId, signal }: NonNullable<ReturnType<typeof readingSession>>,
	...args: Parameters<typeof queueArticleStateMutation>
) {
	const [kind, articleId] = args;
	try {
		return await withStoreLock(`flush:${userId}`, async () => {
			signal.throwIfAborted();
			if (navigator.onLine === false || (await hasPendingArticleStateMutation(articleId, kind))) {
				throw new OfflineWriteError('Cannot deliver an unqueued change');
			}
			signal.throwIfAborted();
			const { mutation } = buildQueuedOutbox(null, null, ...args);
			const results = await sendOutboxBatch([mutation], signal);
			signal.throwIfAborted();
			if (results[0]?.status === 'discarded') reportOfflineRejection(userId);
			return results;
		});
	} catch (error) {
		if (!signal.aborted) reportOfflineRejection(userId);
		throw error;
	}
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
		let batchSize: number = ARTICLE_MUTATION_BATCH_LIMIT;
		let pendingFromAck: OfflineArticleMutation[] | null = knownOutboxEntries.get(userId) ?? null;
		while (!signal.aborted && attempts < MAX_OUTBOX_ENTRIES) {
			const rawEntries =
				pendingFromAck ??
				(await readOfflineValue<OfflineArticleMutation[]>(outboxKey(userId))) ??
				[];
			pendingFromAck = null;
			const entries =
				rawEntries.length > 1
					? [...rawEntries].sort((left, right) => left.createdAt - right.createdAt)
					: rawEntries;
			const batch = entries.slice(0, Math.min(batchSize, MAX_OUTBOX_ENTRIES - attempts));
			if (!batch.length || signal.aborted) break;
			if (!notifiedSyncStart) {
				notifiedSyncStart = true;
				notifyOfflineChange(false);
			}
			let receipts: OfflineMutationFlushResult[];
			try {
				receipts = await sendOutboxBatch(batch, signal);
			} catch {
				for (const mutation of batch) results.push({ mutation, status: 'queued' });
				break;
			}
			if (signal.aborted) break;
			// A legacy server accepted only the first edit. Avoid reproving that for every item.
			if (receipts.length < batch.length) batchSize = 1;
			attempts += receipts.length;
			let committedOutbox: OfflineArticleMutation[] = [];
			let committedRevisions: Record<string, ArticleRevisionState> | null = null;
			const acknowledged = await withStoreLock(`outbox:${userId}`, () =>
				updateOfflinePair<Record<string, ArticleRevisionState>, OfflineArticleMutation[]>(
					revisionsKey(userId),
					outboxKey(userId),
					(revisions, pending) => {
						const next = acknowledgeOutbox(revisions, pending, receipts);
						committedOutbox = next.writeB;
						committedRevisions = next.writeA;
						return next;
					},
					'strict',
					signal,
					false,
				),
			).catch(() => false);
			if (signal.aborted) break;
			if (!acknowledged) {
				knownOutboxEntries.delete(userId);
				knownRevisions.delete(userId);
				for (const { mutation } of receipts) results.push({ mutation, status: 'queued' });
				break;
			}
			if (committedRevisions) knownRevisions.set(userId, committedRevisions);
			knownOutboxEntries.set(userId, committedOutbox);
			pendingFromAck = committedOutbox;
			for (const item of receipts) {
				if (item.status === 'discarded') reportOfflineRejection(userId);
				results.push(item);
			}
			if (!committedOutbox.length) break;
		}
		return signal.aborted ? [] : results;
	}).finally(() => {
		if (flushPromises.get(userId) === flush) flushPromises.delete(userId);
		if (notifiedSyncStart) notifyOfflineChange(false);
	});
	flushPromises.set(userId, flush);
	return flush;
}
