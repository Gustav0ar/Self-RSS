import {
	type AnchorHTMLAttributes,
	createContext,
	type MouseEvent,
	type ReactNode,
	useContext,
	useSyncExternalStore,
} from 'react';
import { type ArticleRouteSearch, validateArticleRouteSearch } from './article-route-search';

export type AppRouteTarget = '/' | '/articles/$articleId' | '/stats' | '/admin' | '.';

export interface NavigateOptions {
	to: AppRouteTarget;
	params?: { articleId?: string };
	search?: ArticleRouteSearch;
	replace?: boolean;
}

export interface AppRouter {
	navigate: (options: NavigateOptions) => void;
	history: {
		back: () => void;
	};
}

interface LocationSnapshot {
	pathname: string;
	rawSearch: string;
	search: ArticleRouteSearch;
}

const listeners = new Set<() => void>();
let popstateInstalled = false;
let currentSnapshot: LocationSnapshot | null = null;

function parseRawSearch(rawSearch: string): ArticleRouteSearch {
	if (!rawSearch || rawSearch === '?') return {};
	const params = new URLSearchParams(rawSearch);
	const record: Record<string, string> = {};
	params.forEach((value, key) => {
		record[key] = value;
	});
	return validateArticleRouteSearch(record);
}

function readLocationSnapshot(): LocationSnapshot {
	const pathname = typeof window !== 'undefined' ? window.location.pathname : '/';
	const rawSearch = typeof window !== 'undefined' ? window.location.search : '';
	if (
		currentSnapshot &&
		currentSnapshot.pathname === pathname &&
		currentSnapshot.rawSearch === rawSearch
	) {
		return currentSnapshot;
	}
	const search =
		currentSnapshot && currentSnapshot.rawSearch === rawSearch
			? currentSnapshot.search
			: parseRawSearch(rawSearch);
	currentSnapshot = { pathname, rawSearch, search };
	return currentSnapshot;
}

function notifyLocationListeners() {
	readLocationSnapshot();
	for (const listener of listeners) {
		listener();
	}
}

function ensurePopstateListener() {
	if (popstateInstalled || typeof window === 'undefined') return;
	popstateInstalled = true;
	window.addEventListener('popstate', notifyLocationListeners);
}

function subscribeLocation(listener: () => void): () => void {
	ensurePopstateListener();
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function serializeSearch(search?: ArticleRouteSearch): string {
	if (!search) return '';
	const params = new URLSearchParams();
	if (search.savedOnly) params.set('savedOnly', 'true');
	if (search.feedId) params.set('feedId', search.feedId);
	if (search.categoryId) params.set('categoryId', search.categoryId);
	if (search.q) params.set('q', search.q);
	if (search.searchScope) params.set('searchScope', search.searchScope);
	const encoded = params.toString();
	return encoded ? `?${encoded}` : '';
}

function buildTargetUrl(options: NavigateOptions): string {
	let pathname: string;
	if (options.to === '.') {
		pathname = typeof window !== 'undefined' ? window.location.pathname : '/';
	} else if (options.to === '/articles/$articleId') {
		pathname = `/articles/${encodeURIComponent(options.params?.articleId ?? '')}`;
	} else {
		pathname = options.to;
	}
	return `${pathname}${serializeSearch(options.search)}`;
}

export const appRouter: AppRouter = {
	navigate(options) {
		if (typeof window === 'undefined') return;
		const nextUrl = buildTargetUrl(options);
		const currentUrl = `${window.location.pathname}${window.location.search}`;
		if (nextUrl === currentUrl) return;
		if (options.replace) {
			window.history.replaceState(null, '', nextUrl);
		} else {
			window.history.pushState(null, '', nextUrl);
		}
		notifyLocationListeners();
	},
	history: {
		back() {
			if (typeof window !== 'undefined') {
				window.history.back();
			}
		},
	},
};

const RouterContext = createContext<AppRouter>(appRouter);
const OutletContext = createContext<ReactNode>(null);

export function useRouter(): AppRouter {
	return useContext(RouterContext);
}

export function useRouterPathname(): string {
	return useSyncExternalStore(
		subscribeLocation,
		() => readLocationSnapshot().pathname,
		() => '/',
	);
}

export function useArticleRouteSearch(): ArticleRouteSearch {
	return useSyncExternalStore(
		subscribeLocation,
		() => readLocationSnapshot().search,
		() => ({}),
	);
}

export function Outlet() {
	return useContext(OutletContext);
}

export function AppRouterShell({
	router = appRouter,
	outlet,
	children,
}: {
	router?: AppRouter;
	outlet: ReactNode;
	children: ReactNode;
}) {
	return (
		<RouterContext.Provider value={router}>
			<OutletContext.Provider value={outlet}>{children}</OutletContext.Provider>
		</RouterContext.Provider>
	);
}

interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
	to: '/' | '/stats' | '/admin';
	search?: ArticleRouteSearch;
}

export function Link({ to, search, onClick, target, children, ...rest }: LinkProps) {
	const router = useRouter();
	const href = `${to}${serializeSearch(search)}`;

	function handleClick(event: MouseEvent<HTMLAnchorElement>) {
		onClick?.(event);
		if (
			event.defaultPrevented ||
			event.button !== 0 ||
			event.metaKey ||
			event.altKey ||
			event.ctrlKey ||
			event.shiftKey ||
			(target && target !== '_self')
		) {
			return;
		}
		event.preventDefault();
		router.navigate({ to, search });
	}

	return (
		<a href={href} target={target} onClick={handleClick} {...rest}>
			{children}
		</a>
	);
}
