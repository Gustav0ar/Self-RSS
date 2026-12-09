import type {
	ApiListResponse,
	ApiResponse,
	ArticleDetail,
	ArticleListItem,
	CategoryWithCounts,
	FeedWithCounts,
} from '@self-feed/shared';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from './components/ErrorBoundary';
import {
	articleQueryKey,
	buildArticleSearchParams,
	infiniteArticleQueryKey,
} from './hooks/queries/cache-query-helpers';
import type { Preferences } from './hooks/queries/preferences-hooks';
import { apiFetch, refreshAccessToken } from './lib/api';
import { isSignedOutHintSet, warmOfflineBootstrap } from './lib/offline-store';
import { normalizeSortPreference } from './lib/preferences';
import { registerServiceWorker } from './lib/service-worker';
import { AppStateProvider, AuthProvider, QueryProvider, ThemeProvider, useAuth } from './providers';
import { createAppQueryClient } from './providers/query';
import { router } from './routes/router';
import './styles/globals.css';

const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('Root element not found');

const appQueryClient = createAppQueryClient();

// Overlap IndexedDB bootstrap and token refresh with initial React tree mount,
// and begin fetching startup queries as soon as the access token lands.
warmOfflineBootstrap();
if (!isSignedOutHintSet()) {
	void refreshAccessToken().then((refreshed) => {
		if (!refreshed) return;
		const prefsPromise = appQueryClient.fetchQuery({
			queryKey: ['preferences'],
			queryFn: ({ signal }) =>
				apiFetch<ApiResponse<Preferences>>('/preferences', { signal }).then((r) => r.data),
		});
		void appQueryClient.prefetchQuery({
			queryKey: ['categories'],
			queryFn: ({ signal }) =>
				apiFetch<ApiResponse<{ categories: CategoryWithCounts[]; totalUnread: number }>>(
					'/categories',
					{ signal },
				).then((r) => r.data.categories),
		});
		void appQueryClient.prefetchQuery({
			queryKey: ['feeds', undefined],
			queryFn: ({ signal }) =>
				apiFetch<ApiResponse<FeedWithCounts[]>>('/feeds', { signal }).then((r) => r.data),
		});
		const articleMatch = /^\/articles\/([^/?#]+)$/.exec(window.location.pathname);
		if (articleMatch?.[1]) {
			const deepLinkId = decodeURIComponent(articleMatch[1]);
			void appQueryClient.prefetchQuery({
				queryKey: articleQueryKey(deepLinkId),
				queryFn: ({ signal }) =>
					apiFetch<ApiResponse<ArticleDetail>>(
						`/articles/detail?id=${encodeURIComponent(deepLinkId)}`,
						{ signal },
					).then((r) => r.data),
			});
		}
		if (window.location.pathname === '/' && !window.location.search) {
			void prefsPromise
				.then((prefs) => {
					const params = {
						feedId: undefined,
						categoryId: undefined,
						unreadOnly: prefs.hideRead ?? false,
						savedOnly: false,
						sort: normalizeSortPreference(prefs.defaultSort),
						limit: 30,
					};
					return appQueryClient.prefetchInfiniteQuery({
						queryKey: infiniteArticleQueryKey(params),
						initialPageParam: null as string | null,
						getNextPageParam: (lastPage: ApiListResponse<ArticleListItem>) =>
							lastPage.hasMore ? (lastPage.cursor ?? undefined) : undefined,
						queryFn: ({ pageParam, signal }) => {
							const qs = buildArticleSearchParams(params, pageParam);
							return apiFetch<ApiListResponse<ArticleListItem>>(`/articles${qs ? `?${qs}` : ''}`, {
								signal,
							});
						},
					});
				})
				.catch(() => undefined);
		}
	});
}
registerServiceWorker();

createRoot(rootEl).render(
	<StrictMode>
		<ErrorBoundary>
			<ThemeProvider>
				<QueryProvider client={appQueryClient}>
					<AuthProvider>
						<AuthScopedAppState />
					</AuthProvider>
				</QueryProvider>
			</ThemeProvider>
		</ErrorBoundary>
	</StrictMode>,
);

function AuthScopedAppState() {
	const auth = useAuth();
	const resetKey = auth.isAuthenticated ? (auth.username ?? 'authenticated') : 'anonymous';

	return (
		<AppStateProvider resetKey={resetKey}>
			<RouterProvider router={router} />
		</AppStateProvider>
	);
}
