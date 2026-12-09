import type { CategoryWithCounts, FeedWithCounts } from '@self-feed/shared';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { SidebarErrorFallback } from '@/components/error-fallbacks';
import { QueryFailure } from '@/components/query-failure';
import {
	useCategories,
	useDeleteCategory,
	useDeleteFeed,
	useExportOpml,
	useReorderCategories,
} from '@/hooks/queries';
import { categoryAncestorIds, flattenCategories, flattenCategoryFeeds } from '@/lib/categories';
import { SidebarBody } from './sidebar-body';
import { type SidebarDialogState, SidebarDialogs } from './sidebar-dialogs';
import { computeCategoryReorderUpdates } from './sidebar-reorder';
import { loadExpandedFromStorage, saveExpandedToStorage } from './sidebar-storage';

interface SidebarProps {
	selectedFeedId?: string;
	selectedCategoryId?: string;
	savedOnly?: boolean;
	onSelectAll: () => void;
	onSelectSaved?: () => void;
	onSelectFeed: (feedId: string) => void;
	onSelectCategory: (categoryId: string) => void;
	/** Drawer mode omits the responsive pane shell. */
	variant?: 'pane' | 'drawer';
}

const EMPTY_CATEGORIES: CategoryWithCounts[] = [];
const NOOP = () => {};

