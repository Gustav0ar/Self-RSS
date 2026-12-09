import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FeedView } from '../../src/components/articles/feed-view';

const onSelectArticle = vi.fn();
let searchResult: { data?: { pages: Array<{ data: unknown[] }> } } = { data: undefined };
const searchTerm = vi.fn((_term: string) => searchResult);
let readerArticleIds: string[] = [];
let currentResult: {
	data: { pages: Array<{ data: unknown[]; hasMore: boolean; cursor: null }> } | undefined;
	isFetching: boolean;
	isFetchingNextPage: boolean;
	isLoading: boolean;
	fetchNextPage: () => void;
	hasNextPage: boolean;
} = {
	data: undefined,
	isFetching: false,
	isFetchingNextPage: false,
	isLoading: true,
	fetchNextPage: vi.fn(),
	hasNextPage: false,
};
const categories = [
	{
		id: 'category-1',
		userId: 'user-1',
		parentCategoryId: null,
		name: 'Review Feeds',
		slug: 'review-feeds',
		sortOrder: 0,
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		feedCount: 1,
		unreadCount: 0,
		feeds: [],
		children: [],
	},
];

vi.mock('../../src/hooks/queries', () => ({
	findCachedArticleListItem: () => null,
	useQueryClient: () => ({}),
	useSelectFeedDiscoveryCandidate: () => ({ mutateAsync: vi.fn(), isPending: false }),
	useCancelFeedReplacement: () => ({ mutateAsync: vi.fn(), isPending: false }),
	useCategories: () => ({ data: categories }),
	useInfiniteArticles: () => currentResult,
	useSearch: (term: string) => searchTerm(term),
	useArticle: () => ({ data: null, isLoading: false }),
	useEnrichArticle: () => ({ mutate: vi.fn(), isPending: false }),
	useMarkAllRead: () => ({ mutate: vi.fn() }),
	useMarkRead: () => ({ mutate: vi.fn() }),
	usePreferences: () => ({
		data: {
			hideRead: false,
			defaultSort: 'latest',
			keyboardShortcutsEnabled: false,
			autoMarkReadMode: 'on_navigate',
			density: 'comfortable',
			fontFamily: 'Inter',
			textSize: 16,
		},
	}),
	useUpdatePreferences: () => ({ mutate: vi.fn() }),
	usePrefetchArticle: () => vi.fn(),
	useWarmNextArticles: () => vi.fn(),
	useWarmVisibleArticles: () => vi.fn(),
	useSetArticleSaved: () => ({ mutate: vi.fn() }),
}));

vi.mock('../../src/components/articles/reader-pane', () => ({
	ReaderPane: ({ articles }: { articles: Array<{ id: string }> }) => {
		readerArticleIds = articles.map((article) => article.id);
		return <div>Reader</div>;
	},
}));

vi.mock('../../src/hooks/use-feed-refresh', () => ({
	useFeedRefresh: () => ({
		allFeedsRefreshActivity: {
			phase: 'idle',
			isActive: false,
			isBlocking: false,
			isTakingLonger: false,
			shouldShowStatus: false,
			activeSinceMs: null,
			elapsedMs: null,
		},
		allFeedsSyncStatus: null,
		isRefreshingAllFeeds: false,
		isRefreshingFeed: () => false,
		refreshFeed: vi.fn(),
	}),
}));

vi.mock('../../src/hooks/use-keyboard-nav', () => ({
	useKeyboardNav: vi.fn(),
}));

vi.mock('../../src/hooks/use-silent-article-refresh', () => ({
	useSilentArticleRefresh: vi.fn(),
}));

vi.mock('@/providers/app-state', () => ({
	useAppState: () => ({
		feedSyncError: null,
	}),
	useFeedSyncState: () => ({
		syncingFeedId: null,
		feedSyncError: null,
	}),
}));

vi.mock('@/providers/auth', () => ({
	useAuth: () => ({ isOffline: false }),
}));

vi.mock('@/hooks/use-read-state-sync', () => ({
	useReadStateSync: vi.fn(),
}));

