import type { ArticleListItem } from '@self-feed/shared';
import { defaultReadingSettings } from '@self-feed/shared';
import { CalendarDays, Search as SearchIcon, X } from 'lucide-react';
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { dedupeArticlePages } from '@/components/articles/feed-view-model';
import { QueryFailure } from '@/components/query-failure';
import {
	usePreferences,
	usePrefetchArticle,
	useSearch,
	useUpdatePreferences,
} from '@/hooks/queries';
import { useDebouncedSearchTerm } from '@/hooks/search-queries';
import { useActiveReading } from '@/hooks/use-reading-policy';
import { canUseAppShortcut } from '@/lib/keyboard-shortcuts';
import { filterStories } from '@/lib/reading';
import { formatRelativeTime } from '@/lib/utils';
import type { SearchScope } from '@/routes/article-route-search';

interface SearchBarProps {
	onSelectArticle: (id: string) => void;
	categoryId?: string;
	query?: string;
	scope?: SearchScope;
	/** Optional debounce before syncing controlled query changes to URL/parent state. */
	debounceQuerySyncMs?: number;
	onQueryChange?: (query: string) => void;
	onScopeChange?: (scope: SearchScope) => void;
}

const MAX_RENDERED_RESULTS = 80;

export const SearchBar = memo(function SearchBar({
	onSelectArticle,
	categoryId,
	query: controlledQuery,
	scope: controlledScope,
	debounceQuerySyncMs = 0,
	onQueryChange,
	onScopeChange,
}: SearchBarProps) {
	const [uncontrolledQuery, setUncontrolledQuery] = useState(controlledQuery ?? '');
	const [isOpen, setIsOpen] = useState(false);
	const [activeIndex, setActiveIndex] = useState(-1);
	const [uncontrolledScope, setUncontrolledScope] = useState<SearchScope>('all');
	const listboxId = useId();
	const containerRef = useRef<HTMLDivElement | null>(null);
	const inputRef = useRef<HTMLInputElement | null>(null);
	const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const lastExternalQueryRef = useRef(controlledQuery);
	const useBufferedControlledQuery = debounceQuerySyncMs > 0 && controlledQuery !== undefined;
	const prefetchArticle = usePrefetchArticle();
	const prefs = usePreferences().data;
	const shortcutsEnabled = prefs?.keyboardShortcutsEnabled ?? true;
	const reading = prefs?.reading ?? defaultReadingSettings;
	const activeReading = useActiveReading(reading);
	const saved = reading.savedSearches;

	const update = useUpdatePreferences();
	function toggleSearch(term: string) {
		const savedSearches = saved.includes(term) ? saved.filter((t) => t !== term) : [...saved, term];
		update.mutate({ readingBase: reading, reading: { ...reading, savedSearches } });
	}

	useEffect(() => {
		if (!useBufferedControlledQuery) return;
		if (controlledQuery !== lastExternalQueryRef.current) {
			lastExternalQueryRef.current = controlledQuery;
			if (syncTimerRef.current) {
				clearTimeout(syncTimerRef.current);
				syncTimerRef.current = null;
			}
			setUncontrolledQuery(controlledQuery ?? '');
		}
	}, [controlledQuery, useBufferedControlledQuery]);

	useEffect(() => {
		return () => {
			if (syncTimerRef.current) {
				clearTimeout(syncTimerRef.current);
				syncTimerRef.current = null;
			}
		};
	}, []);

	const query = useBufferedControlledQuery
		? uncontrolledQuery
		: (controlledQuery ?? uncontrolledQuery);
	const term = query.trim();
	const debouncedQuery = useDebouncedSearchTerm(query);
	const scope = controlledScope ?? uncontrolledScope;
	const activeCategoryId = scope === 'category' ? categoryId : undefined;
	const {
		data: results,
		fetchNextPage,
		hasNextPage,
		error,
		isError,
		isFetching,
		isFetchingNextPage,
		isLoading,
		refetch,
	} = useSearch(debouncedQuery, activeCategoryId);

	const updateQuery = useCallback(
		(nextQuery: string, immediate = false) => {
			setUncontrolledQuery(nextQuery);
			if (!onQueryChange) return;
			if (syncTimerRef.current) {
				clearTimeout(syncTimerRef.current);
				syncTimerRef.current = null;
			}
			if (!useBufferedControlledQuery || immediate || nextQuery === '') {
				lastExternalQueryRef.current = nextQuery;
				onQueryChange(nextQuery);
				return;
			}
			syncTimerRef.current = setTimeout(() => {
				syncTimerRef.current = null;
				lastExternalQueryRef.current = nextQuery;
				onQueryChange(nextQuery);
			}, debounceQuerySyncMs);
		},
		[debounceQuerySyncMs, onQueryChange, useBufferedControlledQuery],
	);

	const updateScope = useCallback(
		(nextScope: SearchScope) => {
			setUncontrolledScope(nextScope);
			onScopeChange?.(nextScope);
		},
		[onScopeChange],
	);

	useEffect(() => {
		if (!categoryId && scope === 'category') {
			updateScope('all');
		}
	}, [categoryId, scope, updateScope]);

	// Close the dropdown when clicking outside the search bar.
	useEffect(() => {
		if (!isOpen) return;
		function handlePointer(event: PointerEvent) {
			const container = containerRef.current;
			if (!container) return;
			if (!container.contains(event.target as Node)) {
				setIsOpen(false);
				setActiveIndex(-1);
			}
		}
		document.addEventListener('pointerdown', handlePointer);
		return () => document.removeEventListener('pointerdown', handlePointer);
	}, [isOpen]);

	useEffect(() => {
		if (!shortcutsEnabled) return;
		function handleKey(event: KeyboardEvent) {
			if (event.key !== '/' || !canUseAppShortcut(event)) return;
			event.preventDefault();
			inputRef.current?.focus();
			inputRef.current?.select();
		}
		window.addEventListener('keydown', handleKey);
		return () => window.removeEventListener('keydown', handleKey);
	}, [shortcutsEnabled]);

	const matches = useMemo(
		() => (debouncedQuery ? filterStories(dedupeArticlePages(results?.pages), activeReading) : []),
		[debouncedQuery, results?.pages, activeReading],
	);
	const renderedResults = useMemo(() => matches.slice(0, MAX_RENDERED_RESULTS), [matches]);
	const reachedRenderLimit = matches.length >= MAX_RENDERED_RESULTS;
	const showDropdown = isOpen && query.trim().length >= 2;
	const activeArticle =
		activeIndex >= 0 && activeIndex < renderedResults.length
			? renderedResults[activeIndex]
			: undefined;
	const activeOptionId = activeArticle ? `${listboxId}-option-${activeArticle.id}` : undefined;

	const onInputKeyDown = useCallback(
		(event: React.KeyboardEvent<HTMLInputElement>) => {
			if (!showDropdown) return;
			if (event.key === 'ArrowDown') {
				event.preventDefault();
				setActiveIndex((prev) => {
					if (renderedResults.length === 0) return -1;
					const next = prev + 1;
					return next >= renderedResults.length ? 0 : next;
				});
			} else if (event.key === 'ArrowUp') {
				event.preventDefault();
				setActiveIndex((prev) => {
					if (renderedResults.length === 0) return -1;
					if (prev <= 0) return renderedResults.length - 1;
					return prev - 1;
				});
			} else if (event.key === 'Enter') {
				const target =
					activeIndex >= 0 && activeIndex < renderedResults.length
						? renderedResults[activeIndex]
						: renderedResults[0];
				if (target) {
					event.preventDefault();
					onSelectArticle(target.id);
					setIsOpen(false);
					setActiveIndex(-1);
				}
			} else if (event.key === 'Escape') {
				setIsOpen(false);
				setActiveIndex(-1);
			}
		},
		[activeIndex, onSelectArticle, renderedResults, showDropdown],
	);

	// Reset the highlight when the result set changes so keyboard selection
	// always starts from the top of the current query and scope.
	// biome-ignore lint/correctness/useExhaustiveDependencies: intentional — clears stale highlight state when the query or category scope changes.
	useEffect(() => {
		setActiveIndex(-1);
	}, [debouncedQuery, activeCategoryId]);

	useEffect(() => {
		if (!showDropdown || !activeOptionId) return;
		const element = document.getElementById(activeOptionId);
		if (typeof element?.scrollIntoView === 'function') {
			element.scrollIntoView({ block: 'nearest' });
		}
	}, [activeOptionId, showDropdown]);

	const handleSelectResult = useCallback(
		(id: string) => {
			onSelectArticle(id);
			setIsOpen(false);
			setActiveIndex(-1);
		},
		[onSelectArticle],
	);
	const handleHoverResult = useCallback(
		(index: number, id: string) => {
			setActiveIndex(index);
			void prefetchArticle(id);
		},
		[prefetchArticle],
	);
	const handleFocusResult = useCallback(
		(id: string) => {
			void prefetchArticle(id);
		},
		[prefetchArticle],
	);

	return (
		<div className="relative" ref={containerRef}>
			<div className="relative">
				<SearchIcon className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
				<input
					ref={inputRef}
					type="text"
					value={query}
					onChange={(e) => {
						updateQuery(e.target.value);
						setIsOpen(true);
					}}
					onFocus={() => setIsOpen(true)}
					onKeyDown={onInputKeyDown}
					placeholder="Search articles..."
					aria-label="Search articles"
					aria-autocomplete="list"
					role="combobox"
					aria-expanded={showDropdown}
					aria-controls={showDropdown ? listboxId : undefined}
					aria-activedescendant={showDropdown ? activeOptionId : undefined}
					className="input-surface h-9 w-full rounded-full py-2 pl-10 pr-10 text-sm outline-none"
				/>
				{query ? (
					<button
						type="button"
						onClick={() => {
							updateQuery('', true);
							inputRef.current?.focus();
							setIsOpen(false);
							setActiveIndex(-1);
						}}
						className="absolute right-3 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
						aria-label="Clear search"
					>
						<X className="h-4 w-4" />
					</button>
				) : null}
			</div>

			{isOpen && !term && saved.length > 0 && (
				<div className="absolute top-full z-50 mt-2 max-h-[60vh] w-full overflow-y-auto border border-border bg-background p-3">
					<h3 className="py-2 text-sm font-semibold">Saved searches</h3>
					{saved.map((text) => (
						<div key={text} className="flex items-center gap-2 border-t border-border">
							<button
								type="button"
								className="min-w-0 flex-1 truncate py-3 text-left"
								onClick={() => {
									updateQuery(text, true);
									inputRef.current?.focus();
								}}
							>
								{text}
							</button>
							<button
								type="button"
								aria-label={`Remove saved search ${text}`}
								disabled={update.isPending}
								onClick={() => toggleSearch(text)}
							>
								<X className="size-4" />
							</button>
						</div>
					))}
				</div>
			)}
			{showDropdown ? (
				<div className="surface-card motion-enter absolute left-1/2 top-full z-50 mt-3 max-h-[32rem] w-[min(56rem,calc(100vw-1rem))] -translate-x-1/2 overflow-auto rounded-[1.5rem] p-2 shadow-2xl sm:w-[min(56rem,calc(100vw-2rem))] lg:left-0 lg:w-[min(56rem,calc(100vw-20rem))] lg:translate-x-0 xl:w-[56rem]">
					<div className="mb-2 flex items-center justify-between gap-3 px-3 pt-2">
						<div className="text-[11px] font-medium uppercase tracking-[0.22em] text-muted-foreground">
							Results
						</div>
						{term.length >= 2 && term.length <= 100 && (
							<button
								type="button"
								className="text-sm text-primary"
								disabled={update.isPending || (!saved.includes(term) && saved.length >= 100)}
								onClick={() => toggleSearch(term)}
							>
								{saved.includes(term) ? 'Remove saved search' : 'Save search'}
							</button>
						)}
						{update.isError && <span role="alert">Could not update saved searches.</span>}
						{categoryId ? (
							<div className="surface-muted inline-flex rounded-full p-0.5 text-[11px]">
								<button
									type="button"
									onClick={() => updateScope('all')}
									aria-pressed={scope === 'all'}
									className={`rounded-full px-2.5 py-1 ${scope === 'all' ? 'bg-background text-foreground' : 'text-muted-foreground'}`}
								>
									All
								</button>
								<button
									type="button"
									onClick={() => updateScope('category')}
									aria-pressed={scope === 'category'}
									className={`rounded-full px-2.5 py-1 ${scope === 'category' ? 'bg-background text-foreground' : 'text-muted-foreground'}`}
								>
									Current
								</button>
							</div>
						) : null}
					</div>
					{isError ? (
						<QueryFailure
							title={renderedResults.length > 0 ? 'Search could not be refreshed' : 'Search failed'}
							error={error}
							description={
								renderedResults.length > 0
									? 'Showing the last available results. Try refreshing them again.'
									: 'Articles could not be searched. Try again.'
							}
							onRetry={() => void refetch()}
							isRetrying={isFetching}
							compact
							className="mx-2 mb-2"
						/>
					) : null}
					<div
						id={listboxId}
						{...(renderedResults.length > 0
							? { role: 'listbox', 'aria-label': 'Search results' }
							: {})}
					>
						{(!debouncedQuery || isLoading) && renderedResults.length === 0 ? (
							<div className="px-4 py-4 text-sm text-muted-foreground" role="status">
								Searching...
							</div>
						) : isError && renderedResults.length === 0 ? null : renderedResults.length === 0 ? (
							<div className="px-4 py-4 text-sm text-muted-foreground" role="status">
								No results found
							</div>
						) : (
							renderedResults.map((article, index) => (
								<SearchResultRow
									key={article.id}
									article={article}
									index={index}
									listboxId={listboxId}
									isActive={index === activeIndex}
									onSelect={handleSelectResult}
									onHover={handleHoverResult}
									onFocusItem={handleFocusResult}
								/>
							))
						)}
					</div>
					{hasNextPage && !reachedRenderLimit ? (
						<button
							type="button"
							onClick={() => fetchNextPage()}
							disabled={isFetchingNextPage}
							className="mt-1 w-full rounded-2xl px-4 py-3 text-sm font-medium text-primary hover:bg-accent disabled:text-muted-foreground"
						>
							{isFetchingNextPage ? 'Loading more...' : 'Load more results'}
						</button>
					) : null}
					{hasNextPage && reachedRenderLimit ? (
						<div className="mt-1 rounded-2xl px-4 py-3 text-center text-xs text-muted-foreground">
							Showing the first {MAX_RENDERED_RESULTS} results. Refine the search to narrow them.
						</div>
					) : null}
					<div className="mt-1 flex items-center justify-between gap-2 border-t border-border/60 px-3 py-2 text-[11px] text-muted-foreground">
						<span className="inline-flex items-center gap-1">
							<kbd className="rounded-md border border-border bg-background/70 px-1.5 font-mono text-[10px]">
								↑
							</kbd>
							<kbd className="rounded-md border border-border bg-background/70 px-1.5 font-mono text-[10px]">
								↓
							</kbd>
							navigate
						</span>
						<span className="inline-flex items-center gap-1">
							<kbd className="rounded-md border border-border bg-background/70 px-1.5 font-mono text-[10px]">
								↵
							</kbd>
							open
						</span>
						<span className="inline-flex items-center gap-1">
							<kbd className="rounded-md border border-border bg-background/70 px-1.5 font-mono text-[10px]">
								esc
							</kbd>
							close
						</span>
					</div>
				</div>
			) : null}
		</div>
	);
});

