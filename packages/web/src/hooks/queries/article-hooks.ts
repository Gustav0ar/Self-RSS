import type {
	ApiListResponse,
	ApiResponse,
	ArticleDetail,
	ArticleDetailBatchResponse,
	ArticleListItem,
	ArticleMutationBatch,
} from '@self-feed/shared';
import {
	type InfiniteData,
	notifyManager,
	type QueryClient,
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import { ApiClientError, apiFetch } from '@/lib/api';
import { ARTICLE_LIMITS, REFRESH_INTERVALS } from '@/lib/constants';
import {
	flushOfflineArticleMutations,
	getPendingArticleStateMutation,
	hasPendingArticleStateMutation,
	OfflineWriteError,
	queueArticleStateMutation,
	readingSession,
	restoreOfflineArticle,
	sendUnqueuedArticleMutation,
} from '@/lib/offline-store';
import {
	beginArticleMutation,
	finishArticleMutation,
	getArticleMutationSeq,
	getSavedMutationSnapshot,
	projectArticleDetailWithLocalState,
	settledArticleState,
	storeWarmedArticleDetail,
	updateSavedMutationReadState,
} from './article-mutation-rollback';
import { findCachedArticleListItem } from './article-saved-cache-updates';
import {
	enqueueArticleHtmlPrewarm,
	getWarmingArticleIds,
	preloadImages,
	registerArticleHtmlPrewarmer,
} from './article-warming-helpers';
import {
	type ArticleQueryParams,
	applyArticleReadState,
	applyArticleSavedState,
	applyStatsDelta,
	applyUnreadCountDelta,
	articleQueryKey,
	buildArticleSearchParams,
	findActiveQueryKey,
	findCachedArticleSnapshot,
	infiniteArticleQueryKey,
	invalidateReaderQueries,
} from './cache-utils';

function fetchArticle(articleId: string, signal?: AbortSignal) {
	return apiFetch<ApiResponse<ArticleDetail>>(
		`/articles/detail?id=${encodeURIComponent(articleId)}`,
		{ signal },
	).then((r) => r.data);
}

export async function fetchArticleDetailsBatch(
	articleIds: readonly string[],
	signal?: AbortSignal,
): Promise<ArticleDetail[]> {
	if (articleIds.length === 0) return [];
	if (articleIds.length === 1) {
		const single = await fetchArticle(articleIds[0]!, signal);
		return [single];
	}
	try {
		const response = await apiFetch<ApiResponse<ArticleDetailBatchResponse>>('/articles/details', {
			method: 'POST',
			body: JSON.stringify({ articleIds }),
			signal,
		});
		return response.data.articles;
	} catch (error) {
		// Fall back cleanly if talking to an older backend during a rolling deploy.
		if (error instanceof ApiClientError && (error.status === 404 || error.status === 405)) {
			const settled = await Promise.allSettled(articleIds.map((id) => fetchArticle(id, signal)));
			return settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
		}
		throw error;
	}
}

function isArticleFreshInCache(qc: QueryClient, articleId: string, staleTime: number): boolean {
	const state = qc.getQueryState<ArticleDetail>(articleQueryKey(articleId));
	if (!state?.data) return false;
	return Date.now() - state.dataUpdatedAt < staleTime;
}

function enrichArticle(articleId: string) {
	return apiFetch<ApiResponse<{ success: boolean; reason?: string }>>(
		`/articles/${articleId}/enrich`,
		{
			method: 'POST',
		},
	).then((r) => r.data);
}

export { registerArticleHtmlPrewarmer };

function cancelIfFetching(
	qc: QueryClient,
	keys: readonly (readonly unknown[] | null | undefined)[],
): Promise<void> | undefined {
	let pending: Promise<void>[] | null = null;
	for (const queryKey of keys) {
		if (!queryKey) continue;
		if (qc.isFetching({ queryKey }) > 0) {
			if (!pending) pending = [];
			pending.push(qc.cancelQueries({ queryKey }));
		}
	}
	return pending ? Promise.all(pending).then(() => undefined) : undefined;
}

// --- Articles ---

export type { ArticleQueryParams };

function articleItemsFromCachedValue(value: unknown): ArticleListItem[] {
	if (!value || typeof value !== 'object') return [];
	if ('pages' in value && Array.isArray(value.pages)) {
		return value.pages.flatMap(articleItemsFromCachedValue);
	}
	if ('data' in value && Array.isArray(value.data)) {
		return value.data.filter(
			(item): item is ArticleListItem =>
				!!item &&
				typeof item === 'object' &&
				'id' in item &&
				typeof item.id === 'string' &&
				'isSaved' in item &&
				item.isSaved === true,
		);
	}
	return [];
}

export function buildSavedArticlesFallback(
	qc: QueryClient,
	params: ArticleQueryParams,
): InfiniteData<ApiListResponse<ArticleListItem>, string | null> | undefined {
	if (!params.savedOnly || params.categoryId) return undefined;
	const byId = new Map<string, ArticleListItem>();
	for (const [, items] of qc.getQueriesData<ArticleListItem[]>({ queryKey: ['offline-saved'] })) {
		for (const item of items ?? []) byId.set(item.id, item);
	}
	for (const [, value] of qc.getQueriesData({ queryKey: ['articles'] })) {
		for (const article of articleItemsFromCachedValue(value)) byId.set(article.id, article);
	}
	for (const [, value] of qc.getQueriesData<ArticleDetail>({ queryKey: ['article'] })) {
		if (!value?.isSaved) continue;
		byId.set(value.id, {
			id: value.id,
			feedId: value.feedId,
			feedTitle: value.feedTitle,
			feedFaviconUrl: value.feedFaviconUrl,
			canonicalUrl: value.canonicalUrl,
			title: value.title,
			author: value.author,
			excerpt: value.excerpt,
			heroImageUrl: value.heroImageUrl,
			publishedAt: value.publishedAt,
			displayedAt: value.publishedAt ?? value.fetchedAt,
			isRead: value.isRead,
			isSaved: true,
			contentStatus: value.contentStatus,
			contentVersion: value.contentVersion,
		});
	}
	const direction = params.sort === 'oldest' ? 1 : -1;
	const data = [...byId.values()]
		.filter(
			(article) =>
				(!params.feedId || article.feedId === params.feedId) &&
				(!params.unreadOnly || !article.isRead),
		)
		.sort(
			(left, right) =>
				direction *
				(left.displayedAt ?? left.publishedAt ?? '').localeCompare(
					right.displayedAt ?? right.publishedAt ?? '',
				),
		);
	if (data.length === 0) return undefined;
	return {
		pages: [{ data, cursor: null, hasMore: false }],
		pageParams: [null],
	};
}

export function useArticles(params: ArticleQueryParams = {}) {
	const qs = buildArticleSearchParams(params, params.cursor);
	return useQuery({
		queryKey: ['articles', params],
		queryFn: ({ signal }) =>
			apiFetch<ApiListResponse<ArticleListItem>>(`/articles${qs ? `?${qs}` : ''}`, {
				signal,
			}),
		// Optimistic UI: show cached data immediately, refresh in background
		placeholderData: (prev) => prev,
		staleTime: REFRESH_INTERVALS.ARTICLE_STALE_MS, // Consider data fresh for 30s to avoid unnecessary refetches
		gcTime: REFRESH_INTERVALS.CACHE_GC_MS, // Keep in cache for 5 minutes
	});
}

export function useInfiniteArticles(
	params: ArticleQueryParams = {},
	options: { enabled?: boolean; savedFallback?: boolean } = {},
) {
	const qc = useQueryClient();
	const handledCursorError = useRef<unknown>(null);
	const limit = params.limit ?? 30;
	const queryKey = useMemo(
		() =>
			infiniteArticleQueryKey({
				feedId: params.feedId,
				categoryId: params.categoryId,
				unreadOnly: params.unreadOnly,
				savedOnly: params.savedOnly,
				sort: params.sort,
				limit,
			}),
		[params.feedId, params.categoryId, params.unreadOnly, params.savedOnly, params.sort, limit],
	);
	const query = useInfiniteQuery({
		queryKey,
		initialPageParam: null as string | null,
		enabled: options.enabled ?? true,
		queryFn: ({ pageParam, signal }) => {
			const qs = buildArticleSearchParams(
				{
					...params,
					limit,
				},
				pageParam,
			);
			return apiFetch<ApiListResponse<ArticleListItem>>(`/articles${qs ? `?${qs}` : ''}`, {
				signal,
			});
		},
		getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.cursor : undefined),
		// Offline rows have no usable server cursor. Keep all retained matches in one page.
		initialData: () =>
			options.savedFallback === false ? undefined : buildSavedArticlesFallback(qc, params),
		initialDataUpdatedAt: 0,
	});
	useEffect(() => {
		const error = query.error;
		if (
			error &&
			error !== handledCursorError.current &&
			typeof error === 'object' &&
			'code' in error &&
			error.code === 'CURSOR_RESET_REQUIRED'
		) {
			handledCursorError.current = error;
			void qc.resetQueries({ queryKey, exact: true });
		}
	}, [qc, query.error, queryKey]);
	return query;
}

