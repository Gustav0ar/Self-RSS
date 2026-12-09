import type { ApiListResponse, ArticleDetail, ArticleListItem } from '@self-feed/shared';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import {
	findArticleItemInContainer,
	getListResponseIndex,
	iterMatchingQueryData,
	patchInfiniteArticleReadState,
	setListResponseIndex,
	updateExactQuery,
	updateMatchingQueries,
} from './article-cache-index';
import { type ArticleQueryParams, articleQueryKey } from './cache-query-helpers';

export function updateArticleListResponseReadState(
	response: ApiListResponse<ArticleListItem>,
	articleId: string,
	read: boolean,
): ApiListResponse<ArticleListItem> {
	const index = getListResponseIndex(response);
	const pos = index.get(articleId);
	if (pos === undefined) return response;
	if (pos >= 0) {
		const current = response.data[pos];
		if (!current || current.id !== articleId || current.isRead === read) return response;
		const data = response.data.slice();
		data[pos] = { ...current, isRead: read };
		const next = { ...response, data };
		setListResponseIndex(next, index);
		return next;
	}

	let changed = false;
	const data = response.data.map((article) => {
		if (article.id !== articleId || article.isRead === read) return article;
		changed = true;
		return { ...article, isRead: read };
	});
	return changed ? { ...response, data } : response;
}

export function updateArticleReadStateInCachedQuery(
	value: unknown,
	articleId: string,
	read: boolean,
): unknown {
	if (!value || typeof value !== 'object') return value;

	if ('pages' in value && Array.isArray(value.pages)) {
		const container = value as { pages: unknown[] };
		const fast = patchInfiniteArticleReadState(container, articleId, read);
		if (fast !== undefined) return fast;

		let changed = false;
		const pages = container.pages.map((page) => {
			if (page && typeof page === 'object' && 'data' in page && Array.isArray(page.data)) {
				const next = updateArticleListResponseReadState(
					page as ApiListResponse<ArticleListItem>,
					articleId,
					read,
				);
				if (next !== page) changed = true;
				return next;
			}
			return page;
		});
		return changed ? { ...value, pages } : value;
	}

	if ('data' in value && Array.isArray(value.data)) {
		return updateArticleListResponseReadState(
			value as ApiListResponse<ArticleListItem>,
			articleId,
			read,
		);
	}

	return value;
}

export function updateFeedArticlesReadStateInCachedQuery(
	value: unknown,
	feedIds: Set<string>,
	removeReadArticles = false,
): unknown {
	if (!value || typeof value !== 'object') return value;

	if ('pages' in value && Array.isArray(value.pages)) {
		let changed = false;
		const pages = value.pages.map((page) => {
			const next = updateFeedArticlesReadStateInCachedQuery(page, feedIds, removeReadArticles);
			if (next !== page) changed = true;
			return next;
		});
		return changed ? { ...value, pages } : value;
	}

	if ('data' in value && Array.isArray(value.data)) {
		let changed = false;
		const data = value.data.flatMap((article) => {
			if (
				!article ||
				typeof article !== 'object' ||
				!('feedId' in article) ||
				!feedIds.has(String(article.feedId))
			) {
				return [article];
			}
			if (removeReadArticles) {
				changed = true;
				return [];
			}
			if ('isRead' in article && article.isRead === true) return [article];
			changed = true;
			return [{ ...article, isRead: true }];
		});
		return changed ? { ...value, data } : value;
	}

	return value;
}

export function articleSnapshotFromCachedQuery(
	value: unknown,
	articleId: string,
): { feedId: string; isRead: boolean } | null {
	if (!value || typeof value !== 'object') return null;

	if ('id' in value && value.id === articleId && 'feedId' in value && 'isRead' in value) {
		return { feedId: String(value.feedId), isRead: Boolean(value.isRead) };
	}

	const fast = findArticleItemInContainer(value, articleId);
	if (fast !== undefined) return fast ? { feedId: fast.feedId, isRead: fast.isRead } : null;

	if ('pages' in value && Array.isArray(value.pages)) {
		for (const page of value.pages) {
			const snapshot = articleSnapshotFromCachedQuery(page, articleId);
			if (snapshot) return snapshot;
		}
	}

	if ('data' in value && Array.isArray(value.data)) {
		const article = (value as ApiListResponse<ArticleListItem>).data.find(
			(item) => item?.id === articleId,
		);
		if (article) return { feedId: article.feedId, isRead: article.isRead };
	}

	return null;
}

export function findCachedArticleSnapshot(
	qc: QueryClient,
	articleId: string,
): { feedId: string; isRead: boolean } | null {
	const detailSnapshot = articleSnapshotFromCachedQuery(
		qc.getQueryData(articleQueryKey(articleId)),
		articleId,
	);
	if (detailSnapshot) return detailSnapshot;

	for (const data of iterMatchingQueryData(qc, ['articles'])) {
		const snapshot = articleSnapshotFromCachedQuery(data, articleId);
		if (snapshot) return snapshot;
	}
	for (const data of iterMatchingQueryData(qc, ['search'])) {
		const snapshot = articleSnapshotFromCachedQuery(data, articleId);
		if (snapshot) return snapshot;
	}
	return null;
}

export function isUnreadOnlyArticlesQuery(queryKey: QueryKey) {
	if (queryKey[0] !== 'articles') return false;
	const params = queryKey[1];
	if (params && typeof params === 'object' && !Array.isArray(params)) {
		return Boolean((params as ArticleQueryParams).unreadOnly);
	}
	return queryKey[3] === true;
}

export function updateArticleQueries(
	qc: QueryClient,
	updater: (queryKey: QueryKey, value: unknown) => unknown,
) {
	updateMatchingQueries(qc, ['articles'], (value, queryKey) => updater(queryKey, value));
}

export function applyArticleReadState(qc: QueryClient, articleId: string, read: boolean) {
	updateExactQuery(qc, articleQueryKey(articleId), (value) => {
		const article = value as ArticleDetail | undefined;
		return article && article.isRead !== read ? { ...article, isRead: read } : value;
	});
	updateArticleQueries(qc, (_queryKey, value) =>
		updateArticleReadStateInCachedQuery(value, articleId, read),
	);
	updateMatchingQueries(qc, ['search'], (value) =>
		updateArticleReadStateInCachedQuery(value, articleId, read),
	);
}

export function updateOpenArticleByFeed(qc: QueryClient, feedIds: Set<string>) {
	updateMatchingQueries(qc, ['article'], (value) => {
		const article = value as ArticleDetail | undefined;
		return article?.feedId && feedIds.has(article.feedId) && !article.isRead
			? { ...article, isRead: true }
			: value;
	});
}
