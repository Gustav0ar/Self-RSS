import { parseLegacyQueryCache } from './legacy-query-cache';
import { notifyOfflineChange } from './offline-changes';
import { isUser } from './offline-identity';
import {
	boundedState,
	isPersistedQueryCache,
	PERSISTED_QUERY_ROOTS,
	type PersistedQueryCache,
} from './offline-query-cache';

export const OFFLINE_DATABASE_NAME = 'self-feed-offline';
export const OFFLINE_STORE_NAME = 'state';
export const OFFLINE_DATABASE_VERSION = 3;
export const OFFLINE_SCHEMA_VERSION = 2;
const SIGNED_OUT_HINT_STORAGE_KEY = 'self-feed-signed-out-hint';

/** Synchronous local hint used at boot to skip speculative token refresh after local sign-out. */
export function isSignedOutHintSet(): boolean {
	try {
		return localStorage.getItem(SIGNED_OUT_HINT_STORAGE_KEY) === '1';
	} catch {
		return false;
	}
}

export function writeSignedOutHint(signedOut: boolean): void {
	try {
		if (signedOut) localStorage.setItem(SIGNED_OUT_HINT_STORAGE_KEY, '1');
		else localStorage.removeItem(SIGNED_OUT_HINT_STORAGE_KEY);
	} catch {
		// IndexedDB remains the authoritative marker when localStorage is unavailable.
	}
}

export type WriteDurability = 'relaxed' | 'strict';

export const memoryFallbackStore = new Map<string, unknown>();

let pooledDb: IDBDatabase | null = null;
let pooledDbOpenFn: typeof indexedDB.open | null = null;
let pooledDbPromise: Promise<IDBDatabase | null> | null = null;
const dbResetListeners = new Set<() => void>();

export function onOfflineDatabaseReset(listener: () => void) {
	dbResetListeners.add(listener);
	return () => {
		dbResetListeners.delete(listener);
	};
}

export function offlineNamespace() {
	return globalThis.location?.origin ?? 'self-feed';
}

export function offlineCacheKey(userId: string) {
	return `${offlineNamespace()}:query-cache:${userId}:v${OFFLINE_SCHEMA_VERSION}`;
}

export function offlineUserKey() {
	return `${offlineNamespace()}:last-user:v${OFFLINE_SCHEMA_VERSION}`;
}

export function offlineSignedOutKey() {
	return `${offlineNamespace()}:signed-out:v${OFFLINE_SCHEMA_VERSION}`;
}

export function offlineOutboxKey(userId: string) {
	return `${offlineNamespace()}:outbox:${userId}:v${OFFLINE_SCHEMA_VERSION}`;
}

export function offlineRevisionsKey(userId: string) {
	return `${offlineNamespace()}:article-revisions:${userId}:v${OFFLINE_SCHEMA_VERSION}`;
}

export async function withOfflineStoreLock<T>(
	name: string,
	operation: () => Promise<T>,
): Promise<T> {
	if (typeof navigator !== 'undefined' && 'locks' in navigator) {
		return navigator.locks.request(`self-feed:${offlineNamespace()}:${name}`, operation);
	}
	return operation();
}

export function resetPooledDb(target?: IDBDatabase | null) {
	if (!target || pooledDb === target) {
		pooledDb = null;
		pooledDbOpenFn = null;
		pooledDbPromise = null;
		for (const listener of dbResetListeners) listener();
	}
}

export function openOfflineDatabase(): Promise<IDBDatabase | null> {
	if (!('indexedDB' in globalThis)) return Promise.resolve(null);
	const currentOpen = indexedDB.open;
	if (pooledDb && pooledDbOpenFn === currentOpen) {
		return Promise.resolve(pooledDb);
	}
	if (pooledDbPromise && pooledDbOpenFn === currentOpen) {
		return pooledDbPromise;
	}
	const promise = new Promise<IDBDatabase | null>((resolve) => {
		const request = currentOpen.call(indexedDB, OFFLINE_DATABASE_NAME, OFFLINE_DATABASE_VERSION);
		request.onupgradeneeded = (event) => {
			if (!request.result.objectStoreNames.contains(OFFLINE_STORE_NAME)) {
				request.result.createObjectStore(OFFLINE_STORE_NAME);
			}
			if (event.oldVersion > 0 && event.oldVersion < 3 && request.transaction) {
				migrateLegacyQueryCache(request.transaction.objectStore(OFFLINE_STORE_NAME));
			}
		};
		request.onsuccess = () => {
			const db = request.result;
			db.onversionchange = () => {
				db.close();
				resetPooledDb(db);
			};
			db.onclose = () => resetPooledDb(db);
			pooledDb = db;
			pooledDbOpenFn = currentOpen;
			pooledDbPromise = null;
			resolve(db);
		};
		request.onerror = () => {
			pooledDbPromise = null;
			resolve(null);
		};
	}).catch(() => {
		pooledDbPromise = null;
		return null;
	});
	pooledDbOpenFn = currentOpen;
	pooledDbPromise = promise;
	return promise;
}

