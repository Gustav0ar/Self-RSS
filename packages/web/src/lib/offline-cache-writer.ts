import { dehydrate, type QueryClient } from '@tanstack/react-query';
import { hasReleases, navigationState, prepareBodies } from './offline-bodies';
import { notifyOfflineChange } from './offline-changes';
import {
	OFFLINE_SCHEMA_VERSION,
	offlineCacheKey,
	offlineNamespace,
	putOfflineValue,
	updateOfflineValue,
	withOfflineStoreLock as withStoreLock,
} from './offline-idb';
import {
	buildCacheMirror,
	createPersistedQueryCache,
	hasQueryCacheChanges,
	isPersistedQueryCache,
	type KnownCacheMirror,
	mergeIntoCacheMirror,
	mergeQuerySnapshots,
	type PersistedQueryCache,
	shouldPersistQuery,
} from './offline-query-cache';

export async function writeQuerySnapshot(
	queryClient: QueryClient,
	userId: string,
	signal: AbortSignal,
	knownCacheMirrors: Map<string, KnownCacheMirror>,
	getValidCacheMirror: (id: string, origin: string) => KnownCacheMirror | null,
): Promise<void> {
	const origin = offlineNamespace();
	const mirror = getValidCacheMirror(userId, origin);
	if (
		mirror &&
		!hasReleases(queryClient) &&
		!hasQueryCacheChanges(mirror, queryClient.getQueryCache().getAll())
	) {
		return;
	}
	const mb = queryClient.getQueryData<{ reading?: { cacheLimitMb?: number } }>(['preferences'])
		?.reading?.cacheLimitMb;
	const limit = (mb && mb >= 1 && mb <= 2000 ? mb : 500) * 1024 * 1024;
	const live = dehydrate(queryClient, {
		shouldDehydrateMutation: () => false,
		shouldDehydrateQuery: (query) =>
			query.state.status === 'success' && shouldPersistQuery(query.queryKey),
	});
	await withStoreLock(`cache:${userId}`, async () => {
		if (signal.aborted) return;
		const key = offlineCacheKey(userId);
		const batch = prepareBodies(key, live, queryClient);
		const current = 'indexedDB' in globalThis ? batch.state : live;
		const freshMirror = getValidCacheMirror(userId, origin);
		if (freshMirror) {
			const before = Array.from(freshMirror.entriesByHash.values(), (e) => e.query);
			const base = batch.removed?.size
				? buildCacheMirror(
						origin,
						before.filter((q) => !batch.omit(q)),
						true,
					)
				: freshMirror;
			const merged = mergeIntoCacheMirror(base, current, limit);
			const payload = createPersistedQueryCache(
				OFFLINE_SCHEMA_VERSION,
				userId,
				origin,
				navigationState(merged.state),
			);
			const ok = await putOfflineValue(
				offlineCacheKey(userId),
				payload,
				'relaxed',
				signal,
				false,
				(store) => batch.commit(store, before, merged.state.queries),
			);
			if (ok && !signal.aborted) {
				batch.done();
				knownCacheMirrors.set(userId, merged.mirror);
				notifyOfflineChange(true);
			} else {
				knownCacheMirrors.delete(userId);
			}
			return;
		}
		let writtenQueries: PersistedQueryCache['state']['queries'] | null = null;
		let before: PersistedQueryCache['state']['queries'] = [];
		const ok = await updateOfflineValue<PersistedQueryCache>(
			offlineCacheKey(userId),
			(cached) => {
				const previous = isPersistedQueryCache(cached, userId, origin, OFFLINE_SCHEMA_VERSION)
					? cached
					: null;
				before = previous?.state.queries ?? [];
				const state = mergeQuerySnapshots(
					previous && {
						...previous,
						state: { mutations: [], queries: before.filter((q) => !batch.omit(q)) },
					},
					current,
					limit,
				);
				writtenQueries = state.queries;
				return createPersistedQueryCache(
					OFFLINE_SCHEMA_VERSION,
					userId,
					origin,
					navigationState(state),
				);
			},
			'relaxed',
			signal,
			false,
			(store) => batch.commit(store, before, writtenQueries ?? []),
		);
		if (ok && !signal.aborted) {
			batch.done();
			if ('indexedDB' in globalThis && writtenQueries) {
				knownCacheMirrors.set(userId, buildCacheMirror(origin, writtenQueries, true));
			}
			notifyOfflineChange(true);
		} else {
			knownCacheMirrors.delete(userId);
		}
	});
}
