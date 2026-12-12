import { useVirtualizer } from '@tanstack/react-virtual';
import { Bookmark, BookmarkCheck, Circle, CircleDot, Download } from 'lucide-react';
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef } from 'react';
import type { DisplayDensityPreference } from '@/lib/preferences';
import { cn, formatRelativeTime } from '@/lib/utils';
import { useOfflineArticleIds } from '@/providers/offline-status';

interface ArticleListItemData {
	id: string;
	feedId: string;
	feedTitle: string;
	feedFaviconUrl: string | null;
	title: string;
	author: string | null;
	excerpt: string | null;
	heroImageUrl: string | null;
	publishedAt: string | null;
	displayedAt?: string;
	isRead: boolean;
	isSaved: boolean;
}

interface ArticleListProps {
	sources?: ReadonlyMap<string, number>;
	expanded?: ReadonlySet<string>;
	onToggleSources?: (id: string) => void;
	articles: ArticleListItemData[];
	selectedId: string | null;
	onSelect: (id: string) => void;
	onToggleSaved?: (articleId: string, saved: boolean) => void;
	savedActionsDisabled?: boolean;
	onPrefetch?: (id: string) => void;
	onVisible?: (articles: ArticleListItemData[]) => void;
	loading?: boolean;
	hasMore?: boolean;
	onLoadMore?: () => void;
	loadingMore?: boolean;
	density?: DisplayDensityPreference;
	emptyTitle?: string;
	emptyDescription?: string;
	emptyAction?: ReactNode;
}

type OfflineBadgeStatus = 'checking' | 'available' | 'missing';

const ROW_HEIGHT_PX = {
	comfortable: 102,
	compact: 76,
} as const;
const ROW_STYLES = {
	comfortable: { height: `${ROW_HEIGHT_PX.comfortable}px` },
	compact: { height: `${ROW_HEIGHT_PX.compact}px` },
} as const;
const ROW_GAP_PX = 6; // matches `space-y-1.5`
const ROW_OVERSCAN = 5;
const VISIBLE_WARM_DEBOUNCE_MS = 150;
const SKELETON_IDS = Array.from({ length: 8 }, (_, i) => `skeleton-${i}`);