/** Recover v1 records, including those stranded by the old v2 upgrade. */
function migrateLegacyQueryCache(store: IDBObjectStore) {
	const userRequest = store.get('last-user-v1');
	userRequest.onsuccess = () => {
		const user: unknown = userRequest.result;
		if (!isUser(user)) return;
		const legacyRequest = store.get('query-cache-v1');
		legacyRequest.onsuccess = () => {
			const legacy = parseLegacyQueryCache(legacyRequest.result, PERSISTED_QUERY_ROOTS);
			if (!legacy) return;
			const currentRequest = store.get(offlineCacheKey(user.id));
			currentRequest.onsuccess = () => {
				const value: unknown = currentRequest.result;
				const origin = offlineNamespace();
				if (value != null && !isPersistedQueryCache(value, user.id, origin, OFFLINE_SCHEMA_VERSION))
					return;
				const current = isPersistedQueryCache(value, user.id, origin, OFFLINE_SCHEMA_VERSION)
					? value
					: null;
				const queries = new Map(legacy.state.queries.map((query) => [query.queryHash, query]));
				for (const query of current?.state.queries ?? []) {
					queries.set(query.queryHash, query);
				}
				store.put(
					{
						schemaVersion: OFFLINE_SCHEMA_VERSION,
						ownerId: user.id,
						namespace: origin,
						persistedAt: Math.max(legacy.persistedAt, current?.persistedAt ?? 0),
						bounded: true,
						state: boundedState({ mutations: [], queries: [...queries.values()] }),
					} satisfies PersistedQueryCache,
					offlineCacheKey(user.id),
				);
			};
		};
	};
}

export function writeOfflineTransaction(database: IDBDatabase, durability: WriteDurability) {
	try {
		return database.transaction(OFFLINE_STORE_NAME, 'readwrite', { durability });
	} catch {
		return database.transaction(OFFLINE_STORE_NAME, 'readwrite');
	}
}

export async function readOfflineValue<T>(key: string): Promise<T | null> {
	const database = await openOfflineDatabase();
	if (!database) return (memoryFallbackStore.get(key) as T | undefined) ?? null;
	return new Promise((resolve) => {
		let transaction: IDBTransaction;
		try {
			transaction = database.transaction(OFFLINE_STORE_NAME, 'readonly');
		} catch {
			resetPooledDb(database);
			resolve(null);
			return;
		}
		const request = transaction.objectStore(OFFLINE_STORE_NAME).get(key);
		request.onsuccess = () => resolve((request.result as T | undefined) ?? null);
		request.onerror = () => resolve(null);
	});
}

export interface BootstrapOfflineRecords {
	signedOutRaw: unknown;
	userRaw: unknown;
	cacheRaw: unknown;
	outboxRaw: unknown;
	userIdLoaded: string | null;
	storeEmpty: boolean;
}

/**
 * Reads bootstrap offline identity plus the active user's query cache and outbox
 * (or detects an empty store on cold start) in a single readonly IDB transaction.
 */
