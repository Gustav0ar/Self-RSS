import {
	createContext,
	type Dispatch,
	type ReactNode,
	type SetStateAction,
	useCallback,
	useContext,
	useMemo,
	useRef,
	useState,
} from 'react';

interface FeedScopeState {
	selectedFeedId?: string;
	selectedCategoryId?: string;
}

interface FeedSyncState {
	syncingFeedId: string | null;
	feedSyncError: string | null;
}

interface AppStateActions {
	setSelectedFeedId: (feedId?: string) => void;
	setSelectedCategoryId: (categoryId?: string) => void;
	setSelectedArticleId: (articleId: string | null) => void;
	setSyncingFeedId: Dispatch<SetStateAction<string | null>>;
	setFeedSyncError: Dispatch<SetStateAction<string | null>>;
	applySelection: (selection: {
		feedId?: string;
		categoryId?: string;
		articleId: string | null;
	}) => void;
	selectAllFeeds: () => void;
	selectFeed: (feedId: string) => void;
	selectCategory: (categoryId: string) => void;
}

interface AppStateValue extends FeedScopeState, FeedSyncState, AppStateActions {
	selectedArticleId: string | null;
}

const FeedScopeContext = createContext<FeedScopeState | null>(null);
const FeedSyncContext = createContext<FeedSyncState | null>(null);
const AppStateActionsContext = createContext<AppStateActions | null>(null);
const AppStateContext = createContext<AppStateValue | null>(null);

export function AppStateProvider({
	children,
	resetKey,
}: {
	children: ReactNode;
	resetKey?: string;
}) {
	return <AppStateStore key={resetKey ?? 'default'}>{children}</AppStateStore>;
}

function AppStateStore({ children }: { children: ReactNode }) {
	const [selectedFeedId, setSelectedFeedId] = useState<string | undefined>();
	const [selectedCategoryId, setSelectedCategoryId] = useState<string | undefined>();
	const [selectedArticleId, setSelectedArticleId] = useState<string | null>(null);
	const [syncingFeedId, setSyncingFeedId] = useState<string | null>(null);
	const [feedSyncError, setFeedSyncError] = useState<string | null>(null);
	const scopeRef = useRef<{ feedId?: string; categoryId?: string }>({});
	scopeRef.current = { feedId: selectedFeedId, categoryId: selectedCategoryId };

	const applySelection = useCallback(
		({
			feedId,
			categoryId,
			articleId,
		}: {
			feedId?: string;
			categoryId?: string;
			articleId: string | null;
		}) => {
			const nextFeedId = feedId;
			const nextCategoryId = feedId ? undefined : categoryId;
			const contextChanged =
				scopeRef.current.feedId !== nextFeedId || scopeRef.current.categoryId !== nextCategoryId;
			scopeRef.current = { feedId: nextFeedId, categoryId: nextCategoryId };

			setSelectedFeedId(nextFeedId);
			setSelectedCategoryId(nextCategoryId);
			setSelectedArticleId(articleId);

			if (contextChanged) {
				setFeedSyncError(null);
				if (!nextFeedId) {
					setSyncingFeedId(null);
				}
			}
		},
		[],
	);

	const selectAllFeeds = useCallback(() => {
		applySelection({ articleId: null });
		setSyncingFeedId(null);
	}, [applySelection]);

	const selectFeed = useCallback(
		(feedId: string) => {
			applySelection({ feedId, articleId: null });
		},
		[applySelection],
	);

	const selectCategory = useCallback(
		(categoryId: string) => {
			applySelection({ categoryId, articleId: null });
			setSyncingFeedId(null);
		},
		[applySelection],
	);

	const scopeValue = useMemo<FeedScopeState>(
		() => ({ selectedFeedId, selectedCategoryId }),
		[selectedFeedId, selectedCategoryId],
	);
	const syncValue = useMemo<FeedSyncState>(
		() => ({ syncingFeedId, feedSyncError }),
		[syncingFeedId, feedSyncError],
	);
	const actionsValue = useMemo<AppStateActions>(
		() => ({
			setSelectedFeedId,
			setSelectedCategoryId,
			setSelectedArticleId,
			setSyncingFeedId,
			setFeedSyncError,
			applySelection,
			selectAllFeeds,
			selectFeed,
			selectCategory,
		}),
		[applySelection, selectAllFeeds, selectCategory, selectFeed],
	);
	const value = useMemo<AppStateValue>(
		() => ({
			...scopeValue,
			...syncValue,
			...actionsValue,
			selectedArticleId,
		}),
		[actionsValue, scopeValue, selectedArticleId, syncValue],
	);

	return (
		<AppStateActionsContext.Provider value={actionsValue}>
			<FeedScopeContext.Provider value={scopeValue}>
				<FeedSyncContext.Provider value={syncValue}>
					<AppStateContext.Provider value={value}>{children}</AppStateContext.Provider>
				</FeedSyncContext.Provider>
			</FeedScopeContext.Provider>
		</AppStateActionsContext.Provider>
	);
}

/** Subscribe only to feed/category scope changes (skips article selection updates). */
export function useFeedScopeState(): FeedScopeState {
	const context = useContext(FeedScopeContext);
	if (!context) throw new Error('useFeedScopeState must be used within AppStateProvider');
	return context;
}

/** Subscribe only to feed sync state/error changes. */
export function useFeedSyncState(): FeedSyncState {
	const context = useContext(FeedSyncContext);
	if (!context) throw new Error('useFeedSyncState must be used within AppStateProvider');
	return context;
}

/** Referentially stable app state mutators that never trigger consumer re-renders. */
export function useAppStateActions(): AppStateActions {
	const context = useContext(AppStateActionsContext);
	if (!context) throw new Error('useAppStateActions must be used within AppStateProvider');
	return context;
}

export function useAppState() {
	const context = useContext(AppStateContext);
	if (!context) throw new Error('useAppState must be used within AppStateProvider');
	return context;
}
