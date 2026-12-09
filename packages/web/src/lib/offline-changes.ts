const listeners = new Set<(cacheChanged: boolean) => void>();
const crossTabListeners = new Set<() => void>();
let channel: BroadcastChannel | null = null;
const rejectedCounts = new Map<string, number>();

/** Subscribe to storage notifications originating from other tabs. */
export function onCrossTabOfflineChange(listener: () => void) {
	crossTabListeners.add(listener);
	return () => {
		crossTabListeners.delete(listener);
	};
}

export function offlineRejectionCount(userId: string) {
	return rejectedCounts.get(userId) ?? 0;
}

export function reportOfflineRejection(userId: string) {
	rejectedCounts.set(userId, offlineRejectionCount(userId) + 1);
	for (const listener of listeners) listener(false);
	channel?.postMessage({ kind: 'rejected', userId });
}

export function dismissOfflineRejections(userId: string) {
	rejectedCounts.delete(userId);
	for (const listener of listeners) listener(false);
	channel?.postMessage({ kind: 'dismissed', userId });
}

/** Notify readers after a storage transaction settles, including other open tabs. */
export function notifyOfflineChange(cacheChanged = true) {
	for (const listener of listeners) listener(cacheChanged);
	channel?.postMessage(cacheChanged);
}

export function subscribeOfflineChanges(listener: (cacheChanged: boolean) => void) {
	listeners.add(listener);
	if (!channel && typeof BroadcastChannel !== 'undefined') {
		channel = new BroadcastChannel('self-feed-offline-status');
		channel.onmessage = (event: MessageEvent<unknown>) => {
			const data = event.data;
			if (
				data &&
				typeof data === 'object' &&
				'userId' in data &&
				typeof data.userId === 'string' &&
				'kind' in data
			) {
				if (data.kind === 'rejected')
					rejectedCounts.set(data.userId, offlineRejectionCount(data.userId) + 1);
				else if (data.kind === 'dismissed') rejectedCounts.delete(data.userId);
				else return;
			} else if (typeof data !== 'boolean') return;
			for (const listener of crossTabListeners) listener();
			for (const notify of listeners) notify(data === true);
		};
	}
	return () => {
		listeners.delete(listener);
		if (listeners.size === 0) {
			channel?.close();
			channel = null;
		}
	};
}
