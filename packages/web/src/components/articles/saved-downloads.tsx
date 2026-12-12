import { ARTICLE_DETAIL_BATCH_LIMIT } from '@self-feed/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { fetchArticleDetailsBatch, useInfiniteArticles } from '@/hooks/queries/article-hooks';
import {
	getArticleMutationSeq,
	storeWarmedArticleDetail,
} from '@/hooks/queries/article-mutation-rollback';
import { hasSavedText, persistQueryClient, readOfflineSnapshot } from '@/lib/offline-store';
import { useOfflineArticleIds } from '@/providers/offline-status';

export function SavedDownloads({
	background,
	onlyDownloads,
	onFilter,
	userId,
	offline,
	visible,
}: {
	background: boolean;
	onlyDownloads: boolean;
	onFilter: (value: boolean) => void;
	userId: string;
	offline: boolean;
	visible: boolean;
}) {
	const qc = useQueryClient();
	const cached = useOfflineArticleIds();
	const [ready, setReady] = useState(visible);
	const [manual, startManual] = useState(false);
	const enabled = background || manual;
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		if (ready) return;
		const timer = setTimeout(() => setReady(true), 2000);
		return () => clearTimeout(timer);
	}, [ready]);
	// Keep the background query separate so it never refetches every page of a long Saved list.
	const fullLibrary = visible || manual;
	const { data, fetchNextPage, isFetching, hasNextPage, isError, refetch } = useInfiniteArticles(
		{ savedOnly: true, limit: fullLibrary ? 30 : 10, sort: 'latest', unreadOnly: false },
		{ enabled: !offline && (visible || (enabled && ready)), savedFallback: fullLibrary },
	);
	const processed = useRef<NonNullable<typeof data>['pages']>([]);
	const items = useMemo(
		() => data?.pages.flatMap((page) => page.data.filter((item) => item.isSaved)) ?? [],
		[data],
	);
	useEffect(() => {
		if (!enabled || offline || (!visible && !ready) || isFetching || isError || !data) return;
		const pages = data.pages;
		const controller = new AbortController();
		const { signal } = controller;
		async function download() {
			setFailed(false);
			await readOfflineSnapshot(userId);
			signal.throwIfAborted();
			// A refetch must recheck evictions. Pagination only checks the appended page.
			const previous = processed.current;
			const appended =
				previous.length + 1 === pages.length && previous.every((page, i) => page === pages[i]);
			const candidates = appended ? (pages.at(-1)?.data ?? []) : items;
			const missing = candidates.filter(
				(item) => item.isSaved && !hasSavedText(userId, item.id, item.contentVersion),
			);
			for (let i = 0; i < missing.length; i += ARTICLE_DETAIL_BATCH_LIMIT) {
				const ids = missing.slice(i, i + ARTICLE_DETAIL_BATCH_LIMIT).map((item) => item.id);
				const seq = getArticleMutationSeq(qc);
				const details = await fetchArticleDetailsBatch(ids, signal);
				signal.throwIfAborted();
				for (const detail of details) storeWarmedArticleDetail(qc, detail, seq);
				await persistQueryClient(qc, userId);
				signal.throwIfAborted();
			}
			processed.current = pages;
			if (hasNextPage && fullLibrary) await fetchNextPage();
			else startManual(false);
		}
		void download().catch(() => {
			if (!signal.aborted) {
				setFailed(true);
				startManual(false);
			}
		});
		return () => controller.abort();
	}, [
		fullLibrary,
		enabled,
		data,
		items,
		offline,
		visible,
		ready,
		qc,
		userId,
		hasNextPage,
		isFetching,
		isError,
		fetchNextPage,
	]);
	if (!visible) return null;
	const count = items.filter((item) => cached?.has(item.id)).length;
	return (
		<div className="flex items-center gap-3 border-t border-border pt-2 text-xs">
			<span role="status">
				{count} of {items.length}
				{hasNextPage ? '+' : ''} saved texts offline
			</span>
			<button
				type="button"
				aria-pressed={onlyDownloads}
				className="ml-auto text-primary"
				onClick={() => onFilter(!onlyDownloads)}
			>
				{onlyDownloads ? 'Show all saved' : 'Offline only'}
			</button>
			{!offline && (!background || failed || isError || count < items.length) && (
				<button
					type="button"
					className="text-primary"
					disabled={isFetching || (manual && !isError)}
					onClick={() => {
						startManual(true);
						processed.current = [];
						void refetch();
					}}
				>
					{background || failed || isError ? 'Retry downloads' : 'Download now'}
				</button>
			)}
		</div>
	);
}