export function useArticle(articleId: string | null) {
	const queryClient = useQueryClient();
	return useQuery({
		queryKey: articleId ? articleQueryKey(articleId) : ['article', null],
		networkMode: 'always',
		queryFn: async ({ signal }) => {
			if (!articleId) throw new Error('No article selected');
			const startSeq = getArticleMutationSeq(queryClient);
			try {
				if (!navigator.onLine) throw new TypeError('Offline');
				const detail = await fetchArticle(articleId, signal);
				return projectArticleDetailWithLocalState(queryClient, detail, startSeq);
			} catch (error) {
				if (signal.aborted || (error instanceof ApiClientError && error.status < 500)) throw error;
				await restoreOfflineArticle(queryClient, articleId);
				signal.throwIfAborted();
				const cached = queryClient.getQueryData<ArticleDetail>(articleQueryKey(articleId));
				if (cached) return cached;
				throw error;
			}
		},
		enabled: !!articleId,
	});
}

export function usePrefetchArticle() {
	const qc = useQueryClient();
	return useCallback(
		(articleId: string) =>
			qc.prefetchQuery({
				queryKey: articleQueryKey(articleId),
				queryFn: async ({ signal }) => {
					const startSeq = getArticleMutationSeq(qc);
					const detail = await fetchArticle(articleId, signal);
					return projectArticleDetailWithLocalState(qc, detail, startSeq);
				},
				staleTime: 1000 * 60,
			}),
		[qc],
	);
}