export const ArticleList = memo(function ArticleList({
	sources,
	expanded,
	onToggleSources,
	articles,
	selectedId,
	onSelect,
	onToggleSaved,
	savedActionsDisabled = false,
	onPrefetch,
	onVisible,
	loading,
	hasMore,
	onLoadMore,
	loadingMore,
	density = 'comfortable',
	emptyTitle = 'No articles found',
	emptyDescription,
	emptyAction,
}: ArticleListProps) {
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const lastScrolledSelectedIdRef = useRef<string | null>(null);
	const offlineArticleIds = useOfflineArticleIds();

	const rowHeight = ROW_HEIGHT_PX[density];
	const rowStyle = ROW_STYLES[density];
	const rowSize = rowHeight + ROW_GAP_PX;

	const virtualizer = useVirtualizer({
		count: articles.length,
		getScrollElement: () => scrollRef.current,
		getItemKey: (index) => articles[index]?.id ?? index,
		estimateSize: () => rowSize,
		overscan: ROW_OVERSCAN,
	});
	const prevRowSizeRef = useRef(rowSize);
	useEffect(() => {
		if (prevRowSizeRef.current !== rowSize) {
			prevRowSizeRef.current = rowSize;
			virtualizer.measure();
		}
	}, [rowSize, virtualizer]);

	const maybeLoadMore = useCallback(() => {
		if (!hasMore || !onLoadMore || loadingMore) {
			return;
		}
		onLoadMore();
	}, [hasMore, loadingMore, onLoadMore]);

	const stableSelect = useCallback(
		(event: React.MouseEvent<HTMLButtonElement>) => {
			const id = event.currentTarget.getAttribute('data-article-id');
			if (id) onSelect(id);
		},
		[onSelect],
	);
	const stablePrefetch = useCallback(
		(event: React.FocusEvent<HTMLElement> | React.PointerEvent<HTMLElement>) => {
			if (!onPrefetch) return;
			const id = event.currentTarget.getAttribute('data-article-id');
			if (id) onPrefetch(id);
		},
		[onPrefetch],
	);
	const stableToggleSaved = useCallback(
		(event: React.MouseEvent<HTMLButtonElement>) => {
			if (!onToggleSaved) return;
			const articleId = event.currentTarget.dataset.articleId;
			const saved = event.currentTarget.dataset.saved === 'true';
			if (articleId) onToggleSaved(articleId, !saved);
		},
		[onToggleSaved],
	);

	const virtualItems = virtualizer.getVirtualItems();
	const lastVisibleIndex = virtualItems[virtualItems.length - 1]?.index ?? 0;
	const visibleArticles: ArticleListItemData[] = [];
	let visibleArticlesKey = '';
	for (let i = 0; i < virtualItems.length && visibleArticles.length < 4; i += 1) {
		const idx = virtualItems[i]!.index;
		if (idx >= 0 && idx < articles.length) {
			const article = articles[idx];
			if (article) {
				visibleArticles.push(article);
				visibleArticlesKey = visibleArticlesKey
					? `${visibleArticlesKey}|${article.id}`
					: article.id;
			}
		}
	}
	const visibleArticlesRef = useRef(visibleArticles);
	visibleArticlesRef.current = visibleArticles;
	useEffect(() => {
		if (!onVisible || !visibleArticlesKey) return;
		// Debounce visible-row warming so rapid scrolling skips transient intermediate rows.
		const timer = globalThis.setTimeout(() => {
			onVisible(visibleArticlesRef.current);
		}, VISIBLE_WARM_DEBOUNCE_MS);
		return () => globalThis.clearTimeout(timer);
	}, [onVisible, visibleArticlesKey]);
	useEffect(() => {
		if (!hasMore || loadingMore) return;
		if (articles.length === 0) return;
		const loadMoreIndex = Math.max(0, articles.length - 1 - ROW_OVERSCAN);
		if (lastVisibleIndex >= loadMoreIndex) {
			maybeLoadMore();
		}
	}, [articles.length, hasMore, lastVisibleIndex, loadingMore, maybeLoadMore]);

	// Scroll the selected row into view only when the selection actually changes.
	useEffect(() => {
		if (!selectedId) {
			lastScrolledSelectedIdRef.current = null;
			return;
		}

		const selectedIndex = articles.findIndex((article) => article.id === selectedId);
		if (selectedIndex === -1) {
			return;
		}

		if (lastScrolledSelectedIdRef.current !== selectedId) {
			virtualizer.scrollToIndex(selectedIndex, { align: 'auto' });
			lastScrolledSelectedIdRef.current = selectedId;
		}

		if (articles.length - selectedIndex <= 5) {
			maybeLoadMore();
		}
	}, [articles, maybeLoadMore, selectedId, virtualizer]);

	if (loading && articles.length === 0) {
		return (
			<div className="flex h-full flex-col">
				<div
					ref={scrollRef}
					data-testid="article-list-scroll"
					className="flex-1 overflow-auto px-2.5 pb-2.5"
				>
					<div className="space-y-1.5">
						{SKELETON_IDS.map((id) => (
							<div
								key={id}
								className="skeleton-row"
								style={{ height: `${rowHeight}px` }}
								aria-hidden="true"
							/>
						))}
					</div>
				</div>
			</div>
		);
	}

	if (!loading && articles.length === 0) {
		return (
			<div className="flex h-full items-center justify-center px-6">
				<div className="max-w-sm text-center">
					<p className="text-sm font-medium text-foreground">{emptyTitle}</p>
					{emptyDescription ? (
						<p className="mt-1 text-sm leading-6 text-muted-foreground">{emptyDescription}</p>
					) : null}
					{emptyAction ? <div className="mt-4 flex justify-center">{emptyAction}</div> : null}
				</div>
			</div>
		);
	}

	const totalSize = virtualizer.getTotalSize();
	const hasItems = articles.length > 0;

	return (
		<div className="flex h-full flex-col">
			<div
				ref={scrollRef}
				data-testid="article-list-scroll"
				className="flex-1 overflow-auto px-2.5 pb-2.5"
			>
				<div style={{ height: `${totalSize}px`, position: 'relative', width: '100%' }}>
					{virtualItems.map((virtualRow) => {
						const article = articles[virtualRow.index];
						if (!article) return null;
						const offlineStatus: OfflineBadgeStatus = !offlineArticleIds
							? 'checking'
							: offlineArticleIds.has(article.id)
								? 'available'
								: 'missing';
						return (
							<div
								key={virtualRow.key}
								data-index={virtualRow.index}
								style={{
									position: 'absolute',
									top: 0,
									left: 0,
									width: '100%',
									height: `${rowHeight}px`,
									contain: 'strict',
									transform: `translateY(${virtualRow.start}px)`,
								}}
							>
								<ArticleRow
									sourceCount={sources?.get(article.id)}
									expanded={expanded?.has(article.id)}
									onToggleSources={onToggleSources}
									article={article}
									isSelected={article.id === selectedId}
									offlineStatus={offlineStatus}
									onSelect={stableSelect}
									onPrefetch={onPrefetch ? stablePrefetch : undefined}
									onToggleSaved={onToggleSaved ? stableToggleSaved : undefined}
									savedActionsDisabled={savedActionsDisabled}
									density={density}
									style={rowStyle}
								/>
							</div>
						);
					})}
				</div>
				{hasMore ? (
					<div className="mx-1 mt-2 rounded-xl border border-border/70 bg-background/40 px-3 py-2 text-center text-xs text-muted-foreground">
						{loadingMore ? 'Loading more articles...' : 'Scroll to load more'}
					</div>
				) : hasItems ? (
					<div className="mx-1 mt-2 rounded-xl border border-border/70 bg-background/40 px-3 py-2 text-center text-xs text-muted-foreground">
						You&apos;ve reached the end
					</div>
				) : null}
			</div>
		</div>
	);
});

const OFFLINE_STATUS_LABEL: Record<OfflineBadgeStatus, string> = {
	checking: 'Checking offline text',
	available: 'Text available offline',
	missing: 'Text not downloaded',
};

