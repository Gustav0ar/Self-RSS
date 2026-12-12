import { readStoredValue } from './offline-idb';

export interface OfflineSnapshot {
	pendingCount: number;
	storageAvailable: boolean;
	syncing: boolean;
	rejectedCount: number;
	articleIds: ReadonlySet<string>;
}

/** Read both records in one transaction; memory fallbacks cannot promise offline text. */
export function readOfflineRecords(
	database: IDBDatabase,
	cacheKey: string | null,
	outboxKey: string,
	closeOnFinish = true,
) {
	return new Promise<{ cache: unknown; outbox: unknown } | null>((resolve) => {
		const finish = (value: { cache: unknown; outbox: unknown } | null) => {
			if (closeOnFinish) database.close();
			resolve(value);
		};
		try {
			const transaction = database.transaction('state', 'readonly');
			const store = transaction.objectStore('state');
			let cache: unknown;
			if (cacheKey)
				readStoredValue(store, cacheKey, (value) => {
					cache = value;
				});
			const outbox = store.get(outboxKey);
			transaction.oncomplete = () => finish({ cache, outbox: outbox.result });
			transaction.onerror = () => finish(null);
			transaction.onabort = () => finish(null);
		} catch {
			finish(null);
		}
	});
}