const SearchResultRow = memo(function SearchResultRow({
	article,
	index,
	listboxId,
	isActive,
	onSelect,
	onHover,
	onFocusItem,
}: {
	article: ArticleListItem;
	index: number;
	listboxId: string;
	isActive: boolean;
	onSelect: (id: string) => void;
	onHover: (index: number, id: string) => void;
	onFocusItem: (id: string) => void;
}) {
	const timeAgo = useMemo(() => formatRelativeTime(article.displayedAt), [article.displayedAt]);
	return (
		<button
			id={`${listboxId}-option-${article.id}`}
			type="button"
			role="option"
			aria-selected={isActive}
			onClick={() => onSelect(article.id)}
			onMouseEnter={() => onHover(index, article.id)}
			onFocus={() => onFocusItem(article.id)}
			className={`grid w-full gap-3 rounded-2xl px-4 py-4 text-left hover:bg-accent sm:px-5 md:grid-cols-[1fr_auto] ${
				isActive ? 'bg-accent' : ''
			}`}
		>
			<div className="min-w-0">
				<div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
					<span className="font-medium text-foreground/80">{article.feedTitle}</span>
					<span className="hidden text-muted-foreground/70 sm:inline">•</span>
					{timeAgo ? (
						<span className="inline-flex items-center gap-1">
							<CalendarDays className="h-3.5 w-3.5" />
							{timeAgo}
						</span>
					) : null}
				</div>
				<div className="mt-1 line-clamp-2 text-sm font-semibold leading-6 text-foreground sm:text-[0.95rem]">
					{article.title}
				</div>
				{article.excerpt ? (
					<p className="mt-2 line-clamp-4 text-sm leading-6 text-muted-foreground sm:line-clamp-3">
						{article.excerpt}
					</p>
				) : null}
			</div>
			{article.heroImageUrl ? (
				<img
					src={article.heroImageUrl}
					alt=""
					loading="lazy"
					decoding="async"
					referrerPolicy="no-referrer"
					className="hidden h-24 w-36 rounded-2xl object-cover md:block"
				/>
			) : null}
		</button>
	);
});
