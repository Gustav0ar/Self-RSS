import {
	createRootRoute,
	createRoute,
	createRouter,
	Link,
	useParams,
	useRouter,
	useSearch,
} from '@tanstack/react-router';
import { lazy, Suspense, useCallback, useEffect } from 'react';
import { FeedViewCore, type ReaderSlotProps } from '@/components/articles/feed-view-core';
import { ReaderEmptyState } from '@/components/articles/reader-empty-state';
import { RootLayout } from '@/components/layout/root-layout';
import { useAppStateActions } from '@/providers/app-state';
import { buildArticleRouteSearch, validateArticleRouteSearch } from './article-route-search';

let readerChunkPromise: Promise<typeof import('@/components/articles/reader-pane')> | null = null;
function loadReaderPaneModule() {
	if (!readerChunkPromise) {
		readerChunkPromise = import('@/components/articles/reader-pane');
	}
	return readerChunkPromise;
}

const LazyReaderPane = lazy(() =>
	loadReaderPaneModule().then((module) => ({ default: module.ReaderPane })),
);

const LazyAdminPanel = lazy(() =>
	import('@/components/admin/admin-panel').then((module) => ({ default: module.AdminPanel })),
);
const LazyStatsPanel = lazy(() =>
	import('@/components/stats/stats-panel').then((module) => ({ default: module.StatsPanel })),
);

function RouteLoadingFallback() {
	return (
		<div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
			Loading...
		</div>
	);
}

function renderLazyReader(props: ReaderSlotProps) {
	if (!props.articleId) {
		return <ReaderEmptyState />;
	}
	return (
		<Suspense fallback={<RouteLoadingFallback />}>
			<LazyReaderPane {...props} />
		</Suspense>
	);
}

function RoutedFeedLayout() {
	const router = useRouter();
	const { applySelection } = useAppStateActions();
	const params = useParams({ strict: false }) as { articleId?: string };
	const search = useSearch({ from: feedLayoutRoute.id });
	const articleId = params.articleId ?? null;
	const { feedId, categoryId, savedOnly, q, searchScope } = search;

	useEffect(() => {
		applySelection({ feedId, categoryId, articleId });
	}, [applySelection, articleId, categoryId, feedId]);

	// Preload ReaderPane + DOMPurify chunk after initial list paint so opening an article is instant.
	useEffect(() => {
		if (articleId) {
			void loadReaderPaneModule();
			return;
		}
		if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
			const idleId = window.requestIdleCallback(() => void loadReaderPaneModule(), {
				timeout: 1_500,
			});
			return () => window.cancelIdleCallback(idleId);
		}
		const timer = setTimeout(() => void loadReaderPaneModule(), 200);
		return () => clearTimeout(timer);
	}, [articleId]);

	const warmReaderChunk = useCallback(() => {
		void loadReaderPaneModule();
	}, []);

	const handleSelectArticle = useCallback(
		(nextArticleId: string | null) => {
			if (nextArticleId == null) {
				void router.navigate({
					to: '/',
					search: buildArticleRouteSearch({ feedId, categoryId, savedOnly, q, searchScope }),
				});
				return;
			}
			void loadReaderPaneModule();
			void router.navigate({
				to: '/articles/$articleId',
				params: { articleId: nextArticleId },
				search: buildArticleRouteSearch({ feedId, categoryId, savedOnly, q, searchScope }),
			});
		},
		[router, feedId, categoryId, savedOnly, q, searchScope],
	);

	return (
		<FeedViewCore
			feedId={feedId}
			categoryId={categoryId}
			savedOnly={savedOnly}
			searchQuery={q}
			searchScope={searchScope}
			selectedArticleId={articleId}
			fromDeepLink={articleId != null}
			onSelectArticle={handleSelectArticle}
			renderReader={renderLazyReader}
			onWarmReaderChunk={warmReaderChunk}
		/>
	);
}

const rootRoute = createRootRoute({
	component: RootLayout,
});

// Pathless feed layout keeps FeedViewCore and the virtualized ArticleList mounted
// across `/` <-> `/articles/$articleId` transitions instead of remounting the list.
const feedLayoutRoute = createRoute({
	getParentRoute: () => rootRoute,
	id: '_feed',
	validateSearch: validateArticleRouteSearch,
	component: RoutedFeedLayout,
});

const indexRoute = createRoute({
	getParentRoute: () => feedLayoutRoute,
	path: '/',
	component: () => null,
});

const articleRoute = createRoute({
	getParentRoute: () => feedLayoutRoute,
	path: '/articles/$articleId',
	component: () => null,
});

function RouteNotFound() {
	return (
		<div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
			<h1 className="text-lg font-semibold text-foreground">Page not found</h1>
			<p className="text-sm text-muted-foreground">The page you requested does not exist.</p>
			<Link
				to="/"
				className="rounded-xl border border-border px-4 py-2 text-sm font-medium text-foreground hover:bg-accent"
			>
				Back to feeds
			</Link>
		</div>
	);
}

const statsRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: '/stats',
	component: function Stats() {
		return (
			<div className="motion-enter h-full overflow-auto">
				<Suspense fallback={<RouteLoadingFallback />}>
					<LazyStatsPanel />
				</Suspense>
			</div>
		);
	},
});

const adminRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: '/admin',
	component: function Admin() {
		return (
			<Suspense fallback={<RouteLoadingFallback />}>
				<LazyAdminPanel />
			</Suspense>
		);
	},
});

const routeTree = rootRoute.addChildren([
	feedLayoutRoute.addChildren([indexRoute, articleRoute]),
	statsRoute,
	adminRoute,
]);

export const router = createRouter({
	routeTree,
	defaultPreload: 'intent',
	defaultNotFoundComponent: RouteNotFound,
});

declare module '@tanstack/react-router' {
	interface Register {
		router: typeof router;
	}
}