function ArticleRowImpl({
	sourceCount,
	expanded,
	onToggleSources,
	article,
	isSelected,
	offlineStatus,
	onSelect,
	onPrefetch,
	onToggleSaved,
	savedActionsDisabled,
	density,
	style,
}: {
	sourceCount?: number;
	expanded?: boolean;
	onToggleSources?: (id: string) => void;
	article: ArticleListItemData;
	isSelected: boolean;
	offlineStatus: OfflineBadgeStatus;
	onSelect: (event: React.MouseEvent<HTMLButtonElement>) => void;
	onPrefetch?: (event: React.FocusEvent<HTMLElement> | React.PointerEvent<HTMLElement>) => void;
	onToggleSaved?: (event: React.MouseEvent<HTMLButtonElement>) => void;
	savedActionsDisabled: boolean;
	density: DisplayDensityPreference;
	style?: React.CSSProperties;
}) {
	const timeAgo = useMemo(() => formatRelativeTime(article.publishedAt), [article.publishedAt]);

	return (
		<div
			style={style}
			className={cn(
				'relative flex w-full overflow-hidden border-b border-border text-left hover:bg-accent/45',
				density === 'compact' ? 'gap-2 px-2.5 py-2' : 'gap-2.5 px-3 py-2.5',
				isSelected && 'border-l-2 border-l-primary',
				!isSelected && !article.isRead && 'bg-background',
			)}
		>
			<button
				type="button"
				onClick={onSelect}
				onFocus={onPrefetch}
				onPointerEnter={onPrefetch}
				data-article-id={article.id}
				aria-current={isSelected ? 'true' : undefined}
				className="article-row-btn flex min-w-0 flex-1 gap-2.5 text-left focus-visible:outline-none"
			>
				<div className="mt-1 shrink-0">
					{isSelected ? (
						<CircleDot className="h-3.5 w-3.5 text-primary" />
					) : article.isRead ? (
						<Circle className="h-3 w-3 text-muted-foreground/30" />
					) : (
						<CircleDot className="h-3 w-3 text-primary" />
					)}
				</div>
				<div className="min-w-0 flex-1">
					<div className="flex items-center gap-2 text-xs text-muted-foreground">
						{article.feedFaviconUrl ? (
							<img
								src={article.feedFaviconUrl}
								alt=""
								className="h-4 w-4 rounded-sm"
								loading="lazy"
								decoding="async"
								referrerPolicy="no-referrer"
							/>
						) : null}
						<span className="truncate">{article.feedTitle}</span>
						{timeAgo ? (
							<>
								<span>·</span>
								<span className="shrink-0">{timeAgo}</span>
							</>
						) : null}
					</div>
					<p
						className={cn(
							'mt-1 text-sm',
							density === 'compact'
								? 'line-clamp-1 break-words leading-5'
								: 'line-clamp-2 break-words leading-5',
							isSelected
								? 'font-semibold text-foreground'
								: !article.isRead
									? 'font-semibold text-foreground'
									: 'font-medium text-foreground/82',
						)}
					>
						{article.title}
					</p>
					<span className="mt-1 flex items-center gap-1 text-xs leading-4 text-muted-foreground">
						<Download aria-hidden="true" className="h-3 w-3 shrink-0" />
						{OFFLINE_STATUS_LABEL[offlineStatus]}
					</span>
				</div>
			</button>
			{sourceCount && (
				<button
					type="button"
					className="shrink-0 text-xs text-primary"
					aria-expanded={expanded}
					aria-label={`${expanded ? 'Collapse' : 'Show'} ${sourceCount} sources for ${article.title}`}
					onClick={() => onToggleSources?.(article.id)}
				>
					{sourceCount} sources
				</button>
			)}
			<button
				type="button"
				onClick={onToggleSaved}
				data-article-id={article.id}
				data-saved={String(article.isSaved)}
				disabled={savedActionsDisabled || !onToggleSaved}
				aria-label={article.isSaved ? 'Remove from saved' : 'Save article'}
				aria-pressed={article.isSaved}
				className={cn(
					'article-row-btn inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-40',
					article.isSaved ? 'text-primary' : 'text-muted-foreground',
				)}
			>
				{article.isSaved ? <BookmarkCheck className="h-4 w-4" /> : <Bookmark className="h-4 w-4" />}
			</button>
		</div>
	);
}

const ArticleRow = memo(ArticleRowImpl, (prev, next) => {
	return (
		prev.sourceCount === next.sourceCount &&
		prev.expanded === next.expanded &&
		prev.onToggleSources === next.onToggleSources &&
		prev.article === next.article &&
		prev.isSelected === next.isSelected &&
		prev.offlineStatus === next.offlineStatus &&
		prev.onSelect === next.onSelect &&
		prev.onPrefetch === next.onPrefetch &&
		prev.onToggleSaved === next.onToggleSaved &&
		prev.savedActionsDisabled === next.savedActionsDisabled &&
		prev.density === next.density &&
		prev.style?.height === next.style?.height
	);
});
