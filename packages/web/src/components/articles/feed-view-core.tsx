import type { ReadingHistoryEntry, SortOrder } from '@self-feed/shared';
import type { ReactNode, RefObject } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArticleList } from '@/components/articles/article-list';
import { ExternalShortcutStatus } from '@/components/articles/external-shortcut-status';
import { FeedHealthBanner } from '@/components/articles/feed-health-banner';
import { FeedListHeader } from '@/components/articles/feed-list-header';
import { FeedListToolbar } from '@/components/articles/feed-list-toolbar';
import { FeedQueryState } from '@/components/articles/feed-query-state';
import { FeedRefreshStatusBanner } from '@/components/articles/feed-refresh-status-banner';
import { FeedEmptyAction } from '@/components/articles/feed-toolbar-button';
import {
	buildFeedViewModel,
	dedupeArticlePages,
	resolveEffectiveArticleId,
} from '@/components/articles/feed-view-model';
import { MarkAllReadDialog } from '@/components/articles/mark-all-read-dialog';
import type { ReaderArticleSummary } from '@/components/articles/reader-pane';
import { useRetainedReadArticles } from '@/components/articles/use-retained-read-articles';
import {
	findCachedArticleListItem,
	useCategories,
	useInfiniteArticles,
	useMarkRead,
	usePreferences,
	usePrefetchArticle,
	useQueryClient,
	useSearch,
	useSetArticleSaved,
	useUpdatePreferences,
	useWarmNextArticles,
	useWarmVisibleArticles,
} from '@/hooks/queries';
import { GroupedCopies } from '@/hooks/queries/article-hooks';
import { infiniteArticleQueryKey } from '@/hooks/queries/cache-query-helpers';
import { useDebouncedSearchTerm } from '@/hooks/search-queries';
import { useFeedLifecycleActions } from '@/hooks/use-feed-lifecycle-actions';
import { useFeedRefresh } from '@/hooks/use-feed-refresh';
import { useKeyboardNav } from '@/hooks/use-keyboard-nav';
import { useActiveReading, useBackgroundDownloads } from '@/hooks/use-reading-policy';
import { useSilentArticleRefresh } from '@/hooks/use-silent-article-refresh';
import { readingSession } from '@/lib/offline-store';
import {
	normalizeDensityPreference,
	normalizeSortPreference,
	readArticleListPrefHint,
} from '@/lib/preferences';
import { filterStories, groupStories } from '@/lib/reading';
import { toSafeExternalUrl } from '@/lib/utils';
import { useFeedSyncState } from '@/providers/app-state';
import { useAuth } from '@/providers/auth';
import { useOfflineArticleIds } from '@/providers/offline-status';
import { OlderRead } from './older-read';
import {
	type BulkReceipt,
	ReadingHistory,
	ReadingTarget,
	recordProgress,
	UndoRead,
} from './reading-history';
import { SavedDownloads } from './saved-downloads';

export interface ReaderSlotProps {
	articleId: string | null;
	articles: ReaderArticleSummary[];
	onSelectArticle: (id: string) => void;
	onManualRead: (id: string, read: boolean) => void;
	manualRead: boolean | undefined;
	focusTargetRef: RefObject<HTMLDivElement | null>;
}

export interface FeedViewProps {
	feedId?: string;
	categoryId?: string;
	savedOnly?: boolean;
	selectedArticleId: string | null;
	fromDeepLink?: boolean;
	searchQuery?: string;
	searchScope?: 'all' | 'category';
	onSelectArticle: (id: string | null) => void;
}

interface FeedViewCoreProps extends FeedViewProps {
	renderReader: (props: ReaderSlotProps) => ReactNode;
	onWarmReaderChunk?: () => void;
}

const EMPTY_CATEGORY_TREE = [] as const;

