import type { DehydratedState, QueryClient } from '@tanstack/react-query';
import {
	bodyReference,
	type PersistedQueryCache,
	readableArticleId,
	references,
	sameQueryData,
} from './offline-query-cache';

type Query = DehydratedState['queries'][number];
const released = new WeakMap<QueryClient, Set<string>>();

export function hasReleases(qc: QueryClient) {
	return !!released.get(qc)?.size;
}
export function noteSavedState(qc: QueryClient, id: string, saved: boolean) {
	if (saved) released.get(qc)?.delete(id);
	else {
		const pending = released.get(qc) ?? new Set<string>();
		pending.add(id);
		released.set(qc, pending);
	}
}

export function bodyKey(cache: string, id: string) {
	return `${cache}:body:${id}`;
}

function indexKey(cache: string, id: string) {
	return `${cache}:index:${id}`;
}

export function indexRange(cache: string) {
	return IDBKeyRange.bound(indexKey(cache, ''), indexKey(cache, '\uffff'));
}

// Only navigation data belongs in the frequently rewritten snapshot.
export function navigationState(state: DehydratedState): DehydratedState {
	return { mutations: [], queries: state.queries.filter((q) => !bodyReference(q.state.data)) };
}

function reference(query: Query): Query {
	const data = query.state.data;
	const [root, id] = query.queryKey;
	if (
		root !== 'article' ||
		typeof id !== 'string' ||
		!data ||
		typeof data !== 'object' ||
		!('id' in data) ||
		data.id !== id ||
		'offlineBody' in data
	)
		return query;
	let ref = references.get(data);
	if (!ref) {
		const { contentHtml, contentText, media, ...summary } = data as Record<string, unknown>;
		ref = {
			...summary,
			offlineBody: true,
			writeId: crypto.randomUUID(),
			id,
			isSaved: 'isSaved' in data && data.isSaved === true,
			readable: readableArticleId(query) !== null,
			size: new TextEncoder().encode(JSON.stringify(query)).length,
		};
		references.set(data, ref);
	}
	return { ...query, state: { ...query.state, data: ref } };
}

// Body writes and the index pointing to them always commit in the same transaction.
export function prepareBodies(
	key: string,
	current: DehydratedState,
	qc?: QueryClient,
): {
	state: DehydratedState;
	omit: (query: Query) => boolean;
	commit: (store: IDBObjectStore, before: Iterable<Query>, after: Query[]) => void;
	removed: Set<string> | undefined;
	done: () => void;
} {
	const writes = new Map<string, Query>();
	const removed = qc ? released.get(qc) : undefined;
	const unsaved = new Set(removed);
	const omit = (query: Query) => {
		const ref = bodyReference(query.state.data);
		return !!ref?.isSaved && unsaved.has(ref.id);
	};
	const state = {
		mutations: [],
		queries: current.queries
			.filter((q) => !omit(q))
			.map((query) => {
				if (!('indexedDB' in globalThis)) return query;
				const index = reference(query);
				if (index !== query) writes.set(query.queryHash, query);
				return index;
			}),
	};
	function commit(store: IDBObjectStore, before: Iterable<Query>, after: Query[]) {
		const old = new Map(Array.from(before, (q) => [q.queryHash, q]));
		const kept = new Set<string>();
		for (const query of after) {
			const ref = bodyReference(query.state.data);
			if (!ref) continue;
			kept.add(query.queryHash);
			const previous = old.get(query.queryHash);
			if (
				previous?.state.dataUpdatedAt === query.state.dataUpdatedAt &&
				sameQueryData(previous.state.data, ref)
			)
				continue;
			store.put(query, indexKey(key, ref.id));
			const original = writes.get(query.queryHash);
			if (original && bodyReference(original.state.data) === ref)
				store.put(original, bodyKey(key, ref.id));
		}
		for (const query of old.values()) {
			const ref = bodyReference(query.state.data);
			if (ref && !kept.has(query.queryHash)) {
				store.delete(bodyKey(key, ref.id));
				store.delete(indexKey(key, ref.id));
			}
		}
	}
	return {
		state,
		omit,
		commit,
		removed,
		done() {
			for (const id of unsaved) removed?.delete(id);
		},
	};
}

export function migrateBodies(store: IDBObjectStore, key: string, cache: PersistedQueryCache) {
	const batch = prepareBodies(key, cache.state);
	batch.commit(store, [], batch.state.queries);
	store.put({ ...cache, state: navigationState(batch.state) }, key);
}