export async function readBootstrapRecords(
	signedOutKey: string,
	userKey: string,
	extractUserId: (userRaw: unknown) => string | null,
	cacheKeyForUser: (userId: string) => string,
	outboxKeyForUser: (userId: string) => string,
): Promise<BootstrapOfflineRecords> {
	const database = await openOfflineDatabase();
	if (!database) {
		const signedOutRaw = memoryFallbackStore.get(signedOutKey) ?? null;
		const userRaw = memoryFallbackStore.get(userKey) ?? null;
		const userIdLoaded = !signedOutRaw ? extractUserId(userRaw) : null;
		return {
			signedOutRaw,
			userRaw,
			cacheRaw: userIdLoaded
				? (memoryFallbackStore.get(cacheKeyForUser(userIdLoaded)) ?? null)
				: null,
			outboxRaw: userIdLoaded
				? (memoryFallbackStore.get(outboxKeyForUser(userIdLoaded)) ?? null)
				: null,
			userIdLoaded,
			storeEmpty: memoryFallbackStore.size === 0,
		};
	}
	return new Promise((resolve) => {
		let transaction: IDBTransaction;
		try {
			transaction = database.transaction(OFFLINE_STORE_NAME, 'readonly');
		} catch {
			resetPooledDb(database);
			resolve({
				signedOutRaw: null,
				userRaw: null,
				cacheRaw: null,
				outboxRaw: null,
				userIdLoaded: null,
				storeEmpty: false,
			});
			return;
		}
		const store = transaction.objectStore(OFFLINE_STORE_NAME);
		const reqSignedOut = store.get(signedOutKey);
		const reqUser = store.get(userKey);
		let reqCache: IDBRequest | null = null;
		let reqOutbox: IDBRequest | null = null;
		let reqCount: IDBRequest<number> | null = null;
		let userIdLoaded: string | null = null;

		reqUser.onsuccess = () => {
			const userId = extractUserId(reqUser.result);
			if (userId) {
				userIdLoaded = userId;
				reqCache = store.get(cacheKeyForUser(userId));
				reqOutbox = store.get(outboxKeyForUser(userId));
			} else {
				reqCount = store.count();
			}
		};

		transaction.oncomplete = () =>
			resolve({
				signedOutRaw: reqSignedOut.result ?? null,
				userRaw: reqUser.result ?? null,
				cacheRaw: reqCache ? (reqCache.result ?? null) : null,
				outboxRaw: reqOutbox ? (reqOutbox.result ?? null) : null,
				userIdLoaded,
				storeEmpty: reqCount ? reqCount.result === 0 : false,
			});
		transaction.onerror = () =>
			resolve({
				signedOutRaw: null,
				userRaw: null,
				cacheRaw: null,
				outboxRaw: null,
				userIdLoaded: null,
				storeEmpty: false,
			});
		transaction.onabort = transaction.onerror;
	});
}

export async function readOfflinePair<A, B>(
	keyA: string,
	keyB: string,
): Promise<[A | null, B | null]> {
	const database = await openOfflineDatabase();
	if (!database) {
		return [
			(memoryFallbackStore.get(keyA) as A | undefined) ?? null,
			(memoryFallbackStore.get(keyB) as B | undefined) ?? null,
		];
	}
	return new Promise((resolve) => {
		let transaction: IDBTransaction;
		try {
			transaction = database.transaction(OFFLINE_STORE_NAME, 'readonly');
		} catch {
			resetPooledDb(database);
			resolve([null, null]);
			return;
		}
		const store = transaction.objectStore(OFFLINE_STORE_NAME);
		const reqA = store.get(keyA);
		const reqB = store.get(keyB);
		transaction.oncomplete = () =>
			resolve([(reqA.result as A | undefined) ?? null, (reqB.result as B | undefined) ?? null]);
		transaction.onerror = () => resolve([null, null]);
		transaction.onabort = transaction.onerror;
	});
}

export async function updateOfflineValue<T>(
	key: string,
	update: (current: T | null) => T | null,
	durability: WriteDurability = 'relaxed',
	signal?: AbortSignal,
	notify = true,
): Promise<boolean> {
	const database = await openOfflineDatabase();
	if (!database) {
		if (signal?.aborted || 'indexedDB' in globalThis) return false;
		const value = update((memoryFallbackStore.get(key) as T | undefined) ?? null);
		if (value === null) memoryFallbackStore.delete(key);
		else memoryFallbackStore.set(key, value);
		if (notify) notifyOfflineChange(key.includes(':query-cache:'));
		return true;
	}
	return new Promise((resolve, reject) => {
		let transaction: IDBTransaction;
		try {
			transaction = writeOfflineTransaction(database, durability);
		} catch {
			resetPooledDb(database);
			resolve(false);
			return;
		}
		const store = transaction.objectStore(OFFLINE_STORE_NAME);
		const request = store.get(key);
		request.onsuccess = () => {
			if (signal?.aborted) {
				transaction.abort();
				return;
			}
			try {
				const value = update((request.result as T | undefined) ?? null);
				if (value === null) store.delete(key);
				else store.put(value, key);
			} catch (error) {
				transaction.abort();
				reject(error);
			}
		};
		transaction.oncomplete = () => {
			if (notify) notifyOfflineChange(key.includes(':query-cache:'));
			resolve(true);
		};
		transaction.onerror = () => resolve(false);
		transaction.onabort = transaction.onerror;
	});
}