export function FeedViewCore({
	feedId,
	categoryId,
	savedOnly = false,
	selectedArticleId,
	fromDeepLink = false,
	searchQuery = '',
	searchScope = 'all',
	onSelectArticle,
	renderReader,
	onWarmReaderChunk,
}: FeedViewCoreProps) {
	const [unreadOnlyOverride, setUnreadOnly] = useState<boolean | null>(null);
	const [sortOverride, setSort] = useState<SortOrder | null>(null);
	const [markAllDialogOpen, setMarkAllDialogOpen] = useState(false);
	const [externalShortcutStatus, setExternalShortcutStatus] = useState<string | null>(null);
	const readerFocusRef = useRef<HTMLDivElement | null>(null);
	const qc = useQueryClient();
	const [prefHint] = useState(readArticleListPrefHint);
	const preferencesQuery = usePreferences();
	const { data: prefs } = preferencesQuery;
	const preferencesReady = prefs != null;
	const unreadOnly = unreadOnlyOverride ?? prefs?.hideRead ?? prefHint.hideRead;
	const sort =
		sortOverride ?? (prefs ? normalizeSortPreference(prefs.defaultSort) : prefHint.defaultSort);
	const updatePrefs = useUpdatePreferences();
	const setArticleSaved = useSetArticleSaved();
	const setArticleSavedMutate = setArticleSaved.mutate;
	const { isOffline, user } = useAuth();
	const { feedSyncError } = useFeedSyncState();
	const categoriesQuery = useCategories();
	const { data: categories } = categoriesQuery;
	const categoryTree = categories ?? EMPTY_CATEGORY_TREE;
	const { emptyState, flatFeeds, scopeUnreadCount, selectedFeed, selectedFeedHealth, viewTitle } =
		useMemo(
			() => buildFeedViewModel({ categoryId, categoryTree, feedId, unreadOnly }),
			[categoryId, categoryTree, feedId, unreadOnly],
		);
	const {
		allFeedsRefreshActivity,
		allFeedsSyncStatus,
		isRefreshingAllFeeds,
		isRefreshingFeed,
		isRefreshBlockedByActiveRequest,
		refreshFeed,
	} = useFeedRefresh(categoryId, flatFeeds);
	const isSyncingSelectedFeed = isRefreshingFeed(feedId);
	const isRefreshingCurrentSelection = feedId ? isSyncingSelectedFeed : isRefreshingAllFeeds;
	const background = useBackgroundDownloads(
		preferencesReady ? (prefs.reading?.downloadPolicy ?? 'any') : undefined,
	);
	const prefetchArticleBase = usePrefetchArticle();
	const prefetchArticle = useCallback(
		(id: string) => {
			onWarmReaderChunk?.();
			return prefetchArticleBase(id);
		},
		[onWarmReaderChunk, prefetchArticleBase],
	);
	const warmNextArticles = useWarmNextArticles();
	const warmVisibleArticles = useWarmVisibleArticles();

	const articleQueryParams = { feedId, categoryId, unreadOnly, savedOnly, sort, limit: 30 };
	const hasPrefetchedArticles =
		typeof qc.getQueryState === 'function' &&
		qc.getQueryState(infiniteArticleQueryKey(articleQueryParams)) !== undefined;
	const articlesQuery = useInfiniteArticles(articleQueryParams, {
		enabled: preferencesReady || hasPrefetchedArticles,
	});
	const { data, isFetching, isFetchingNextPage, isLoading, fetchNextPage, hasNextPage } =
		articlesQuery;
	const searchTerm = useDebouncedSearchTerm(searchQuery);
	const { data: searchData } = useSearch(
		searchTerm,
		searchScope === 'category' ? categoryId : undefined,
	);
	useSilentArticleRefresh(articleQueryParams, { enabled: preferencesReady });

	const fetchedArticles = useMemo(() => dedupeArticlePages(data?.pages), [data?.pages]);
	const [onlyDownloads, setOnlyDownloads] = useState(false);
	const downloads = useOfflineArticleIds();
	const offlineFilter = savedOnly && onlyDownloads ? downloads : null;
	const displayedTitle = savedOnly ? 'Saved' : viewTitle;
	const displayedEmptyState = offlineFilter
		? {
				title: 'No matching downloads',
				description: 'Show all saved articles to check pending downloads.',
			}
		: savedOnly && !unreadOnly
			? {
					title: 'No saved articles yet',
					description: 'Save articles from the list or reader to keep them here.',
				}
			: emptyState;
	const {
		error: lifecycleActionError,
		lifecycle: selectedLifecycle,
		isPending: lifecycleActionPending,
		handleSelectCandidate,
		handleCancelReplacement,
	} = useFeedLifecycleActions(selectedFeed);
	const refreshBlocked = selectedLifecycle?.refreshBlocked ?? false;
	const refreshActionBlocked =
		refreshBlocked || (isRefreshBlockedByActiveRequest?.(feedId, categoryId) ?? false);
	const {
		articles: retained,
		resetRetainedReadArticles,
		retainReadArticle,
	} = useRetainedReadArticles({
		categoryId,
		feedId,
		fetchedArticles,
		sort,
		unreadOnly,
	});
	const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
	const toggleSources = useCallback(
		(id: string) =>
			setExpanded((old) => {
				const next = new Set(old);
				if (!next.delete(id)) next.add(id);
				return next;
			}),
		[],
	);
	const reading = useActiveReading(prefs?.reading);
	const [historyTarget, setHistoryTarget] = useState<ReadingHistoryEntry | null>(null);
	const [receipt, setReceipt] = useState<BulkReceipt | null>(null);
	const clearReceipt = useCallback(() => setReceipt(null), []);
	function afterBulk(action?: BulkReceipt) {
		resetRetainedReadArticles();
		if (action?.undoId && action.count) setReceipt(action);
	}
	const isHistory = !!selectedArticleId && selectedArticleId === historyTarget?.id;
	useEffect(() => {
		if (!isHistory) setHistoryTarget(null);
	}, [isHistory]);
	const { articles, sources, copies } = useMemo(() => {
		const queue = offlineFilter ? retained.filter((item) => offlineFilter.has(item.id)) : retained;
		return groupStories(
			filterStories(queue, reading),
			expanded,
			reading?.groupDuplicates,
			reading?.readGroupedCopies,
		);
	}, [retained, reading, expanded, offlineFilter]);
	useEffect(() => {
		if (!articles.length && hasNextPage && !isFetching && !articlesQuery.isFetchNextPageError)
			void fetchNextPage();
	}, [articles.length, hasNextPage, isFetching, articlesQuery.isFetchNextPageError, fetchNextPage]);
	const searchArticles = useMemo(
		() => filterStories(dedupeArticlePages(searchData?.pages), reading),
		[searchData?.pages, reading],
	);
	const markReadMutate = useMarkRead(searchTerm ? undefined : copies).mutate;
	const [manualRead, setManualRead] = useState<{ id: string; read: boolean } | null>(null);
	useEffect(() => {
		if (manualRead && manualRead.id !== selectedArticleId) setManualRead(null);
	}, [manualRead, selectedArticleId]);
	const handleManualRead = useCallback(
		(id: string, read: boolean) => {
			markReadMutate({ articleId: id, read });
			if (id === selectedArticleId) setManualRead({ id, read });
			if (read) recordProgress(qc, readingSession(), id, { fraction: 1, device: 'web' });
		},
		[markReadMutate, qc, selectedArticleId],
	);
	const readingQueue = searchTerm && searchArticles.length > 0 ? searchArticles : articles;
	const prevArticleIdsRef = useRef<string[]>([]);
	const articleIds = useMemo(() => {
		const prev = prevArticleIdsRef.current;
		if (prev.length === readingQueue.length) {
			let same = true;
			for (let i = 0; i < prev.length; i += 1) {
				if (prev[i] !== readingQueue[i]!.id) {
					same = false;
					break;
				}
			}
			if (same) return prev;
		}
		const next = readingQueue.map((a) => a.id);
		prevArticleIdsRef.current = next;
		return next;
	}, [readingQueue]);
	const queueIndexById = useMemo(() => {
		const map = new Map<string, number>();
		for (let i = 0; i < articleIds.length; i += 1) {
			map.set(articleIds[i]!, i);
		}
		return map;
	}, [articleIds]);
	const prevArticleIdsSetRef = useRef<{ ids: string[]; set: Set<string> } | null>(null);
	const articleIdsSet = useMemo(() => {
		const prev = prevArticleIdsSetRef.current;
		if (prev && prev.ids.length === articles.length) {
			let same = true;
			for (let i = 0; i < prev.ids.length; i += 1) {
				if (prev.ids[i] !== articles[i]!.id) {
					same = false;
					break;
				}
			}
			if (same) return prev.set;
		}
		const ids = articles.map((a) => a.id);
		const set = new Set(ids);
		prevArticleIdsSetRef.current = { ids, set };
		return set;
	}, [articles]);
	const articleIsInLoadedList = selectedArticleId ? articleIdsSet.has(selectedArticleId) : false;
	const effectiveArticleId = resolveEffectiveArticleId({
		articleIds: articleIdsSet,
		fromDeepLink: fromDeepLink || isHistory,
		selectedArticleId,
	});
	const loadedUnreadCount = useMemo(
		() => articles.reduce((count, article) => count + (article.isRead ? 0 : 1), 0),
		[articles],
	);
	const density = normalizeDensityPreference(prefs?.density);
	const keyboardShortcutsEnabled = prefs?.keyboardShortcutsEnabled ?? true;
	const handleLoadMore = useCallback(() => void fetchNextPage(), [fetchNextPage]);
	const handleToggleSaved = useCallback(
		(articleId: string, saved: boolean) => setArticleSavedMutate({ articleId, saved }),
		[setArticleSavedMutate],
	);

	useEffect(() => {
		if (!feedId || isLoading || isRefreshingCurrentSelection || feedSyncError) return;
		void refreshFeed(feedId);
	}, [feedId, feedSyncError, isLoading, isRefreshingCurrentSelection, refreshFeed]);

	useEffect(() => {
		if (isLoading) return;
		if (fromDeepLink || isHistory) return;
		if (!selectedArticleId) return;
		if (articleIsInLoadedList) return;
		onSelectArticle(null);
	}, [
		articleIsInLoadedList,
		fromDeepLink,
		isHistory,
		isLoading,
		onSelectArticle,
		selectedArticleId,
	]);

	useEffect(() => {
		// The list already warms visible rows. Only read ahead once a story is selected.
		if (!background || !selectedArticleId || articleIds.length === 0) return;
		const selectedIndex = queueIndexById.get(selectedArticleId) ?? -1;
		warmNextArticles(articleIds.slice(selectedIndex + 1, selectedIndex + 6));
	}, [articleIds, queueIndexById, selectedArticleId, warmNextArticles, background]);

	useEffect(() => {
		if (!unreadOnly || !selectedArticleId) {
			return;
		}
		const selectedIndex = fetchedArticles.findIndex((article) => article.id === selectedArticleId);
		const selectedArticle = selectedIndex >= 0 ? fetchedArticles[selectedIndex] : null;
		if (selectedArticle?.isRead) {
			retainReadArticle(selectedArticle, selectedIndex);
		}
	}, [fetchedArticles, retainReadArticle, selectedArticleId, unreadOnly]);

	const handleSelectArticle = useCallback(
		(id: string) => {
			onWarmReaderChunk?.();
			onSelectArticle(id);
		},
		[onWarmReaderChunk, onSelectArticle],
	);

	const handleRefresh = useCallback(() => {
		if (refreshActionBlocked) return;
		resetRetainedReadArticles();
		void refreshFeed(feedId, feedId ? { force: true } : { force: true, categoryId });
	}, [categoryId, feedId, refreshActionBlocked, refreshFeed, resetRetainedReadArticles]);

	const findActiveArticle = (id: string) => {
		const cached = findCachedArticleListItem(qc, id);
		if (cached) return cached;
		const idx = queueIndexById.get(id);
		return idx !== undefined ? readingQueue[idx] : undefined;
	};

	useKeyboardNav({
		articleIds,
		selectedId: effectiveArticleId,
		onSelect: handleSelectArticle,
		onToggleRead: (id) => {
			const article = findActiveArticle(id);
			if (article) handleManualRead(id, !article.isRead);
		},
		onToggleSaved: (id) => {
			const article = findActiveArticle(id);
			if (article) setArticleSavedMutate({ articleId: id, saved: !article.isSaved });
		},
		onFocusArticle: () => readerFocusRef.current?.focus(),
		onOpenExternal: (id) => {
			const idx = queueIndexById.get(id);
			const canonicalUrl =
				(idx !== undefined ? readingQueue[idx]?.canonicalUrl : undefined) ??
				findCachedArticleListItem(qc, id)?.canonicalUrl;
			const safeUrl = toSafeExternalUrl(canonicalUrl);
			if (safeUrl) {
				window.open(safeUrl, '_blank', 'noopener,noreferrer');
				return;
			}
			setExternalShortcutStatus('The original publisher link is unavailable for this article.');
		},
		onRefresh: () => {
			if (!isRefreshingCurrentSelection) handleRefresh();
		},
		enabled: keyboardShortcutsEnabled,
	});

	const showListLoader =
		isLoading ||
		(isFetching && articles.length === 0) ||
		(isRefreshingCurrentSelection && articles.length === 0);
	const unreadBadgeCount = savedOnly
		? loadedUnreadCount
		: Math.max(scopeUnreadCount, loadedUnreadCount);
	const updatePrefsMutate = updatePrefs.mutate;
	const handleUnreadOnlyToggle = useCallback(() => {
		const nextUnreadOnly = !unreadOnly;
		resetRetainedReadArticles();
		setUnreadOnly(nextUnreadOnly);
		updatePrefsMutate({ hideRead: nextUnreadOnly });
	}, [resetRetainedReadArticles, unreadOnly, updatePrefsMutate]);
	const handleSortToggle = useCallback(() => {
		const nextSort: SortOrder = sort === 'latest' ? 'oldest' : 'latest';
		setSort(nextSort);
		updatePrefsMutate({ defaultSort: nextSort });
	}, [sort, updatePrefsMutate]);
	const emptyAction = useMemo(
		() => (
			<FeedEmptyAction
				unreadOnly={unreadOnly}
				savedOnly={savedOnly}
				refreshDisabled={isRefreshingCurrentSelection || refreshActionBlocked}
				refreshTitle={selectedLifecycle?.refreshGuidance ?? undefined}
				onShowAll={handleUnreadOnlyToggle}
				onRefresh={handleRefresh}
			/>
		),
		[
			handleRefresh,
			handleUnreadOnlyToggle,
			isRefreshingCurrentSelection,
			refreshActionBlocked,
			savedOnly,
			selectedLifecycle?.refreshGuidance,
			unreadOnly,
		],
	);

	const handleOpenMarkAllDialog = useCallback(() => setMarkAllDialogOpen(true), []);
	const handleCloseMarkAllDialog = useCallback(() => setMarkAllDialogOpen(false), []);
	const handleSelectCandidateStable = useCallback(
		(candidateId: string) => void handleSelectCandidate(candidateId),
		[handleSelectCandidate],
	);
	const handleCancelReplacementStable = useCallback(
		() => void handleCancelReplacement(),
		[handleCancelReplacement],
	);

	return (
		<div
			data-article-selected={Boolean(effectiveArticleId)}
			className="reading-layout flex h-full min-h-0 flex-col lg:flex-row"
		>
			<div className="article-list-pane flex min-h-0 w-full shrink-0 flex-col border-b border-border/70 lg:w-[clamp(23rem,28vw,33rem)] lg:border-b-0 lg:border-r">
				<FeedHealthBanner
					appError={lifecycleActionError ?? feedSyncError}
					sourceIssue={selectedFeedHealth}
					feed={selectedFeed}
					onSelectCandidate={handleSelectCandidateStable}
					onCancelReplacement={handleCancelReplacementStable}
					isActionPending={lifecycleActionPending}
				/>
				<ExternalShortcutStatus message={externalShortcutStatus} />
				<div className="panel-divider sticky top-0 z-20 bg-card px-3 pb-2.5 pt-3">
					<FeedListHeader
						title={displayedTitle}
						loadedCount={articles.length}
						unreadCount={unreadBadgeCount}
					/>

					<FeedListToolbar
						unreadOnly={unreadOnly}
						savedOnly={savedOnly}
						sort={sort}
						refreshBlocked={refreshBlocked}
						refreshing={isRefreshingCurrentSelection}
						refreshActionBlocked={refreshActionBlocked}
						markAllReadBlocked={isOffline}
						refreshGuidance={selectedLifecycle?.refreshGuidance ?? undefined}
						onUnreadToggle={handleUnreadOnlyToggle}
						onSortToggle={handleSortToggle}
						onMarkAllRead={handleOpenMarkAllDialog}
						onRefresh={handleRefresh}
					/>

					{receipt && <UndoRead key={receipt.undoId} receipt={receipt} close={clearReceipt} />}
					{user?.id && !savedOnly && !categoryId && !feedId && (
						<ReadingHistory
							userId={user.id}
							reading={reading}
							offline={isOffline}
							selected={selectedArticleId}
							onMarkRead={handleManualRead}
							onOpen={(entry) => {
								setHistoryTarget(entry);
								handleSelectArticle(entry.id);
							}}
						/>
					)}
					{!!reading?.olderDays && !savedOnly && !isOffline && (
						<OlderRead
							key={[feedId, categoryId, reading.olderDays].join(':')}
							days={reading.olderDays}
							feedId={feedId}
							categoryId={categoryId}
							title={displayedTitle}
							onSuccess={afterBulk}
						/>
					)}
					{user?.id && (
						<SavedDownloads
							background={background}
							onlyDownloads={onlyDownloads}
							onFilter={setOnlyDownloads}
							userId={user.id}
							offline={isOffline}
							visible={!!savedOnly}
						/>
					)}
					<FeedRefreshStatusBanner
						feedId={feedId}
						categoryId={categoryId}
						allFeedsRefreshActivity={allFeedsRefreshActivity}
						allFeedsSyncStatus={allFeedsSyncStatus}
						isRefreshingCurrentSelection={isRefreshingCurrentSelection}
					/>
				</div>

				<FeedQueryState
					categories={categoriesQuery}
					preferences={preferencesQuery}
					articles={articlesQuery}
				>
					<ArticleList
						sources={sources}
						expanded={expanded}
						onToggleSources={toggleSources}
						articles={articles}
						selectedId={effectiveArticleId}
						onSelect={handleSelectArticle}
						onToggleSaved={handleToggleSaved}
						savedActionsDisabled={false}
						onPrefetch={background ? prefetchArticle : undefined}
						onVisible={background ? warmVisibleArticles : undefined}
						loading={showListLoader}
						hasMore={hasNextPage}
						onLoadMore={handleLoadMore}
						loadingMore={isFetchingNextPage}
						density={density}
						emptyTitle={displayedEmptyState.title}
						emptyDescription={displayedEmptyState.description}
						emptyAction={emptyAction}
					/>
				</FeedQueryState>
			</div>

			<div className="article-reader-pane min-h-0 flex-1 bg-background/10">
				<GroupedCopies.Provider value={searchTerm ? undefined : copies}>
					<ReadingTarget.Provider value={isHistory ? historyTarget : null}>
						{renderReader({
							articleId: effectiveArticleId,
							articles: readingQueue,
							onSelectArticle: handleSelectArticle,
							onManualRead: handleManualRead,
							manualRead: manualRead?.id === effectiveArticleId ? manualRead.read : undefined,
							focusTargetRef: readerFocusRef,
						})}
					</ReadingTarget.Provider>
				</GroupedCopies.Provider>
			</div>

			{markAllDialogOpen ? (
				<MarkAllReadDialog
					feedId={feedId}
					categoryId={categoryId}
					feedTitle={selectedFeed?.title}
					categoryTitle={categoryId ? displayedTitle : undefined}
					unreadCount={unreadBadgeCount}
					onSuccess={afterBulk}
					onClose={handleCloseMarkAllDialog}
				/>
			) : null}
		</div>
	);
}
