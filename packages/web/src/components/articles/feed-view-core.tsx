import type { SortOrder } from '@self-feed/shared';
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
import { infiniteArticleQueryKey } from '@/hooks/queries/cache-query-helpers';
import { useDebouncedSearchTerm } from '@/hooks/search-queries';
import { useFeedLifecycleActions } from '@/hooks/use-feed-lifecycle-actions';
import { useFeedRefresh } from '@/hooks/use-feed-refresh';
import { useKeyboardNav } from '@/hooks/use-keyboard-nav';
import { useSilentArticleRefresh } from '@/hooks/use-silent-article-refresh';
import {
	normalizeAutoMarkReadPreference,
	normalizeDensityPreference,
	normalizeSortPreference,
	readArticleListPrefHint,
} from '@/lib/preferences';
import { toSafeExternalUrl } from '@/lib/utils';
import { useFeedSyncState } from '@/providers/app-state';
import { useAuth } from '@/providers/auth';

export interface ReaderSlotProps {
	articleId: string | null;
	articles: ReaderArticleSummary[];
	onSelectArticle: (id: string) => void;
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
	const { isOffline } = useAuth();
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

	const markRead = useMarkRead();
	const markReadMutate = markRead.mutate;
	const fetchedArticles = useMemo(() => dedupeArticlePages(data?.pages), [data?.pages]);
	const displayedTitle = savedOnly ? 'Saved' : viewTitle;
	const displayedEmptyState =
		savedOnly && !unreadOnly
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
	const { articles, resetRetainedReadArticles, retainReadArticle } = useRetainedReadArticles({
		categoryId,
		feedId,
		fetchedArticles,
		sort,
		unreadOnly,
	});
	const searchArticles = useMemo(() => dedupeArticlePages(searchData?.pages), [searchData?.pages]);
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
		fromDeepLink,
		selectedArticleId,
	});
	const loadedUnreadCount = useMemo(
		() => articles.reduce((count, article) => count + (article.isRead ? 0 : 1), 0),
		[articles],
	);
	const density = normalizeDensityPreference(prefs?.density);
	const keyboardShortcutsEnabled = prefs?.keyboardShortcutsEnabled ?? true;
	const autoMarkReadMode = normalizeAutoMarkReadPreference(prefs?.autoMarkReadMode);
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
		if (fromDeepLink) return;
		if (!selectedArticleId) return;
		if (articleIsInLoadedList) return;
		onSelectArticle(null);
	}, [articleIsInLoadedList, fromDeepLink, isLoading, onSelectArticle, selectedArticleId]);

	useEffect(() => {
		if (articleIds.length === 0) {
			return;
		}
		const selectedIndex = selectedArticleId ? (queueIndexById.get(selectedArticleId) ?? -1) : -1;
		const idsToWarm =
			selectedIndex >= 0
				? articleIds.slice(selectedIndex + 1, selectedIndex + 6)
				: articleIds.slice(0, 5);
		if (selectedArticleId) {
			warmNextArticles(idsToWarm);
			return;
		}
		// Defer speculative detail warming on initial unselected list paint so first-screen boot stays fast.
		const timer = globalThis.setTimeout(() => warmNextArticles(idsToWarm), 400);
		return () => globalThis.clearTimeout(timer);
	}, [articleIds, queueIndexById, selectedArticleId, warmNextArticles]);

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

	const selectionCtx = {
		autoMarkReadMode,
		selectedArticleId,
		readingQueue,
		queueIndexById,
		retainReadArticle,
		markReadMutate,
		onSelectArticle,
		onWarmReaderChunk,
	};
	const selectionRef = useRef(selectionCtx);
	selectionRef.current = selectionCtx;

	const handleSelectArticle = useCallback((id: string) => {
		const ctx = selectionRef.current;
		ctx.onWarmReaderChunk?.();
		if (ctx.autoMarkReadMode === 'on_navigate' && ctx.selectedArticleId !== id) {
			const idx = ctx.queueIndexById.get(id) ?? -1;
			const nextArticle = idx >= 0 ? ctx.readingQueue[idx] : null;
			if (nextArticle && !nextArticle.isRead) {
				ctx.retainReadArticle(nextArticle, idx);
				ctx.markReadMutate({ articleId: nextArticle.id, read: true });
			}
		}
		ctx.onSelectArticle(id);
	}, []);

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
			if (article) markReadMutate({ articleId: id, read: !article.isRead });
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
						articles={articles}
						selectedId={effectiveArticleId}
						onSelect={handleSelectArticle}
						onToggleSaved={handleToggleSaved}
						savedActionsDisabled={false}
						onPrefetch={prefetchArticle}
						onVisible={warmVisibleArticles}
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
				{renderReader({
					articleId: effectiveArticleId,
					articles: readingQueue,
					onSelectArticle: handleSelectArticle,
					focusTargetRef: readerFocusRef,
				})}
			</div>

			{markAllDialogOpen ? (
				<MarkAllReadDialog
					feedId={feedId}
					categoryId={categoryId}
					feedTitle={selectedFeed?.title}
					categoryTitle={categoryId ? displayedTitle : undefined}
					unreadCount={unreadBadgeCount}
					onSuccess={resetRetainedReadArticles}
					onClose={handleCloseMarkAllDialog}
				/>
			) : null}
		</div>
	);
}