describe('FeedView selected article sync', () => {
	beforeEach(() => {
		searchResult = { data: undefined };
		readerArticleIds = [];
	});
	it('waits for typing to settle before requesting the reading queue for a routed search', () => {
		vi.useFakeTimers();
		try {
			const view = render(<FeedView selectedArticleId={null} onSelectArticle={onSelectArticle} />);
			searchTerm.mockClear();
			for (const q of ['al', 'alp', 'alpha']) {
				view.rerender(
					<FeedView searchQuery={q} selectedArticleId={null} onSelectArticle={onSelectArticle} />,
				);
				act(() => vi.advanceTimersByTime(50));
			}
			expect(searchTerm.mock.calls.every(([term]) => term === '')).toBe(true);
			act(() => vi.advanceTimersByTime(300));
			expect(searchTerm).toHaveBeenLastCalledWith('alpha');
		} finally {
			vi.useRealTimers();
		}
	});
	it('explains an empty unread Saved view and offers a way back to all bookmarks', () => {
		currentResult = {
			...currentResult,
			data: { pages: [{ data: [], cursor: null, hasMore: false }] },
			isLoading: false,
		};
		render(<FeedView selectedArticleId={null} savedOnly onSelectArticle={onSelectArticle} />);
		fireEvent.click(screen.getByRole('button', { name: 'Unread' }));
		expect(screen.getByText('No unread articles')).toBeTruthy();
		fireEvent.click(screen.getByRole('button', { name: 'Show all articles' }));
		expect(screen.getByText('No saved articles yet')).toBeTruthy();
	});
	it('clears the active article when the article is not in the loaded list (list view)', () => {
		currentResult = {
			data: { pages: [{ data: [], hasMore: false, cursor: null }] },
			isFetching: false,
			isFetchingNextPage: false,
			isLoading: false,
			fetchNextPage: vi.fn(),
			hasNextPage: false,
		};
		onSelectArticle.mockClear();
		render(<FeedView selectedArticleId="article-orphan" onSelectArticle={onSelectArticle} />);
		expect(onSelectArticle).toHaveBeenCalledWith(null);
	});

	it('keeps the active article when it is in the loaded list', () => {
		currentResult = {
			data: {
				pages: [
					{
						data: [
							{ id: 'article-1', isRead: false },
							{ id: 'article-2', isRead: false },
						],
						hasMore: false,
						cursor: null,
					},
				],
			},
			isFetching: false,
			isFetchingNextPage: false,
			isLoading: false,
			fetchNextPage: vi.fn(),
			hasNextPage: false,
		};
		onSelectArticle.mockClear();
		render(<FeedView selectedArticleId="article-1" onSelectArticle={onSelectArticle} />);
		expect(onSelectArticle).not.toHaveBeenCalled();
	});

	it('does not clear the active article while the list is still loading', () => {
		currentResult = {
			data: undefined,
			isFetching: false,
			isFetchingNextPage: false,
			isLoading: true,
			fetchNextPage: vi.fn(),
			hasNextPage: false,
		};
		onSelectArticle.mockClear();
		render(<FeedView selectedArticleId="article-orphan" onSelectArticle={onSelectArticle} />);
		expect(onSelectArticle).not.toHaveBeenCalled();
	});

	it('preserves a deep-linked article even when the list is empty', () => {
		currentResult = {
			data: { pages: [{ data: [], hasMore: false, cursor: null }] },
			isFetching: false,
			isFetchingNextPage: false,
			isLoading: false,
			fetchNextPage: vi.fn(),
			hasNextPage: false,
		};
		onSelectArticle.mockClear();
		render(
			<FeedView
				selectedArticleId="article-orphan"
				fromDeepLink
				onSelectArticle={onSelectArticle}
			/>,
		);
		expect(onSelectArticle).not.toHaveBeenCalled();
	});

	it('uses search results as the reader navigation queue for search deep links', () => {
		currentResult = {
			data: { pages: [{ data: [], hasMore: false, cursor: null }] },
			isFetching: false,
			isFetchingNextPage: false,
			isLoading: false,
			fetchNextPage: vi.fn(),
			hasNextPage: false,
		};
		searchResult = {
			data: { pages: [{ data: [{ id: 'search-1' }, { id: 'search-2' }] }] },
		};

		render(
			<FeedView
				selectedArticleId="search-1"
				fromDeepLink
				searchQuery="query"
				onSelectArticle={onSelectArticle}
			/>,
		);

		expect(readerArticleIds).toEqual(['search-1', 'search-2']);
	});
});
