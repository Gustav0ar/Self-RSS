import {
	BarChart3,
	LogOut,
	Menu,
	Monitor,
	Moon,
	Rss,
	Settings,
	ShieldCheck,
	Sun,
	WifiOff,
} from 'lucide-react';
import { lazy, memo, Suspense, useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { TopBarErrorFallback } from '@/components/error-fallbacks';
import { SearchBar } from '@/components/search/search-bar';
import { useUpdatePreferences } from '@/hooks/queries';
import { useAuth } from '@/providers/auth';
import { useTheme } from '@/providers/theme';
import type { SearchScope } from '@/routes/article-route-search';
import { Link } from '@/routes/history-router';

const LazyPreferencesPanel = lazy(() =>
	import('@/components/preferences/preferences-panel').then((module) => ({
		default: module.PreferencesPanel,
	})),
);

function PreferencesTrigger({ disabled, onClick }: { disabled?: boolean; onClick?: () => void }) {
	return (
		<button
			type="button"
			disabled={disabled}
			onClick={onClick}
			className="inline-flex h-10 w-10 items-center justify-center rounded-2xl text-muted-foreground hover:bg-accent hover:text-accent-foreground"
			aria-label="Preferences"
		>
			<Settings className="h-4 w-4" />
		</button>
	);
}

function PreferencesLoadingFallback({ onCancel }: { onCancel: () => void }) {
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				event.preventDefault();
				onCancel();
			}
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, [onCancel]);

	return (
		<>
			<PreferencesTrigger disabled />
			{createPortal(
				<div
					role="dialog"
					aria-modal="true"
					aria-label="Loading preferences"
					tabIndex={-1}
					onMouseDown={(event) => {
						if (event.target === event.currentTarget) onCancel();
					}}
					className="fixed inset-0 z-[200] flex items-center justify-center bg-slate-950/60 px-4 py-6"
				>
					<div className="surface-card motion-scale relative w-full max-w-sm rounded-[1.75rem] p-6 text-sm text-muted-foreground shadow-2xl">
						Loading...
					</div>
				</div>,
				document.body,
			)}
		</>
	);
}

/** Defer loading the preferences modal chunk until the user opens Preferences. */
function PreferencesLauncher() {
	const [activated, setActivated] = useState(false);
	if (activated) {
		return (
			<Suspense fallback={<PreferencesLoadingFallback onCancel={() => setActivated(false)} />}>
				<LazyPreferencesPanel initialOpen />
			</Suspense>
		);
	}
	return <PreferencesTrigger onClick={() => setActivated(true)} />;
}

const NOOP_SELECT_ARTICLE = () => {};

interface TopBarProps {
	onSelectArticle?: (id: string) => void;
	onOpenSidebar?: () => void;
	categoryId?: string;
	searchQuery?: string;
	searchScope?: SearchScope;
	onSearchQueryChange?: (query: string) => void;
	onSearchScopeChange?: (scope: SearchScope) => void;
}

