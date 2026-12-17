import { useQueryClient } from '@tanstack/react-query';
import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react';
import { applyArticleReadState, applyArticleSavedState } from '@/hooks/queries/cache-utils';
import { dismissOfflineRejections, subscribeOfflineChanges } from '@/lib/offline-changes';
import { flushArticleOpens } from '@/lib/offline-opens';
import type { OfflineSnapshot } from '@/lib/offline-snapshot';
import {
	flushOfflineArticleMutations,
	hasPendingArticleStateMutation,
	readOfflineSnapshot,
} from '@/lib/offline-store';

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
	if (a === b) return true;
	if (a.size !== b.size) return false;
	for (const id of a) {
		if (!b.has(id)) return false;
	}
	return true;
}

function snapshotsEqual(a: OfflineSnapshot | null, b: OfflineSnapshot): boolean {
	if (!a) return false;
	return (
		a.pendingCount === b.pendingCount &&
		a.storageAvailable === b.storageAvailable &&
		a.syncing === b.syncing &&
		a.rejectedCount === b.rejectedCount &&
		setsEqual(a.articleIds, b.articleIds)
	);
}

const OfflineStatusContext = createContext<{
	snapshot: OfflineSnapshot | null;
	online: boolean;
	sessionOffline: boolean;
	retrying: boolean;
	retry: () => Promise<void>;
	dismissRejections: () => void;
}>({
	snapshot: null,
	online: true,
	sessionOffline: false,
	retrying: false,
	retry: async () => {},
	dismissRejections: () => {},
});

/** Separate context so per-row OfflineTextStatus does not re-render when sync/outbox counters change. */
const OfflineArticleIdsContext = createContext<ReadonlySet<string> | null>(null);

