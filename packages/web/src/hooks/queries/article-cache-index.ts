import type {
	ApiListResponse,
	ArticleListItem,
	CategoryWithCounts,
	FeedWithCounts,
} from '@self-feed/shared';
import type { QueryClient, QueryKey } from '@tanstack/react-query';

/** Fast direct `query.setState` on real QueryClient; falls back to `setQueriesData` on test stubs. */
export function updateMatchingQueries(
	qc: QueryClient,
	queryKey: QueryKey,
	updater: (value: unknown, queryKey: QueryKey) => unknown,
): void {
	if (typeof qc.getQueryCache === 'function') {
		const now = Date.now();
		for (const query of qc.getQueryCache().findAll({ queryKey })) {
			const value = query.state.data;
			const next = updater(value, query.queryKey);
			if (next !== value) query.setState({ data: next, dataUpdatedAt: now });
		}
		return;
	}
	qc.setQueriesData({ queryKey }, (value) => updater(value, queryKey));
}

export function updateExactQuery(
	qc: QueryClient,
	queryKey: QueryKey,
	updater: (value: unknown) => unknown,
): void {
	if (typeof qc.getQueryCache === 'function') {
		const query = qc.getQueryCache().find({ queryKey, exact: true });
		if (!query) return;
		const value = query.state.data;
		const next = updater(value);
		if (next !== value) query.setState({ data: next, dataUpdatedAt: Date.now() });
		return;
	}
	qc.setQueryData(queryKey, updater);
}

export function iterMatchingQueryData(qc: QueryClient, queryKey: QueryKey): unknown[] {
	if (typeof qc.getQueryCache === 'function') {
		return qc
			.getQueryCache()
			.findAll({ queryKey })
			.map((q) => q.state.data);
	}
	return qc.getQueriesData({ queryKey }).map(([, data]) => data);
}

// Packed positional index (pageIndex << 16 | itemIndex), or -1 if articleId appears multiple times.
const infiniteArticleIndex = new WeakMap<object, Map<string, number>>();
const listResponseIndex = new WeakMap<object, Map<string, number>>();
const feedListIndex = new WeakMap<readonly unknown[], Map<string, number>>();
const categoryTreeFeedPathIndex = new WeakMap<readonly unknown[], Map<string, number[]>>();

export const INFINITE_INDEX_OVERFLOW = '__overflow__';

export function getListResponseIndex(
	response: ApiListResponse<ArticleListItem>,
): Map<string, number> {
	let map = listResponseIndex.get(response);
	if (map) return map;
	map = new Map<string, number>();
	const items = response.data;
	for (let i = 0; i < items.length; i += 1) {
		const id = items[i]!.id;
		map.set(id, map.has(id) ? -1 : i);
	}
	listResponseIndex.set(response, map);
	return map;
}

export function setListResponseIndex(target: object, index: Map<string, number>): void {
	listResponseIndex.set(target, index);
}

export function getInfiniteArticleIndex(container: { pages: unknown[] }): Map<string, number> {
	let map = infiniteArticleIndex.get(container);
	if (map) return map;
	map = new Map<string, number>();
	const pages = container.pages;
	for (let p = 0; p < pages.length; p += 1) {
		const page = pages[p];
		if (!page || typeof page !== 'object' || !('data' in page) || !Array.isArray(page.data)) {
			continue;
		}
		const items = page.data as ArticleListItem[];
		if (items.length >= 65_536) {
			map.clear();
			map.set(INFINITE_INDEX_OVERFLOW, -1);
			break;
		}
		for (let i = 0; i < items.length; i += 1) {
			const id = items[i]!.id;
			map.set(id, map.has(id) ? -1 : (p << 16) | i);
		}
	}
	infiniteArticleIndex.set(container, map);
	return map;
}

export function setInfiniteArticleIndex(target: object, index: Map<string, number>): void {
	infiniteArticleIndex.set(target, index);
}