export function useEnrichArticle() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: enrichArticle,
		onSuccess: (_result, articleId) => {
			qc.invalidateQueries({ queryKey: ['article', articleId] });
		},
	});
}

export function useWarmNextArticles() {
	const qc = useQueryClient();

	return useCallback(
		(articleIds: readonly string[]) => {
			const warmingIds = getWarmingArticleIds(qc);
			const idsToWarm = Array.from(new Set(articleIds.filter(Boolean)))
				.slice(0, ARTICLE_LIMITS.WARM_LIMIT)
				.filter(
					(id) =>
						!warmingIds.has(id) &&
						!isArticleFreshInCache(qc, id, ARTICLE_LIMITS.DETAIL_WARM_STALE_MS),
				);

			if (idsToWarm.length === 0) return;

			const startSeq = getArticleMutationSeq(qc);
			for (const id of idsToWarm) warmingIds.add(id);

			void (async () => {
				try {
					const details = await fetchArticleDetailsBatch(idsToWarm);
					for (const detail of details) {
						storeWarmedArticleDetail(qc, detail, startSeq);
					}
					enqueueArticleHtmlPrewarm(details);
					preloadImages(
						qc,
						details.flatMap((detail) => [
							detail.heroImageUrl,
							...detail.media.filter((item) => item.type === 'image').map((item) => item.url),
						]),
					);
				} catch {
					// Background warming should never surface as reader UI noise.
				} finally {
					for (const id of idsToWarm) warmingIds.delete(id);
				}
			})();
		},
		[qc],
	);
}

