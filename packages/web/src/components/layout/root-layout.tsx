import { Outlet, useRouter, useRouterState } from '@tanstack/react-router';
import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { isTopmostDialog } from '@/components/ui/dialog';
import { usePreferences } from '@/hooks/queries';
import { useReadStateSync } from '@/hooks/use-read-state-sync';
import { canUseAppShortcut } from '@/lib/keyboard-shortcuts';
import {
	ACCENT_COLOR_OPTIONS,
	fontFamilyCss,
	isAccentColor,
	normalizeDensityPreference,
} from '@/lib/preferences';
import { useFeedScopeState } from '@/providers/app-state';
import { useAuth } from '@/providers/auth';
import { OfflineStatusProvider } from '@/providers/offline-status';
import { useTheme } from '@/providers/theme';
import {
	buildArticleRouteSearch,
	type SearchScope,
	validateArticleRouteSearch,
} from '@/routes/article-route-search';
import { Sidebar } from './sidebar';
import { SyncStatusLine } from './sync-status-line';
import { TopBar } from './top-bar';

const LazyLoginPage = lazy(() =>
	import('@/components/auth/login-page').then((module) => ({ default: module.LoginPage })),
);
const LazyKeyboardHelp = lazy(() =>
	import('@/components/help/keyboard-help').then((module) => ({ default: module.KeyboardHelp })),
);

const KeyboardHelpTrigger = memo(function KeyboardHelpTrigger() {
	const [mounted, setMounted] = useState(false);
	const shortcutsEnabled = usePreferences().data?.keyboardShortcutsEnabled ?? true;

	useEffect(() => {
		if (!shortcutsEnabled || mounted) return;
		function handleKey(event: KeyboardEvent) {
			if (event.key === '?' && canUseAppShortcut(event)) {
				event.preventDefault();
				setMounted(true);
			}
		}
		window.addEventListener('keydown', handleKey);
		return () => window.removeEventListener('keydown', handleKey);
	}, [shortcutsEnabled, mounted]);

	if (!mounted) return null;
	return (
		<Suspense fallback={null}>
			<LazyKeyboardHelp initialOpen />
		</Suspense>
	);
});