/** Directly writes a precomputed value without a preceding `store.get` inside the transaction. */
export async function putOfflineValue<T>(
	key: string,
	value: T,
	durability: WriteDurability = 'relaxed',
	signal?: AbortSignal,
	notify = true,
): Promise<boolean> {
	if (signal?.aborted) return false;
	const database = await openOfflineDatabase();
	if (signal?.aborted) return false;
	if (!database) {
		if ('indexedDB' in globalThis) return false;
		memoryFallbackStore.set(key, value);
		if (notify) notifyOfflineChange(key.includes(':query-cache:'));
		return true;
	}
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve(false);
			return;
		}
		let transaction: IDBTransaction;
		try {
			transaction = writeOfflineTransaction(database, durability);
		} catch {
			resetPooledDb(database);
			resolve(false);
			return;
		}
		try {
			transaction.objectStore(OFFLINE_STORE_NAME).put(value, key);
		} catch {
			try {
				transaction.abort();
			} catch {
				// Ignore secondary abort failure.
			}
			resolve(false);
			return;
		}
		transaction.oncomplete = () => {
			if (notify) notifyOfflineChange(key.includes(':query-cache:'));
			resolve(true);
		};
		transaction.onerror = () => resolve(false);
		transaction.onabort = transaction.onerror;
	});
}

/** Atomically reads two keys and writes one or both inside ONE readwrite transaction. */
export async function updateOfflinePair<A, B>(
	keyA: string,
	keyB: string,
	update: (a: A | null, b: B | null) => { writeA?: A | null; writeB?: B | null },
	durability: WriteDurability = 'strict',
	signal?: AbortSignal,
	notify = true,
): Promise<boolean> {
	const database = await openOfflineDatabase();
	if (!database) {
		if (signal?.aborted || 'indexedDB' in globalThis) return false;
		const a = (memoryFallbackStore.get(keyA) as A | undefined) ?? null;
		const b = (memoryFallbackStore.get(keyB) as B | undefined) ?? null;
		const result = update(a, b);
		if ('writeA' in result) {
			if (result.writeA === null) memoryFallbackStore.delete(keyA);
			else memoryFallbackStore.set(keyA, result.writeA);
		}
		if ('writeB' in result) {
			if (result.writeB === null) memoryFallbackStore.delete(keyB);
			else memoryFallbackStore.set(keyB, result.writeB);
		}
		if (notify) notifyOfflineChange(false);
		return true;
	}
	return new Promise((resolve, reject) => {
		let transaction: IDBTransaction;
		try {
			transaction = writeOfflineTransaction(database, durability);
		} catch {
			resetPooledDb(database);
			resolve(false);
			return;
		}
		const store = transaction.objectStore(OFFLINE_STORE_NAME);
		let aVal: A | null = null;
		let bVal: B | null = null;
		let aDone = false;
		let bDone = false;
		const commit = () => {
			if (!aDone || !bDone) return;
			if (signal?.aborted) {
				transaction.abort();
				return;
			}
			try {
				const result = update(aVal, bVal);
				if ('writeA' in result) {
					if (result.writeA === null) store.delete(keyA);
					else store.put(result.writeA, keyA);
				}
				if ('writeB' in result) {
					if (result.writeB === null) store.delete(keyB);
					else store.put(result.writeB, keyB);
				}
			} catch (error) {
				transaction.abort();
				reject(error);
			}
		};
		const reqA = store.get(keyA);
		const reqB = store.get(keyB);
		reqA.onsuccess = () => {
			aVal = (reqA.result as A | undefined) ?? null;
			aDone = true;
			commit();
		};
		reqB.onsuccess = () => {
			bVal = (reqB.result as B | undefined) ?? null;
			bDone = true;
			commit();
		};
		transaction.oncomplete = () => {
			if (notify) notifyOfflineChange(false);
			resolve(true);
		};
		transaction.onerror = () => resolve(false);
		transaction.onabort = transaction.onerror;
	});
}

export async function deleteOfflineValue(
	key: string,
	durability: WriteDurability = 'relaxed',
): Promise<void> {
	const database = await openOfflineDatabase();
	if (!database) {
		memoryFallbackStore.delete(key);
		notifyOfflineChange(key.includes(':query-cache:'));
		return;
	}
	await new Promise<void>((resolve) => {
		let transaction: IDBTransaction;
		try {
			transaction = writeOfflineTransaction(database, durability);
		} catch {
			resetPooledDb(database);
			resolve();
			return;
		}
		transaction.objectStore(OFFLINE_STORE_NAME).delete(key);
		transaction.oncomplete = () => {
			notifyOfflineChange(key.includes(':query-cache:'));
			resolve();
		};
		transaction.onerror = () => resolve();
		transaction.onabort = transaction.onerror;
	}).catch(() => undefined);
}
