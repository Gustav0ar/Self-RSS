import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from './components/ErrorBoundary';
import { articleListQuery, prefetchArticle } from './hooks/queries/article-hooks';
import { categoriesQuery } from './hooks/queries/category-hooks';
import { preferencesQuery } from './hooks/queries/preferences-hooks';
import { refreshAccessToken } from './lib/api';
import { isSignedOutHintSet, warmOfflineBootstrap } from './lib/offline-store';
import { readArticleListPrefHint } from './lib/preferences';
import { registerServiceWorker } from './lib/service-worker';
import { AppStateProvider, AuthProvider, QueryProvider, ThemeProvider, useAuth } from './providers';
import { createAppQueryClient } from './providers/query';
import { AppRouterRoot } from './routes/router';
import './styles/globals.css';

const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('Root element not found');

const appQueryClient = createAppQueryClient();

// Overlap IndexedDB bootstrap and token refresh with initial React tree mount,
// then launch preferences, categories, and the initial article page in parallel.
warmOfflineBootstrap();
if (!isSignedOutHintSet()) {
	void refreshAccessToken().then((refreshed) => {
		if (!refreshed) return;
		void appQueryClient.prefetchQuery(preferencesQuery);
		void appQueryClient.prefetchQuery(categoriesQuery);
		const articleMatch = /^\/articles\/([^/?#]+)$/.exec(window.location.pathname);
		if (articleMatch?.[1]) {
			void prefetchArticle(appQueryClient, decodeURIComponent(articleMatch[1]));
		}
		if (window.location.pathname === '/' && !window.location.search) {
			const { hideRead, defaultSort } = readArticleListPrefHint();
			void appQueryClient.prefetchInfiniteQuery(
				articleListQuery({ unreadOnly: hideRead, sort: defaultSort }),
			);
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
			<AppRouterRoot />
		</AppStateProvider>
	);
}