export function RootLayout() {
	const router = useRouter();
	const routeSearch = useRouterState({
		select: (state) => validateArticleRouteSearch(state.location.search as Record<string, unknown>),
		structuralSharing: true,
	});
	const { isAuthenticated, isLoading, isOffline, user } = useAuth();
	const { selectedFeedId, selectedCategoryId } = useFeedScopeState();
	const [sidebarOpen, setSidebarOpen] = useState(false);
	const openSidebar = useCallback(() => setSidebarOpen(true), []);
	const closeSidebar = useCallback(() => setSidebarOpen(false), []);
	const searchQuery = routeSearch.q ?? '';
	const searchScope = routeSearch.searchScope ?? 'all';
	const savedOnly = routeSearch.savedOnly ?? false;
	useReadStateSync(isAuthenticated);

	const navStateRef = useRef({
		router,
		selectedFeedId,
		selectedCategoryId,
		savedOnly,
		searchQuery,
		searchScope,
	});
	navStateRef.current = {
		router,
		selectedFeedId,
		selectedCategoryId,
		savedOnly,
		searchQuery,
		searchScope,
	};

	const navigateToArticle = useCallback((articleId: string) => {
		const s = navStateRef.current;
		void s.router.navigate({
			to: '/articles/$articleId',
			params: { articleId },
			search: buildArticleRouteSearch({
				feedId: s.selectedFeedId,
				categoryId: s.selectedCategoryId,
				savedOnly: s.savedOnly,
				q: s.searchQuery,
				searchScope: s.searchScope,
			}),
		});
	}, []);

	const updateSearchQuery = useCallback((q: string) => {
		const s = navStateRef.current;
		void s.router.navigate({
			to: '.',
			search: buildArticleRouteSearch({
				feedId: s.selectedFeedId,
				categoryId: s.selectedCategoryId,
				savedOnly: s.savedOnly,
				q,
				searchScope: s.searchScope,
			}),
			replace: true,
		});
	}, []);

	const updateSearchScope = useCallback((nextScope: SearchScope) => {
		const s = navStateRef.current;
		void s.router.navigate({
			to: '.',
			search: buildArticleRouteSearch({
				feedId: s.selectedFeedId,
				categoryId: s.selectedCategoryId,
				savedOnly: s.savedOnly,
				q: s.searchQuery,
				searchScope: nextScope,
			}),
			replace: true,
		});
	}, []);

	const navigateHome = useCallback((search = buildArticleRouteSearch()) => {
		const { router: activeRouter } = navStateRef.current;
		if (Object.keys(search).length === 0) {
			void activeRouter.navigate({ to: '/' });
			return;
		}
		void activeRouter.navigate({ to: '/', search });
	}, []);

	const handleSelectAll = useCallback(() => {
		const s = navStateRef.current;
		setSidebarOpen(false);
		navigateHome(buildArticleRouteSearch({ q: s.searchQuery, searchScope: s.searchScope }));
	}, [navigateHome]);

	const handleSelectSaved = useCallback(() => {
		setSidebarOpen(false);
		navigateHome(buildArticleRouteSearch({ savedOnly: true }));
	}, [navigateHome]);

	const handleSelectFeed = useCallback(
		(feedId: string) => {
			const s = navStateRef.current;
			setSidebarOpen(false);
			navigateHome(
				buildArticleRouteSearch({ feedId, q: s.searchQuery, searchScope: s.searchScope }),
			);
		},
		[navigateHome],
	);

	const handleSelectCategory = useCallback(
		(categoryId: string) => {
			const s = navStateRef.current;
			setSidebarOpen(false);
			navigateHome(
				buildArticleRouteSearch({ categoryId, q: s.searchQuery, searchScope: s.searchScope }),
			);
		},
		[navigateHome],
	);

	if (isLoading) {
		return (
			<div className="flex h-full items-center justify-center px-6">
				<div className="surface-card motion-scale rounded-3xl px-8 py-6 text-center">
					<p className="text-sm text-muted-foreground">Loading...</p>
				</div>
			</div>
		);
	}

	if (!isAuthenticated) {
		return (
			<Suspense
				fallback={
					<div className="flex h-full items-center justify-center px-6">
						<div className="surface-card motion-scale rounded-3xl px-8 py-6 text-center">
							<p className="text-sm text-muted-foreground">Loading...</p>
						</div>
					</div>
				}
			>
				<LazyLoginPage />
			</Suspense>
		);
	}

	return (
		<div className="app-shell h-full p-2 sm:p-3 lg:p-4">
			<PreferenceRuntimeStyles />
			<div className="flex h-full min-h-0 flex-col rounded-2xl">
				<TopBar
					onSelectArticle={navigateToArticle}
					onOpenSidebar={openSidebar}
					categoryId={selectedCategoryId}
					searchQuery={searchQuery}
					searchScope={searchScope}
					onSearchQueryChange={updateSearchQuery}
					onSearchScopeChange={updateSearchScope}
				/>
				<div className="flex min-h-0 flex-1 gap-2 px-2 pb-2 pt-0 sm:gap-3 sm:px-3 sm:pb-3">
					<Sidebar
						selectedFeedId={selectedFeedId}
						selectedCategoryId={selectedCategoryId}
						savedOnly={savedOnly}
						onSelectAll={handleSelectAll}
						onSelectSaved={handleSelectSaved}
						onSelectFeed={handleSelectFeed}
						onSelectCategory={handleSelectCategory}
					/>
					<OfflineStatusProvider
						key={user?.id}
						userId={user?.id ?? null}
						sessionOffline={isOffline}
					>
						<main className="surface-card surface-quiet motion-enter flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-2xl">
							<div className="min-h-0 flex-1">
								<ErrorBoundary>
									<Outlet />
								</ErrorBoundary>
							</div>
							<SyncStatusLine />
						</main>
					</OfflineStatusProvider>
				</div>
			</div>

			{sidebarOpen ? (
				<MobileSidebarDrawer onClose={closeSidebar}>
					<Sidebar
						variant="drawer"
						selectedFeedId={selectedFeedId}
						selectedCategoryId={selectedCategoryId}
						savedOnly={savedOnly}
						onSelectAll={handleSelectAll}
						onSelectSaved={handleSelectSaved}
						onSelectFeed={handleSelectFeed}
						onSelectCategory={handleSelectCategory}
					/>
				</MobileSidebarDrawer>
			) : null}

			<KeyboardHelpTrigger />
		</div>
	);
}

interface MobileSidebarDrawerProps {
	onClose: () => void;
	children: React.ReactNode;
}