export function OfflineStatusProvider({
	userId,
	sessionOffline = false,
	children,
}: {
	userId: string | null;
	sessionOffline?: boolean;
	children: ReactNode;
}) {
	const queryClient = useQueryClient();
	const [snapshot, setSnapshot] = useState<OfflineSnapshot | null>(null);
	const [articleIds, setArticleIds] = useState<ReadonlySet<string> | null>(null);
	const [online, setOnline] = useState(() => navigator.onLine);
	const [retrying, setRetrying] = useState(false);
	const currentUser = useRef(userId);

	useEffect(() => {
		currentUser.current = userId;
		let disposed = false;
		let refreshing = false;
		let requested = false;
		let refreshScheduled = false;
		let syncingRevealTimer: ReturnType<typeof setTimeout> | null = null;
		let syncingRevealReady = false;
		let cacheDirty = true;
		let previous: OfflineSnapshot | null = null;
		const clearSyncingRevealTimer = () => {
			if (syncingRevealTimer !== null) {
				clearTimeout(syncingRevealTimer);
				syncingRevealTimer = null;
			}
			syncingRevealReady = false;
		};
		async function runRefresh() {
			refreshScheduled = false;
			if (disposed || !userId || refreshing) return;
			refreshing = true;
			while (requested && !disposed) {
				requested = false;
				const cachedArticles =
					!cacheDirty && previous?.storageAvailable ? previous.articleIds : undefined;
				cacheDirty = false;
				const next = await readOfflineSnapshot(userId, cachedArticles);
				if (disposed) break;
				const nextIds =
					previous && setsEqual(previous.articleIds, next.articleIds)
						? previous.articleIds
						: next.articleIds;
				const stabilized = nextIds === next.articleIds ? next : { ...next, articleIds: nextIds };
				// Avoid flickering the footer for fast (<150ms) online mutations that start and finish cleanly.
				if (
					!syncingRevealReady &&
					previous &&
					previous.pendingCount === 0 &&
					previous.rejectedCount === stabilized.rejectedCount &&
					previous.storageAvailable === stabilized.storageAvailable &&
					previous.articleIds === stabilized.articleIds &&
					stabilized.syncing &&
					stabilized.pendingCount > 0
				) {
					if (syncingRevealTimer === null) {
						syncingRevealTimer = setTimeout(() => {
							syncingRevealTimer = null;
							syncingRevealReady = true;
							if (!disposed) refresh(false);
						}, 150);
					}
					continue;
				}
				clearSyncingRevealTimer();
				if (!snapshotsEqual(previous, stabilized)) {
					previous = stabilized;
					setSnapshot(stabilized);
					setArticleIds((prev) => (prev && setsEqual(prev, nextIds) ? prev : nextIds));
				}
			}
			refreshing = false;
		}
		function refresh(cacheChanged: boolean) {
			setOnline(navigator.onLine);
			cacheDirty ||= cacheChanged;
			requested = true;
			if (!userId || refreshing || refreshScheduled) return;
			refreshScheduled = true;
			queueMicrotask(() => void runRefresh());
		}
		const update = () => {
			refresh(true);
			if (userId && navigator.onLine) void flushArticleOpens().catch(() => undefined);
		};
		const updateOnVisible = () => {
			if (document.visibilityState === 'visible') update();
		};
		const unsubscribe = subscribeOfflineChanges((cacheChanged) => void refresh(cacheChanged));
		window.addEventListener('online', update);
		window.addEventListener('offline', update);
		window.addEventListener('focus', update);
		document.addEventListener('visibilitychange', updateOnVisible);
		update();
		return () => {
			disposed = true;
			clearSyncingRevealTimer();
			currentUser.current = null;
			unsubscribe();
			window.removeEventListener('online', update);
			window.removeEventListener('offline', update);
			window.removeEventListener('focus', update);
			document.removeEventListener('visibilitychange', updateOnVisible);
		};
	}, [userId]);

	const retryingRef = useRef(false);

	const retry = useCallback(async () => {
		if (!userId || !navigator.onLine || retryingRef.current) return;
		retryingRef.current = true;
		setRetrying(true);
		let latestSnapshot: OfflineSnapshot | null = null;
		try {
			void flushArticleOpens().catch(() => undefined);
			const results = await flushOfflineArticleMutations();
			if (currentUser.current !== userId) return;
			for (const result of results) {
				if (result.authoritativeState === undefined) continue;
				const pending = await hasPendingArticleStateMutation(
					result.mutation.articleId,
					result.mutation.kind,
				);
				if (currentUser.current !== userId) return;
				if (pending) continue;
				const apply =
					result.mutation.kind === 'read' ? applyArticleReadState : applyArticleSavedState;
				apply(queryClient, result.mutation.articleId, result.authoritativeState);
			}
			latestSnapshot = await readOfflineSnapshot(userId);
			if (currentUser.current !== userId) return;
			if (
				latestSnapshot.storageAvailable &&
				latestSnapshot.pendingCount === 0 &&
				results.length > 0
			) {
				void queryClient.invalidateQueries();
			}
		} catch {
			// Failed deliveries remain in the outbox, keeping their count and Retry visible.
		} finally {
			retryingRef.current = false;
			if (currentUser.current === userId) {
				const next = latestSnapshot ?? (await readOfflineSnapshot(userId));
				if (currentUser.current === userId) {
					setSnapshot((prev) => (snapshotsEqual(prev, next) ? prev : next));
					setArticleIds((prev) =>
						prev && setsEqual(prev, next.articleIds) ? prev : next.articleIds,
					);
					setRetrying(false);
				}
			}
		}
	}, [queryClient, userId]);

	const dismissRejections = useCallback(() => {
		if (userId) dismissOfflineRejections(userId);
	}, [userId]);

	const value = useMemo(
		() => ({
			snapshot,
			online,
			sessionOffline,
			retrying,
			retry,
			dismissRejections,
		}),
		[dismissRejections, online, retry, retrying, sessionOffline, snapshot],
	);

	return (
		<OfflineStatusContext.Provider value={value}>
			<OfflineArticleIdsContext.Provider value={articleIds}>
				{children}
			</OfflineArticleIdsContext.Provider>
		</OfflineStatusContext.Provider>
	);
}

export function useOfflineStatus() {
	return useContext(OfflineStatusContext);
}

export function useOfflineArticleIds() {
	return useContext(OfflineArticleIdsContext);
}