export function useWarmVisibleArticles() {
	const qc = useQueryClient();
	const lastCandidateKey = useRef('');
	const enrichmentRequestedArticleIds = useRef(new Set<string>());

	return useCallback(
		(candidates: readonly { id: string; heroImageUrl: string | null }[]) => {
			const unique = Array.from(
				new Map(candidates.map((article) => [article.id, article])).values(),
			)
				.filter((article) => article.id)
				.slice(0, 4);
			const candidateKey = unique.map((article) => article.id).join('|');
			if (!candidateKey || candidateKey === lastCandidateKey.current) return;
			lastCandidateKey.current = candidateKey;
			preloadImages(
				qc,
				unique.map((article) => article.heroImageUrl),
			);

			const warmingIds = getWarmingArticleIds(qc);
			const uncachedIds = unique
				.map((article) => article.id)
				.filter(
					(id) =>
						!warmingIds.has(id) &&
						!isArticleFreshInCache(qc, id, ARTICLE_LIMITS.DETAIL_WARM_STALE_MS),
				);
			const cachedDetails = unique
				.map((article) => qc.getQueryData<ArticleDetail>(articleQueryKey(article.id)))
				.filter((detail): detail is ArticleDetail => detail != null);

			const handleDetails = (details: ArticleDetail[]) => {
				preloadImages(
					qc,
					details.flatMap((detail) => [
						detail.heroImageUrl,
						...detail.media.filter((item) => item.type === 'image').map((item) => item.url),
					]),
				);
				for (const detail of details) {
					if (
						detail.contentStatus === 'enrichment_pending' &&
						!enrichmentRequestedArticleIds.current.has(detail.id)
					) {
						enrichmentRequestedArticleIds.current.add(detail.id);
						void enrichArticle(detail.id).catch(() => undefined);
					}
				}
			};

			if (uncachedIds.length === 0) {
				handleDetails(cachedDetails);
				return;
			}

			const startSeq = getArticleMutationSeq(qc);
			for (const id of uncachedIds) warmingIds.add(id);
			void fetchArticleDetailsBatch(uncachedIds)
				.then((fetched) => {
					for (const detail of fetched) {
						storeWarmedArticleDetail(qc, detail, startSeq);
					}
					enqueueArticleHtmlPrewarm(fetched);
					handleDetails([...cachedDetails, ...fetched]);
				})
				.catch(() => undefined)
				.finally(() => {
					for (const id of uncachedIds) warmingIds.delete(id);
				});
		},
		[qc],
	);
}

function reconcileArticleReadState(qc: QueryClient, articleId: string, read: boolean) {
	const current =
		findCachedArticleSnapshot(qc, articleId) ?? getSavedMutationSnapshot(qc, articleId);
	applyArticleReadState(qc, articleId, read);
	updateSavedMutationReadState(qc, articleId, read);
	if (current && current.isRead !== read) {
		applyUnreadCountDelta(qc, current.feedId, read ? -1 : 1);
		applyStatsDelta(qc, read ? -1 : 1, read ? 1 : -1);
	}
}

export const GroupedCopies = createContext<ReadonlyMap<string, readonly string[]> | undefined>(
	undefined,
);

async function submitArticleState(...args: Parameters<typeof queueArticleStateMutation>) {
	const session = readingSession();
	try {
		await queueArticleStateMutation(...args);
	} catch (error) {
		if (!session || !(error instanceof OfflineWriteError)) throw error;
		return sendUnqueuedArticleMutation(session, ...args);
	}
	return flushOfflineArticleMutations();
}

type MarkReadInput = {
	articleId: string;
	read: boolean;
	source?: ArticleMutationBatch['mutations'][number]['source'];
};