function MobileSidebarDrawer({ onClose, children }: MobileSidebarDrawerProps) {
	const drawerRef = useRef<HTMLDivElement | null>(null);
	const onCloseRef = useRef(onClose);

	useEffect(() => {
		onCloseRef.current = onClose;
	}, [onClose]);

	useEffect(() => {
		const previouslyFocused =
			document.activeElement instanceof HTMLElement ? document.activeElement : null;
		const previousOverflow = document.body.style.overflow;
		const focusableSelector =
			'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
		function handleKey(event: KeyboardEvent) {
			if (!isTopmostDialog(drawerRef.current)) {
				return;
			}
			if (event.key === 'Escape') {
				event.preventDefault();
				onCloseRef.current();
				return;
			}
			if (event.key !== 'Tab') {
				return;
			}
			const focusable = Array.from(
				drawerRef.current?.querySelectorAll<HTMLElement>(focusableSelector) ?? [],
			).filter((element) => element.offsetParent !== null);
			if (focusable.length === 0) {
				event.preventDefault();
				drawerRef.current?.focus();
				return;
			}
			const first = focusable[0];
			const last = focusable[focusable.length - 1];
			if (event.shiftKey && document.activeElement === first) {
				event.preventDefault();
				last?.focus();
			} else if (!event.shiftKey && document.activeElement === last) {
				event.preventDefault();
				first?.focus();
			}
		}
		window.addEventListener('keydown', handleKey);
		document.body.style.overflow = 'hidden';
		const focusTimer = window.setTimeout(() => {
			const firstFocusable = drawerRef.current?.querySelector<HTMLElement>(focusableSelector);
			(firstFocusable ?? drawerRef.current)?.focus();
		}, 0);
		return () => {
			window.removeEventListener('keydown', handleKey);
			window.clearTimeout(focusTimer);
			document.body.style.overflow = previousOverflow;
			previouslyFocused?.focus();
		};
	}, []);

	return (
		<div
			ref={drawerRef}
			className="sidebar-drawer lg:hidden"
			role="dialog"
			aria-modal="true"
			aria-label="Feeds"
			tabIndex={-1}
		>
			<button
				type="button"
				aria-label="Close menu"
				className="sidebar-drawer__backdrop"
				onClick={onClose}
			/>
			<div className="sidebar-drawer__panel">{children}</div>
		</div>
	);
}

const PreferenceRuntimeStyles = memo(function PreferenceRuntimeStyles() {
	const { data: prefs } = usePreferences();
	const { resolvedTheme } = useTheme();

	useEffect(() => {
		const root = document.documentElement;
		if (!prefs) {
			root.style.removeProperty('--app-font-family');
			root.style.removeProperty('--reader-text-size');
			root.style.removeProperty('--app-accent-light');
			root.style.removeProperty('--app-accent-dark');
			removeAccentOverride(root);
			root.dataset.density = 'comfortable';
			return;
		}

		root.style.setProperty('--app-font-family', fontFamilyCss(prefs.fontFamily));
		root.style.setProperty('--reader-text-size', `${prefs.textSize}px`);
		root.dataset.density = normalizeDensityPreference(prefs.density);
		const accent = ACCENT_COLOR_OPTIONS.find(
			(option) =>
				option.value === (isAccentColor(prefs.accentColor) ? prefs.accentColor : 'indigo'),
		);
		if (accent) {
			root.style.setProperty('--app-accent-light', accent.light);
			root.style.setProperty('--app-accent-dark', accent.dark);
			applyAccentOverride(root, accent, resolvedTheme);
		} else {
			removeAccentOverride(root);
		}
	}, [prefs, resolvedTheme]);

	useEffect(() => {
		return () => {
			const root = document.documentElement;
			root.style.removeProperty('--app-font-family');
			root.style.removeProperty('--reader-text-size');
			root.style.removeProperty('--app-accent-light');
			root.style.removeProperty('--app-accent-dark');
			removeAccentOverride(root);
			delete root.dataset.density;
		};
	}, []);

	return null;
});

function applyAccentOverride(
	root: HTMLElement,
	accent: (typeof ACCENT_COLOR_OPTIONS)[number],
	resolvedTheme: 'light' | 'dark',
) {
	// Tailwind v4 emits `--color-primary` and `--color-ring` inside its
	// `@theme` block, which sits inside `@layer theme` — anything
	// unlayered (including our `:root { … }` in globals.css) wins by
	// cascade, but inline styles win by CSS specificity. We set inline
	// overrides so the user's choice always takes effect, in both light
	// and dark themes.
	const tone = resolvedTheme === 'dark' ? accent.dark : accent.light;
	root.style.setProperty('--color-primary', tone);
	root.style.setProperty('--color-ring', tone);
}

function removeAccentOverride(root: HTMLElement) {
	root.style.removeProperty('--color-primary');
	root.style.removeProperty('--color-ring');
}