/** Fast O(1) read-state patch for an infinite-query pages container; returns `undefined` if a full scan is needed. */
export function patchInfiniteArticleReadState(
	value: { pages: unknown[] },
	articleId: string,
	read: boolean,
): unknown {
	const index = getInfiniteArticleIndex(value);
	const packed = index.get(articleId);
	if (packed === undefined && !index.has(INFINITE_INDEX_OVERFLOW)) return value;
	if (packed === undefined || packed < 0) return undefined;
	const pageIdx = packed >>> 16;
	const itemIdx = packed & 0xffff;
	const page = value.pages[pageIdx] as ApiListResponse<ArticleListItem> | undefined;
	const item = page?.data?.[itemIdx];
	if (!page || !item || item.id !== articleId) return undefined;
	if (item.isRead === read) return value;
	const nextData = page.data.slice();
	nextData[itemIdx] = { ...item, isRead: read };
	const nextPages = value.pages.slice();
	nextPages[pageIdx] = { ...page, data: nextData };
	const next = { ...value, pages: nextPages };
	infiniteArticleIndex.set(next, index);
	return next;
}

export function findArticleItemInContainer(
	value: object,
	articleId: string,
): ArticleListItem | null | undefined {
	if ('pages' in value && Array.isArray(value.pages)) {
		const container = value as { pages: unknown[] };
		const index = getInfiniteArticleIndex(container);
		const packed = index.get(articleId);
		if (packed !== undefined && packed >= 0) {
			const page = container.pages[packed >>> 16] as ApiListResponse<ArticleListItem> | undefined;
			const item = page?.data?.[packed & 0xffff];
			if (item?.id === articleId) return item;
		}
		return packed === undefined && !index.has(INFINITE_INDEX_OVERFLOW) ? null : undefined;
	}
	if ('data' in value && Array.isArray(value.data)) {
		const response = value as ApiListResponse<ArticleListItem>;
		const pos = getListResponseIndex(response).get(articleId);
		if (pos !== undefined && pos >= 0) {
			const item = response.data[pos];
			if (item?.id === articleId) return item;
		}
		return pos === undefined ? null : undefined;
	}
	return undefined;
}

export function getFeedListIndex(list: readonly unknown[]): Map<string, number> {
	let map = feedListIndex.get(list);
	if (map) return map;
	map = new Map<string, number>();
	for (let i = 0; i < list.length; i += 1) {
		const item = list[i];
		if (typeof item === 'object' && item !== null && 'id' in item && 'unreadCount' in item) {
			const id = (item as FeedWithCounts).id;
			map.set(id, map.has(id) ? -1 : i);
		}
	}
	feedListIndex.set(list, map);
	return map;
}

export function setFeedListIndex(list: readonly unknown[], index: Map<string, number>): void {
	feedListIndex.set(list, index);
}

function indexCategoryTreeFeeds(
	nodes: readonly unknown[],
	prefix: number[],
	out: Map<string, number[]>,
): void {
	for (let i = 0; i < nodes.length; i += 1) {
		const node = nodes[i];
		if (typeof node !== 'object' || node === null || !('id' in node) || !('unreadCount' in node)) {
			continue;
		}
		const cat = node as CategoryWithCounts;
		const path = [...prefix, i];
		if (Array.isArray(cat.feeds)) {
			for (let f = 0; f < cat.feeds.length; f += 1) {
				const feed = cat.feeds[f];
				if (feed && typeof feed === 'object' && 'id' in feed) {
					out.set(feed.id, [...path, f]);
				}
			}
		}
		if (Array.isArray(cat.children) && cat.children.length > 0) {
			indexCategoryTreeFeeds(cat.children, path, out);
		}
	}
}

export function getCategoryTreeFeedPaths(list: readonly unknown[]): Map<string, number[]> {
	let map = categoryTreeFeedPathIndex.get(list);
	if (map) return map;
	map = new Map<string, number[]>();
	indexCategoryTreeFeeds(list, [], map);
	categoryTreeFeedPathIndex.set(list, map);
	return map;
}

export function setCategoryTreeFeedPaths(
	list: readonly unknown[],
	paths: Map<string, number[]>,
): void {
	categoryTreeFeedPathIndex.set(list, paths);
}