export function useMarkRead(groups?: ReadonlyMap<string, readonly string[]>) {
	const qc = useQueryClient();
	const inherited = useContext(GroupedCopies);
	const copies = useRef(groups ?? inherited);
	copies.current = groups ?? inherited;
	const mutation = useMutation({
		networkMode: 'always',
		mutationFn: ({ articleId, read, source = 'manual' }: MarkReadInput) =>
			submitArticleState('read', articleId, read, source),
		onMutate: async ({ articleId, read }) => {
			const activeArticlesKey = findActiveQueryKey(qc, ['articles']);
			const cancelPromise = cancelIfFetching(qc, [
				articleQueryKey(articleId),
				activeArticlesKey,
				['search'],
				['feeds'],
				['categories'],
			]);
			if (cancelPromise) await cancelPromise;
			const baseline = beginArticleMutation(
				qc,
				articleId,
				'read',
				(findCachedArticleSnapshot(qc, articleId) ?? getSavedMutationSnapshot(qc, articleId))
					?.isRead,
				null,
				read,
			);
			notifyManager.batch(() => {
				reconcileArticleReadState(qc, articleId, read);
			});
			return baseline;
		},
		onError: async (_error, { articleId }, baseline) => {
			const pending = await getPendingArticleStateMutation(articleId, 'read');
			const state = pending?.desiredState ?? baseline?.state;
			if (state !== undefined) reconcileArticleReadState(qc, articleId, state);
		},
		onSuccess: async (results, { articleId }, baseline) => {
			const state = settledArticleState(results, articleId, 'read', baseline);
			if (state === undefined) return;
			const current =
				findCachedArticleSnapshot(qc, articleId) ?? getSavedMutationSnapshot(qc, articleId);
			if (current?.isRead === state) return;
			if (await hasPendingArticleStateMutation(articleId, 'read')) return;
			reconcileArticleReadState(qc, articleId, state);
		},
		onSettled: (_data, _error, { articleId }, baseline) => {
			finishArticleMutation(qc, articleId, 'read', baseline);
			const cache = qc.getQueryCache();
			const keysToInvalidate: readonly (readonly unknown[])[] = [
				['feeds'],
				['categories'],
				['stats'],
			];
			const staleKeys = keysToInvalidate.filter((key) => {
				const q = cache.find({ queryKey: key, exact: true });
				return q !== undefined && !q.state.isInvalidated;
			});
			if (staleKeys.length > 0) {
				notifyManager.batch(() => {
					for (const queryKey of staleKeys) {
						qc.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
					}
				});
			}
		},
	});
	const send = mutation.mutate;
	const mutate = useCallback<typeof send>(
		(input, options) => {
			send(input, options);
			if (input.read)
				for (const articleId of copies.current?.get(input.articleId) ?? [])
					send({ ...input, articleId });
		},
		[send],
	);
	return { ...mutation, mutate };
}

export function useSetArticleSaved() {
	const qc = useQueryClient();
	return useMutation({
		networkMode: 'always',
		mutationFn: ({ articleId, saved }: { articleId: string; saved: boolean }) =>
			submitArticleState('saved', articleId, saved),
		onMutate: async ({ articleId, saved }) => {
			const cancelPromise = cancelIfFetching(qc, [
				articleQueryKey(articleId),
				['articles'],
				['search'],
			]);
			if (cancelPromise) await cancelPromise;

			const previousArticle = qc.getQueryData<ArticleDetail>(articleQueryKey(articleId));
			if (saved && previousArticle) {
				preloadImages(qc, [
					previousArticle.heroImageUrl,
					...previousArticle.media.filter((item) => item.type === 'image').map((item) => item.url),
				]);
			}
			const snapshot = findCachedArticleListItem(qc, articleId);
			const baseline = beginArticleMutation(
				qc,
				articleId,
				'saved',
				snapshot?.isSaved,
				snapshot,
				saved,
			);
			applyArticleSavedState(qc, articleId, saved);
			return baseline;
		},
		onError: async (_error, { articleId }, baseline) => {
			const pending = await getPendingArticleStateMutation(articleId, 'saved');
			const state = pending?.desiredState ?? baseline?.state;
			if (state !== undefined) applyArticleSavedState(qc, articleId, state, baseline?.snapshot);
		},
		onSuccess: async (results, { articleId }, baseline) => {
			const state = settledArticleState(results, articleId, 'saved', baseline);
			if (state === undefined) return;
			const current = findCachedArticleListItem(qc, articleId);
			if (current?.isSaved === state) return;
			if (await hasPendingArticleStateMutation(articleId, 'saved')) return;
			applyArticleSavedState(qc, articleId, state, baseline?.snapshot);
		},
		onSettled: (_data, _error, { articleId }, baseline) => {
			finishArticleMutation(qc, articleId, 'saved', baseline);
			const articles = qc.getQueryCache().findAll({ queryKey: ['articles'] });
			if (articles.some((q) => !q.state.isInvalidated)) {
				qc.invalidateQueries({ queryKey: ['articles'], refetchType: 'none' });
			}
		},
	});
}

export function useMarkAllRead() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: (data: { feedId?: string; categoryId?: string }) =>
			apiFetch<ApiResponse<{ markedCount: number; undoId?: string }>>('/articles/mark-all-read', {
				method: 'PATCH',
				body: JSON.stringify(data),
			}),
		onSuccess: () => {
			invalidateReaderQueries(qc);
		},
	});
}
