import type { CategoryWithCounts, FeedWithCounts, StatsResponse } from '@self-feed/shared';
import type { QueryClient } from '@tanstack/react-query';
import {
	getCategoryTreeFeedPaths,
	getFeedListIndex,
	iterMatchingQueryData,
	setCategoryTreeFeedPaths,
	setFeedListIndex,
	updateExactQuery,
	updateMatchingQueries,
} from './article-cache-index';

export function isFeedWithCounts(obj: unknown): obj is FeedWithCounts {
	return typeof obj === 'object' && obj !== null && 'id' in obj && 'unreadCount' in obj;
}

export function isCategoryWithCounts(obj: unknown): obj is CategoryWithCounts {
	return typeof obj === 'object' && obj !== null && 'id' in obj && 'unreadCount' in obj;
}

export function updateFeedUnreadCount(value: unknown, feedId: string, delta: number): unknown {
	if (!Array.isArray(value)) return value;
	const index = getFeedListIndex(value);
	const pos = index.get(feedId);
	if (pos === undefined) return value;
	if (pos >= 0) {
		const feed = value[pos];
		if (!isFeedWithCounts(feed) || feed.id !== feedId) return value;
		const nextCount = Math.max(0, Number(feed.unreadCount ?? 0) + delta);
		const next = value.slice();
		next[pos] = { ...feed, unreadCount: nextCount };
		setFeedListIndex(next, index);
		return next;
	}

	let changed = false;
	const feeds = value.map((feed) => {
		if (!isFeedWithCounts(feed) || feed.id !== feedId) return feed;
		changed = true;
		const unreadCount = Math.max(0, Number(feed.unreadCount ?? 0) + delta);
		return { ...feed, unreadCount };
	});
	return changed ? feeds : value;
}

export function setFeedUnreadCount(value: unknown, feedId: string, unreadCount: number): unknown {
	if (!Array.isArray(value)) return value;
	let changed = false;
	const feeds = value.map((feed) => {
		if (!feed || typeof feed !== 'object' || !('id' in feed) || feed.id !== feedId) return feed;
		changed = true;
		return { ...feed, unreadCount };
	});
	return changed ? feeds : value;
}

/**
 * Single-pass path-cloning update that adjusts both the target feed's unread count
 * and every ancestor category's unread count along its path without walking the tree.
 */
function applyFeedAndAncestorUnreadDelta(
	value: unknown,
	feedId: string,
	delta: number,
): { next: unknown; matched: boolean } {
	if (!Array.isArray(value)) return { next: value, matched: false };
	const paths = getCategoryTreeFeedPaths(value);
	const path = paths.get(feedId);
	if (!path || path.length < 2) return { next: value, matched: false };

	const feedIdx = path[path.length - 1]!;
	const updateLevel = (nodes: CategoryWithCounts[], depth: number): CategoryWithCounts[] => {
		const catIdx = path[depth]!;
		const node = nodes[catIdx];
		if (!isCategoryWithCounts(node)) return nodes;
		const nextNodes = nodes.slice();
		const nextCategoryUnread = Math.max(0, Number(node.unreadCount ?? 0) + delta);
		if (depth === path.length - 2) {
			const feeds = node.feeds?.slice() ?? [];
			const feed = feeds[feedIdx];
			if (feed && feed.id === feedId) {
				feeds[feedIdx] = {
					...feed,
					unreadCount: Math.max(0, Number(feed.unreadCount ?? 0) + delta),
				};
			}
			nextNodes[catIdx] = { ...node, feeds, unreadCount: nextCategoryUnread };
		} else {
			const children = updateLevel(node.children ?? [], depth + 1);
			nextNodes[catIdx] = { ...node, children, unreadCount: nextCategoryUnread };
		}
		return nextNodes;
	};

	const next = updateLevel(value as CategoryWithCounts[], 0);
	setCategoryTreeFeedPaths(next, paths);
	return { next, matched: true };
}

export function updateCategoryTreeFeedUnreadCount(
	value: unknown,
	feedId: string,
	updater: (current: number) => number,
): unknown {
	if (!Array.isArray(value)) return value;
	let changed = false;
	const updateCategory = (category: unknown): unknown => {
		if (!isCategoryWithCounts(category)) return category;
		const node = category;
		let feedsChanged = false;
		const feeds = Array.isArray(node.feeds)
			? node.feeds.map((feed) => {
					if (!feed || typeof feed !== 'object' || feed.id !== feedId) return feed;
					feedsChanged = true;
					const unreadCount = Math.max(0, updater(Number(feed.unreadCount ?? 0)));
					return { ...feed, unreadCount };
				})
			: node.feeds;

		let childChanged = false;
		const children = Array.isArray(node.children)
			? node.children.map((child) => {
					const nextChild = updateCategory(child);
					if (nextChild !== child) childChanged = true;
					return nextChild;
				})
			: node.children;

		if (!feedsChanged && !childChanged) return category;
		changed = true;
		return { ...node, feeds, children };
	};

	const categories = value.map((category) => updateCategory(category));
	return changed ? categories : value;
}