function TopBarContent({
	onSelectArticle,
	onOpenSidebar,
	categoryId,
	searchQuery,
	searchScope,
	onSearchQueryChange,
	onSearchScopeChange,
}: TopBarProps) {
	const { resolvedTheme, setTheme, theme } = useTheme();
	const updatePrefs = useUpdatePreferences();
	const { isAuthenticated, isLoggingOut, isOffline, logout, logoutError, user, username } =
		useAuth();

	const cycleTheme = useCallback(() => {
		const next = theme === 'light' ? 'dark' : theme === 'dark' ? 'system' : 'light';
		setTheme(next);
		if (isAuthenticated) {
			updatePrefs.mutate({ theme: next });
		}
	}, [isAuthenticated, setTheme, theme, updatePrefs]);

	return (
		<header className="relative z-30 px-2 pb-2 pt-2 sm:px-3 sm:pb-3 sm:pt-3">
			{isAuthenticated && isOffline ? (
				<div
					className="mb-2 flex items-center justify-center gap-2 text-xs font-medium text-amber-300"
					role="status"
				>
					<WifiOff className="h-3.5 w-3.5" />
					<span>Offline: showing the latest saved cache</span>
				</div>
			) : null}
			<div className="surface-card surface-quiet motion-enter flex h-auto min-h-14 flex-wrap items-center justify-between gap-2 rounded-2xl px-3 py-2 sm:flex-nowrap sm:gap-3 sm:px-4">
				<div className="flex min-w-0 items-center gap-2 sm:gap-3">
					{isAuthenticated && onOpenSidebar ? (
						<button
							type="button"
							onClick={onOpenSidebar}
							aria-label="Open menu"
							className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-muted-foreground hover:bg-accent hover:text-accent-foreground lg:hidden"
						>
							<Menu className="h-5 w-5" />
						</button>
					) : null}
					<div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/12 text-primary">
						<Rss className="h-5 w-5" />
					</div>
					<div className="min-w-0">
						<p className="text-[11px] font-medium uppercase tracking-[0.24em] text-muted-foreground">
							Daily briefing
						</p>
						<span className="block truncate text-sm font-semibold tracking-tight sm:text-base">
							SelfFeed
						</span>
					</div>
				</div>

				{isAuthenticated ? (
					<div className="order-3 min-w-0 flex-[1_0_100%] items-center gap-3 sm:order-none sm:max-w-2xl sm:flex-1 md:flex">
						<div className="min-w-0 flex-1">
							<SearchBar
								onSelectArticle={onSelectArticle ?? NOOP_SELECT_ARTICLE}
								categoryId={categoryId}
								query={searchQuery}
								scope={searchScope}
								debounceQuerySyncMs={180}
								onQueryChange={onSearchQueryChange}
								onScopeChange={onSearchScopeChange}
							/>
						</div>
					</div>
				) : null}

				<div className="ml-auto flex items-center gap-2 sm:gap-3">
					{isAuthenticated ? <PreferencesLauncher /> : null}
					<button
						type="button"
						onClick={cycleTheme}
						className="inline-flex h-9 w-9 items-center justify-center rounded-xl text-muted-foreground hover:bg-accent hover:text-accent-foreground"
						aria-label="Toggle theme"
						title={`Theme: ${theme}`}
					>
						{theme === 'system' ? (
							<Monitor className="h-4 w-4" />
						) : resolvedTheme === 'light' ? (
							<Sun className="h-4 w-4" />
						) : (
							<Moon className="h-4 w-4" />
						)}
					</button>
					{isAuthenticated ? (
						<>
							<Link
								to="/stats"
								className="inline-flex h-9 w-9 items-center justify-center rounded-xl text-xs font-medium text-muted-foreground hover:bg-accent hover:text-accent-foreground sm:w-auto sm:px-3"
							>
								<BarChart3 className="h-4 w-4 sm:mr-1.5" aria-hidden="true" />
								<span className="sr-only sm:not-sr-only">Stats</span>
							</Link>
							{user?.role === 'admin' ? (
								<Link
									to="/admin"
									className="inline-flex h-9 w-9 items-center justify-center rounded-xl text-xs font-medium text-muted-foreground hover:bg-accent hover:text-accent-foreground sm:w-auto sm:px-3"
								>
									<ShieldCheck className="h-4 w-4 sm:mr-1.5" aria-hidden="true" />
									<span className="sr-only sm:not-sr-only">Admin</span>
								</Link>
							) : null}
							{username ? (
								<div className="surface-muted hidden max-w-52 items-center rounded-full px-3 py-1.5 text-xs text-muted-foreground lg:flex">
									<span className="truncate">{username}</span>
								</div>
							) : null}
							<button
								type="button"
								onClick={() => void logout()}
								disabled={isLoggingOut}
								className="inline-flex h-9 w-9 items-center justify-center rounded-xl text-muted-foreground hover:bg-accent hover:text-accent-foreground"
								aria-label="Sign out"
							>
								<LogOut className="h-4 w-4" />
							</button>
						</>
					) : null}
				</div>
			</div>
			{logoutError ? (
				<p
					role="alert"
					className="mx-2 mt-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
				>
					{logoutError}
				</p>
			) : null}
		</header>
	);
}

export const TopBar = memo(function TopBar(props: TopBarProps) {
	return (
		<ErrorBoundary fallback={TopBarErrorFallback}>
			<TopBarContent {...props} />
		</ErrorBoundary>
	);
});
