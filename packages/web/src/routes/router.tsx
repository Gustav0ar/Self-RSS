import { lazy, Suspense, useCallback, useEffect } from 'react';
import { FeedViewCore, type ReaderSlotProps } from '@/components/articles/feed-view-core';
import { ReaderEmptyState } from '@/components/articles/reader-empty-state';
import { RootLayout } from '@/components/layout/root-layout';
import { useAppStateActions } from '@/providers/app-state';
import { buildArticleRouteSearch } from './article-route-search';
import {
	AppRouterShell,
	appRouter,
	Link,
	useArticleRouteSearch,
	useRouter,
	useRouterPathname,
} from './history-router';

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

function RoutedFeedLayout({ articleId }: { articleId: string | null }) {
	const router = useRouter();
	const { applySelection } = useAppStateActions();
	const search = useArticleRouteSearch();
	const { feedId, categoryId, savedOnly, q, searchScope } = search;

	// Sync only feed/category scope to AppStateStore so article-only j/k transitions
	// never trigger an extra root AppStateStore commit.
	useEffect(() => {
		applySelection({ feedId, categoryId, articleId: null });
	}, [applySelection, categoryId, feedId]);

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
				router.navigate({
					to: '/',
					search: buildArticleRouteSearch({ feedId, categoryId, savedOnly, q, searchScope }),
				});
				return;
			}
			void loadReaderPaneModule();
			router.navigate({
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

function matchArticleId(pathname: string): string | null | undefined {
	if (pathname === '/' || pathname === '') return null;
	const match = /^\/articles\/([^/?#]+)$/.exec(pathname);
	if (!match?.[1]) return undefined;
	try {
		return decodeURIComponent(match[1]);
	} catch {
		return match[1];
	}
}

function ActiveRouteOutlet() {
	const pathname = useRouterPathname();
	const matchedArticleId = matchArticleId(pathname);

	if (matchedArticleId !== undefined) {
		return <RoutedFeedLayout articleId={matchedArticleId} />;
	}
	if (pathname === '/stats') {
		return (
			<div className="motion-enter h-full overflow-auto">
				<Suspense fallback={<RouteLoadingFallback />}>
					<LazyStatsPanel />
				</Suspense>
			</div>
		);
	}
	if (pathname === '/admin') {
		return (
			<Suspense fallback={<RouteLoadingFallback />}>
				<LazyAdminPanel />
			</Suspense>
		);
	}
	return <RouteNotFound />;
}

export function AppRouterRoot() {
	return (
		<AppRouterShell router={appRouter} outlet={<ActiveRouteOutlet />}>
			<RootLayout />
		</AppRouterShell>
	);
}