function findFeedInCategories(categories: unknown, feedId: string): FeedWithCounts | null {
	if (!Array.isArray(categories)) return null;
	for (const category of categories) {
		if (!isCategoryWithCounts(category)) continue;
		const feed = category.feeds?.find((item) => item.id === feedId);
		if (feed) return feed;
		const nested = findFeedInCategories(category.children, feedId);
		if (nested) return nested;
	}
	return null;
}

export function findCachedFeed(qc: QueryClient, feedId: string): { categoryId: string } | null {
	for (const data of iterMatchingQueryData(qc, ['feeds'])) {
		if (!Array.isArray(data)) continue;
		const pos = getFeedListIndex(data).get(feedId);
		if (pos !== undefined && pos >= 0) {
			const item = data[pos] as FeedWithCounts;
			if (item?.id === feedId) return { categoryId: item.categoryId };
		}
		if (pos === undefined) continue;
		const feed = data.find(
			(item): item is FeedWithCounts =>
				item && typeof item === 'object' && 'id' in item && item.id === feedId,
		);
		if (feed) return { categoryId: feed.categoryId };
	}

	for (const data of iterMatchingQueryData(qc, ['categories'])) {
		const feed = findFeedInCategories(data, feedId);
		if (feed) return { categoryId: feed.categoryId };
	}
	return null;
}

export function updateCategoryUnreadCount(
	value: unknown,
	categoryId: string,
	delta: number,
): unknown {
	if (!Array.isArray(value)) return value;
	let changed = false;
	const updateCategory = (category: unknown): unknown => {
		if (!isCategoryWithCounts(category)) return category;
		const node = category;
		let childChanged = false;
		const children = Array.isArray(node.children)
			? node.children.map((child) => {
					const nextChild = updateCategory(child);
					if (nextChild !== child) childChanged = true;
					return nextChild;
				})
			: node.children;
		const isTarget = node.id === categoryId;
		if (!isTarget && !childChanged) return category;
		changed = true;
		const unreadCount = Math.max(0, Number(node.unreadCount ?? 0) + delta);
		return { ...node, children, unreadCount };
	};
	const categories = value.map((category) => updateCategory(category));
	return changed ? categories : value;
}

export function applyUnreadCountDelta(qc: QueryClient, feedId: string, delta: number) {
	if (delta === 0) return;
	let fallbackCategoryId: string | null | undefined;

	updateMatchingQueries(qc, ['feeds'], (value) => updateFeedUnreadCount(value, feedId, delta));

	updateMatchingQueries(qc, ['categories'], (value) => {
		const fast = applyFeedAndAncestorUnreadDelta(value, feedId, delta);
		if (fast.matched) return fast.next;
		if (fallbackCategoryId === undefined) {
			fallbackCategoryId = findCachedFeed(qc, feedId)?.categoryId ?? null;
		}
		const withFeed = updateCategoryTreeFeedUnreadCount(value, feedId, (current) => current + delta);
		return fallbackCategoryId
			? updateCategoryUnreadCount(withFeed, fallbackCategoryId, delta)
			: withFeed;
	});
}

export function applyStatsDelta(qc: QueryClient, unreadDelta: number, readDelta: number) {
	updateExactQuery(qc, ['stats'], (value) => {
		const stats = value as StatsResponse | undefined;
		if (!stats) return value;
		return {
			...stats,
			totalUnread: Math.max(0, stats.totalUnread + unreadDelta),
			totalRead: Math.max(0, stats.totalRead + readDelta),
		};
	});
}

export function cachedUnreadCountForFeed(qc: QueryClient, feedId: string) {
	for (const value of iterMatchingQueryData(qc, ['feeds'])) {
		if (!Array.isArray(value)) continue;
		const pos = getFeedListIndex(value).get(feedId);
		if (pos !== undefined && pos >= 0) {
			const feed = value[pos] as FeedWithCounts;
			if (feed?.id === feedId) return Math.max(0, Number(feed.unreadCount ?? 0));
		}
	}

	for (const data of iterMatchingQueryData(qc, ['categories'])) {
		const feed = findFeedInCategories(data, feedId);
		if (feed) return Math.max(0, Number(feed.unreadCount ?? 0));
	}
	return 0;
}
