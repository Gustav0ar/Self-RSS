import type {
	ApiListResponse,
	ApiResponse,
	ArticleDetail,
	ArticleDetailBatchResponse,
	ArticleListItem,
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
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { ApiClientError, apiFetch } from '@/lib/api';
import { ARTICLE_LIMITS, REFRESH_INTERVALS } from '@/lib/constants';
import {
	flushOfflineArticleMutations,
	hasPendingArticleStateMutation,
	queueArticleStateMutation,
	restoreOfflineArticle,
} from '@/lib/offline-store';
import {
	beginArticleMutation,
	finishArticleMutation,
	getSavedMutationSnapshot,
	settledArticleState,
	updateSavedMutationReadState,
} from './article-mutation-rollback';
import { findCachedArticleListItem } from './article-saved-cache-updates';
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

async function fetchArticleDetailsBatch(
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

const MAX_PRELOADED_IMAGE_URLS = 500;
const preloadedImagesByClient = new WeakMap<QueryClient, Set<string>>();
/** Shared across warming hooks per QueryClient so visible + next-article warmers don't double-fetch. */
const warmingArticleIdsByClient = new WeakMap<QueryClient, Set<string>>();

type ArticleHtmlPrewarmer = (dirty: string | null | undefined, articleTitle?: string) => string;
let registeredHtmlPrewarmer: ArticleHtmlPrewarmer | null = null;
const pendingPrewarmQueue: Array<{ html: string; title: string }> = [];
let prewarmTimer: ReturnType<typeof setTimeout> | null = null;

/** Registers the reader HTML sanitizer once its lazy chunk loads so warmed articles pre-sanitize during idle time. */
export function registerArticleHtmlPrewarmer(fn: ArticleHtmlPrewarmer): void {
	registeredHtmlPrewarmer = fn;
	schedulePrewarmDrain();
}

function schedulePrewarmDrain(delayMs = 250): void {
	if (!registeredHtmlPrewarmer || pendingPrewarmQueue.length === 0) return;
	if (prewarmTimer !== null) clearTimeout(prewarmTimer);
	prewarmTimer = setTimeout(() => {
		prewarmTimer = null;
		const run = () => {
			const prewarmer = registeredHtmlPrewarmer;
			if (!prewarmer) return;
			const next = pendingPrewarmQueue.shift();
			if (next) {
				try {
					prewarmer(next.html, next.title);
				} catch {
					// Best-effort warming must never disrupt navigation.
				}
			}
			if (pendingPrewarmQueue.length > 0) schedulePrewarmDrain(80);
		};
		if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
			window.requestIdleCallback(run, { timeout: 500 });
		} else {
			run();
		}
	}, delayMs);
}

function enqueueArticleHtmlPrewarm(details: readonly ArticleDetail[]): void {
	if (!registeredHtmlPrewarmer) return;
	for (const detail of details) {
		if (!detail.contentHtml) continue;
		if (pendingPrewarmQueue.length >= 4) pendingPrewarmQueue.shift();
		pendingPrewarmQueue.push({ html: detail.contentHtml, title: detail.title });
	}
	schedulePrewarmDrain(250);
}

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

function getWarmingArticleIds(qc: QueryClient): Set<string> {
	let set = warmingArticleIdsByClient.get(qc);
	if (!set) {
		set = new Set();
		warmingArticleIdsByClient.set(qc, set);
	}
	return set;
}

function preloadImages(qc: QueryClient, urls: readonly (string | null | undefined)[]) {
	if (typeof Image === 'undefined') return;
	if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
	let seen = preloadedImagesByClient.get(qc);
	if (!seen) {
		seen = new Set();
		preloadedImagesByClient.set(qc, seen);
	}
	for (const url of new Set(urls.filter((value): value is string => !!value))) {
		if (seen.has(url)) continue;
		if (seen.size >= MAX_PRELOADED_IMAGE_URLS) {
			const oldest = seen.values().next().value;
			if (oldest !== undefined) seen.delete(oldest);
		}
		seen.add(url);
		const image = new Image();
		image.decoding = 'async';
		image.referrerPolicy = 'no-referrer';
		image.onerror = () => {
			seen.delete(url);
		};
		image.src = url;
	}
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
	options: { enabled?: boolean } = {},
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
		initialData: () => buildSavedArticlesFallback(qc, params),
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
			try {
				if (!navigator.onLine) throw new TypeError('Offline');
				return await fetchArticle(articleId, signal);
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
				queryFn: ({ signal }) => fetchArticle(articleId, signal),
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

			for (const id of idsToWarm) warmingIds.add(id);

			void (async () => {
				try {
					const details = await fetchArticleDetailsBatch(idsToWarm);
					for (const detail of details) {
						qc.setQueryData(articleQueryKey(detail.id), detail);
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

			for (const id of uncachedIds) warmingIds.add(id);
			void fetchArticleDetailsBatch(uncachedIds)
				.then((fetched) => {
					for (const detail of fetched) {
						qc.setQueryData(articleQueryKey(detail.id), detail);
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

export function useMarkRead() {
	const qc = useQueryClient();
	return useMutation({
		// The mutation persists its own outbox before attempting network delivery.
		networkMode: 'always',
		mutationFn: async ({ articleId, read }: { articleId: string; read: boolean }) => {
			await queueArticleStateMutation('read', articleId, read, 'manual');
			return flushOfflineArticleMutations();
		},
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
			);
			notifyManager.batch(() => {
				reconcileArticleReadState(qc, articleId, read);
			});
			return baseline;
		},
		onError: async (_error, { articleId }, baseline) => {
			if (await hasPendingArticleStateMutation(articleId, 'read')) return;
			if (baseline?.state !== undefined) reconcileArticleReadState(qc, articleId, baseline.state);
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
			notifyManager.batch(() => {
				qc.invalidateQueries({ queryKey: ['feeds'], refetchType: 'none' });
				qc.invalidateQueries({ queryKey: ['categories'], refetchType: 'none' });
				qc.invalidateQueries({ queryKey: ['stats'], refetchType: 'none' });
			});
		},
	});
}

export function useSetArticleSaved() {
	const qc = useQueryClient();
	return useMutation({
		networkMode: 'always',
		mutationFn: async ({ articleId, saved }: { articleId: string; saved: boolean }) => {
			await queueArticleStateMutation('saved', articleId, saved);
			return flushOfflineArticleMutations();
		},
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
			const baseline = beginArticleMutation(qc, articleId, 'saved', snapshot?.isSaved, snapshot);
			applyArticleSavedState(qc, articleId, saved);
			return baseline;
		},
		onError: async (_error, { articleId }, baseline) => {
			if (await hasPendingArticleStateMutation(articleId, 'saved')) return;
			if (baseline?.state !== undefined)
				applyArticleSavedState(qc, articleId, baseline.state, baseline.snapshot);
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
			qc.invalidateQueries({ queryKey: ['articles'], refetchType: 'none' });
		},
	});
}

export function useMarkAllRead() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: (data: { feedId?: string; categoryId?: string }) =>
			apiFetch('/articles/mark-all-read', {
				method: 'PATCH',
				body: JSON.stringify(data),
			}),
		onSuccess: () => {
			invalidateReaderQueries(qc);
		},
	});
}