function SidebarContent({
	selectedFeedId,
	selectedCategoryId,
	savedOnly,
	onSelectAll,
	onSelectSaved = NOOP,
	onSelectFeed,
	onSelectCategory,
	variant = 'pane',
}: SidebarProps) {
	const {
		data: categories,
		error: categoriesError,
		isError: categoriesFailed,
		isFetching: categoriesFetching,
		isLoading: categoriesLoading,
		refetch: refetchCategories,
	} = useCategories();
	const categoryTree = categories ?? EMPTY_CATEGORIES;
	const flatCategories = useMemo(() => flattenCategories(categoryTree), [categoryTree]);
	const feeds = useMemo(() => flattenCategoryFeeds(categoryTree), [categoryTree]);
	const deleteCategory = useDeleteCategory();
	const deleteFeed = useDeleteFeed();
	const exportOpml = useExportOpml();
	const reorderCategories = useReorderCategories();
	const [draggingId, setDraggingId] = useState<string | null>(null);
	const [dragOverId, setDragOverId] = useState<string | null>(null);
	const hydratedRef = useRef(false);
	const [expandedCategories, setExpandedCategories] = useState<Set<string>>(() => new Set());
	const [uncategorizedExpanded, setUncategorizedExpanded] = useState(true);
	const [dialogState, setDialogState] = useState<SidebarDialogState>(null);
	const [deleteError, setDeleteError] = useState<string | null>(null);
	const [exportError, setExportError] = useState<string | null>(null);

	// Hydrate expanded-state from localStorage on mount, but only once so
	// later prop-driven expansion is not clobbered.
	useEffect(() => {
		if (hydratedRef.current) return;
		hydratedRef.current = true;
		const stored = loadExpandedFromStorage();
		if (stored) {
			setExpandedCategories(new Set(stored.categories));
			setUncategorizedExpanded(stored.uncategorized);
		}
	}, []);

	// Persist expanded-state. Only write after the first hydrate so we
	// do not immediately overwrite stored values with the initial empty Set.
	useEffect(() => {
		if (!hydratedRef.current) return;
		saveExpandedToStorage(expandedCategories, uncategorizedExpanded);
	}, [expandedCategories, uncategorizedExpanded]);

	const totalUnread = useMemo(
		() => feeds.reduce((sum, feed) => sum + (feed.unreadCount ?? 0), 0),
		[feeds],
	);
	const uncategorizedFeeds = useMemo(() => feeds.filter((feed) => !feed.categoryId), [feeds]);
	const hasCategories = flatCategories.length > 0;

	const categoryFeedMap = useMemo(() => {
		const map = new Map<string, FeedWithCounts[]>();
		const grouped = new Map<string, FeedWithCounts[]>();
		for (const feed of feeds) {
			if (!feed.categoryId) continue;
			const current = grouped.get(feed.categoryId);
			if (current) current.push(feed);
			else grouped.set(feed.categoryId, [feed]);
		}
		for (const category of flatCategories) {
			const group = grouped.get(category.id);
			if (!group) continue;
			// Reuse the category's existing feeds array reference when identical so unchanged CategoryTreeRows skip re-render.
			const direct = category.feeds;
			if (
				direct &&
				direct.length === group.length &&
				direct.every((item, idx) => item === group[idx])
			) {
				map.set(category.id, direct);
			} else {
				map.set(category.id, group);
			}
		}
		for (const [catId, group] of grouped) {
			if (!map.has(catId)) map.set(catId, group);
		}
		return map;
	}, [feeds, flatCategories]);
	const selectedFeedCategoryId = useMemo(
		() => feeds.find((feed) => feed.id === selectedFeedId)?.categoryId,
		[feeds, selectedFeedId],
	);
	const activeCategoryId = selectedCategoryId ?? selectedFeedCategoryId ?? undefined;

	useEffect(() => {
		if (!activeCategoryId) return;
		const categoriesToExpand = categoryAncestorIds(categoryTree, activeCategoryId);
		if (categoriesToExpand.length === 0) {
			categoriesToExpand.push(activeCategoryId);
		}

		setExpandedCategories((prev) => {
			if (categoriesToExpand.every((id) => prev.has(id))) {
				return prev;
			}

			const next = new Set(prev);
			for (const id of categoriesToExpand) {
				next.add(id);
			}
			return next;
		});
	}, [activeCategoryId, categoryTree]);

	const toggleCategory = useCallback((id: string) => {
		setExpandedCategories((prev) => {
			const next = new Set(prev);
			if (next.has(id)) {
				next.delete(id);
			} else {
				next.add(id);
			}
			return next;
		});
	}, []);
	const toggleUncategorized = useCallback(() => setUncategorizedExpanded((prev) => !prev), []);
	const handleDragEnd = useCallback(() => {
		setDraggingId(null);
		setDragOverId(null);
	}, []);
	const handleDragLeave = useCallback((id: string) => {
		setDragOverId((current) => (current === id ? null : current));
	}, []);
	const handleAddFeed = useCallback(
		() => setDialogState({ kind: 'feed-create', defaultCategoryId: selectedCategoryId }),
		[selectedCategoryId],
	);
	const handleAddCategory = useCallback(
		() =>
			setDialogState({
				kind: 'category-create',
				defaultParentCategoryId: selectedCategoryId,
			}),
		[selectedCategoryId],
	);
	const handleImportOpml = useCallback(() => setDialogState({ kind: 'import-opml' }), []);
	const handleEditCategory = useCallback(
		(category: CategoryWithCounts) => setDialogState({ kind: 'category-edit', category }),
		[],
	);
	const handleDeleteCategory = useCallback((category: CategoryWithCounts) => {
		setDeleteError(null);
		setDialogState({ kind: 'delete-category', category });
	}, []);
	const handleEditFeed = useCallback(
		(feed: FeedWithCounts) => setDialogState({ kind: 'feed-edit', feed }),
		[],
	);
	const handleDeleteFeed = useCallback((feed: FeedWithCounts) => {
		setDeleteError(null);
		setDialogState({ kind: 'delete-feed', feed });
	}, []);
	const handleCloseDialog = useCallback(() => {
		setDeleteError(null);
		setDialogState(null);
	}, []);

	const flatCategoriesRef = useRef(flatCategories);
	flatCategoriesRef.current = flatCategories;
	const reorderMutateAsync = reorderCategories.mutateAsync;
	const handleCategoryDrop = useCallback(
		async (sourceId: string, targetId: string | null) => {
			const updates = computeCategoryReorderUpdates(flatCategoriesRef.current, sourceId, targetId);
			if (updates.length === 0) return false;

			try {
				await reorderMutateAsync({ updates });
				return true;
			} catch {
				// Leave the current cache untouched on failure. The next
				// successful server-backed refresh will repaint from the last
				// committed order.
				return false;
			}
		},
		[reorderMutateAsync],
	);

	async function confirmDelete() {
		if (dialogState?.kind !== 'delete-feed' && dialogState?.kind !== 'delete-category') return;

		setDeleteError(null);
		try {
			if (dialogState.kind === 'delete-feed') {
				await deleteFeed.mutateAsync(dialogState.feed.id);
				if (selectedFeedId === dialogState.feed.id) {
					onSelectAll();
				}
			} else {
				await deleteCategory.mutateAsync(dialogState.category.id);
				if (selectedCategoryId === dialogState.category.id) {
					onSelectAll();
				}
			}
			setDialogState(null);
		} catch (error) {
			setDeleteError(error instanceof Error ? error.message : 'Delete failed');
		}
	}

	const feedsCountRef = useRef(feeds.length);
	feedsCountRef.current = feeds.length;
	const exportMutateAsync = exportOpml.mutateAsync;
	const handleExportOpml = useCallback(async () => {
		setExportError(null);

		if (feedsCountRef.current === 0) {
			setExportError('No feeds to export');
			return;
		}

		try {
			const result = await exportMutateAsync();
			const fileUrl = URL.createObjectURL(result.blob);
			const link = document.createElement('a');
			link.href = fileUrl;
			link.download = result.filename ?? 'self-feed-feeds.opml';
			document.body.appendChild(link);
			link.click();
			link.remove();
			URL.revokeObjectURL(fileUrl);
		} catch (error) {
			setExportError(error instanceof Error ? error.message : 'Export failed');
		}
	}, [exportMutateAsync]);
	const handleExportOpmlClick = useCallback(() => {
		void handleExportOpml();
	}, [handleExportOpml]);

	const sidebarBody = (
		<SidebarBody
			totalUnread={totalUnread}
			feeds={feeds}
			hasCategories={hasCategories}
			selectedFeedId={selectedFeedId}
			selectedCategoryId={selectedCategoryId}
			savedOnly={savedOnly}
			categories={categoryTree}
			uncategorizedFeeds={uncategorizedFeeds}
			uncategorizedExpanded={uncategorizedExpanded}
			expandedCategories={expandedCategories}
			categoryFeedMap={categoryFeedMap}
			exportError={exportError}
			onSelectAll={onSelectAll}
			onSelectSaved={onSelectSaved}
			onSelectFeed={onSelectFeed}
			onSelectCategory={onSelectCategory}
			onToggleCategory={toggleCategory}
			onToggleUncategorized={toggleUncategorized}
			onReorderCategory={handleCategoryDrop}
			draggingCategoryId={draggingId}
			dragOverCategoryId={dragOverId}
			onCategoryDragStart={setDraggingId}
			onCategoryDragEnd={handleDragEnd}
			onCategoryDragOver={setDragOverId}
			onCategoryDragLeave={handleDragLeave}
			onAddFeed={handleAddFeed}
			onAddCategory={handleAddCategory}
			onImportOpml={handleImportOpml}
			onExportOpml={handleExportOpmlClick}
			isExporting={exportOpml.isPending}
			onEditCategory={handleEditCategory}
			onDeleteCategory={handleDeleteCategory}
			onEditFeed={handleEditFeed}
			onDeleteFeed={handleDeleteFeed}
		/>
	);
	const body =
		categoriesLoading && !categories ? (
			<div className="flex flex-1 items-center justify-center p-4 text-sm text-muted-foreground">
				Loading feeds...
			</div>
		) : categoriesFailed && !categories ? (
			<div className="flex flex-1 items-center justify-center p-4">
				<QueryFailure
					title="Could not load feeds"
					error={categoriesError}
					onRetry={() => void refetchCategories()}
					isRetrying={categoriesFetching}
					className="w-full"
				/>
			</div>
		) : (
			<>
				{categoriesFailed ? (
					<QueryFailure
						title="Feeds could not be refreshed"
						error={categoriesError}
						description="Showing the last available feed list."
						onRetry={() => void refetchCategories()}
						isRetrying={categoriesFetching}
						compact
						className="mx-3 mt-3"
					/>
				) : null}
				{sidebarBody}
			</>
		);

	return (
		<>
			{variant === 'pane' ? (
				<aside className="hidden w-[18rem] shrink-0 lg:block xl:w-[19.5rem]">
					<div className="surface-card surface-quiet motion-enter flex h-full flex-col overflow-hidden rounded-2xl bg-sidebar">
						{body}
					</div>
				</aside>
			) : (
				<div className="flex h-full min-h-0 flex-col bg-card">{body}</div>
			)}

			<SidebarDialogs
				flatCategories={flatCategories}
				dialogState={dialogState}
				deleteError={deleteError}
				deletePending={deleteFeed.isPending || deleteCategory.isPending}
				onConfirmDelete={confirmDelete}
				onClose={handleCloseDialog}
			/>
		</>
	);
}

export const Sidebar = memo(function Sidebar(props: SidebarProps) {
	return (
		<ErrorBoundary fallback={SidebarErrorFallback}>
			<SidebarContent {...props} />
		</ErrorBoundary>
	);
});
