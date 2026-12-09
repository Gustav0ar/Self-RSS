import type { ArticleDetail } from '@self-feed/shared';
import type { RefObject } from 'react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useEnrichArticle } from '@/hooks/queries';

/** Tracks whether the viewport meets the 2xl wide-reader breakpoint (1536px). */
export function useIsWideReaderViewport(): boolean {
	const [isWide, setIsWide] = useState(() =>
		typeof window !== 'undefined' && typeof window.matchMedia === 'function'
			? window.matchMedia('(min-width: 1536px)').matches
			: false,
	);
	useEffect(() => {
		if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
		const mql = window.matchMedia('(min-width: 1536px)');
		setIsWide(mql.matches);
		const onChange = (event: MediaQueryListEvent) => setIsWide(event.matches);
		mql.addEventListener('change', onChange);
		return () => mql.removeEventListener('change', onChange);
	}, []);
	return isWide;
}

const ENRICHMENT_SELECTION_DELAY_MS = 300;

export function useSelectedArticleEnrichment(
	articleId: string | null,
	article: ArticleDetail | undefined,
) {
	const { mutate: enrichArticle } = useEnrichArticle();
	const requestedArticleId = useRef<string | null>(null);

	useEffect(() => {
		if (!articleId || article?.id !== articleId) {
			requestedArticleId.current = null;
			return;
		}
		if (
			!['feed_ready', 'enrichment_pending'].includes(article.contentStatus) ||
			!article.canonicalUrl ||
			requestedArticleId.current === articleId
		) {
			return;
		}

		// Avoid spending enrichment capacity on articles crossed during rapid keyboard
		// navigation. Visible-row warming still covers the near queue, and a selection
		// that remains active briefly gets the same on-demand enrichment behavior.
		const timeoutId = window.setTimeout(() => {
			requestedArticleId.current = articleId;
			enrichArticle(articleId, {
				// Keep the attempt latched on failure. Mutation state rerenders immediately,
				// so resetting here would create an unbounded request loop. Selecting the
				// article again after navigating away creates an intentional retry boundary.
				onError: () => undefined,
			});
		}, ENRICHMENT_SELECTION_DELAY_MS);

		return () => window.clearTimeout(timeoutId);
	}, [articleId, article?.id, article?.contentStatus, article?.canonicalUrl, enrichArticle]);
}

export function useReaderScrollProgress(
	articleId: string | null,
	onCompleted?: (articleId: string) => void,
) {
	const scrollerRef = useRef<HTMLDivElement | null>(null);
	const scrollProgressRef = useRef<HTMLDivElement | null>(null);
	const scrollProgressFrame = useRef<number | null>(null);
	const activeArticleIdRef = useRef<string | null>(articleId);
	const onCompletedRef = useRef(onCompleted);
	const completionStateRef = useRef({
		minimumReadTimeReached: false,
		completionRecorded: false,
		completionRatio: 0,
	});
	activeArticleIdRef.current = articleId;
	onCompletedRef.current = onCompleted;

	useLayoutEffect(() => {
		if (!articleId) return;
		const node = scrollerRef.current;
		if (!node) return;

		if (node.scrollTop !== 0) {
			node.scrollTop = 0;
		}
		if (scrollProgressFrame.current != null) {
			if (typeof window.cancelAnimationFrame === 'function') {
				window.cancelAnimationFrame(scrollProgressFrame.current);
			}
			scrollProgressFrame.current = null;
		}
		if (scrollProgressRef.current) {
			scrollProgressRef.current.style.transform = 'scaleX(0)';
		}
	}, [articleId]);

	// Keep one scroll listener and one ResizeObserver for the lifetime of the
	// mounted scroller instead of tearing down and triggering a forced layout on every j/k switch.
	const hasArticle = articleId !== null;
	useEffect(() => {
		if (!hasArticle) return;
		const node = scrollerRef.current;
		if (!node) return;

		const recordCompletion = () => {
			const state = completionStateRef.current;
			const currentId = activeArticleIdRef.current;
			if (
				!currentId ||
				state.completionRecorded ||
				!state.minimumReadTimeReached ||
				state.completionRatio < 0.9
			) {
				return;
			}
			state.completionRecorded = true;
			onCompletedRef.current?.(currentId);
		};

		const updateProgress = () => {
			scrollProgressFrame.current = null;
			const max = node.scrollHeight - node.clientHeight;
			const ratio = max <= 0 ? 0 : Math.min(1, Math.max(0, node.scrollTop / max));
			completionStateRef.current.completionRatio = max <= 0 ? 1 : ratio;
			if (scrollProgressRef.current) {
				scrollProgressRef.current.style.transform = `scaleX(${ratio})`;
			}
			recordCompletion();
		};

		const scheduleProgressUpdate = () => {
			if (scrollProgressFrame.current != null) return;
			if (typeof window.requestAnimationFrame !== 'function') {
				updateProgress();
				return;
			}
			scrollProgressFrame.current = window.requestAnimationFrame(updateProgress);
		};

		let ignoreInitialResize = true;
		const handleResize = () => {
			if (ignoreInitialResize) {
				ignoreInitialResize = false;
				return;
			}
			scheduleProgressUpdate();
		};

		node.addEventListener('scroll', scheduleProgressUpdate, { passive: true });
		const observer =
			typeof ResizeObserver !== 'undefined' ? new ResizeObserver(handleResize) : null;
		observer?.observe(node);
		return () => {
			node.removeEventListener('scroll', scheduleProgressUpdate);
			if (scrollProgressFrame.current != null) {
				if (typeof window.cancelAnimationFrame === 'function') {
					window.cancelAnimationFrame(scrollProgressFrame.current);
				}
				scrollProgressFrame.current = null;
			}
			observer?.disconnect();
		};
	}, [hasArticle]);

	useEffect(() => {
		if (!articleId) return;
		completionStateRef.current = {
			minimumReadTimeReached: false,
			completionRecorded: false,
			completionRatio: 0,
		};
		const timer = window.setTimeout(() => {
			const node = scrollerRef.current;
			if (!node || activeArticleIdRef.current !== articleId) return;
			const state = completionStateRef.current;
			state.minimumReadTimeReached = true;
			const max = node.scrollHeight - node.clientHeight;
			state.completionRatio = max <= 0 ? 1 : Math.min(1, Math.max(0, node.scrollTop / max));
			if (!state.completionRecorded && state.completionRatio >= 0.9) {
				state.completionRecorded = true;
				onCompletedRef.current?.(articleId);
			}
		}, 5_000);
		return () => window.clearTimeout(timer);
	}, [articleId]);

	return { scrollerRef, scrollProgressRef };
}

export function useTwitterEmbedResize(scrollerRef: RefObject<HTMLDivElement | null>) {
	useEffect(() => {
		const handleMessage = (event: MessageEvent) => {
			if (event.origin !== 'https://platform.twitter.com') {
				return;
			}

			const data = event.data;
			if (data?.['twttr.embed']?.method !== 'twttr.private.resize') {
				return;
			}

			const rawHeight = data['twttr.embed'].params?.[0]?.height;
			if (typeof rawHeight !== 'number' || !Number.isFinite(rawHeight)) {
				return;
			}
			const height = Math.round(Math.min(Math.max(rawHeight, 120), 4000));

			const tweetId = data['twttr.embed'].params?.[0]?.data?.tweet_id;
			const root = scrollerRef.current;
			if (!root) return;

			const iframes = root.querySelectorAll<HTMLIFrameElement>(
				'iframe[src*="platform.twitter.com"]',
			);

			for (const iframe of iframes) {
				const iframeTweetId = iframe.src.match(/[?&]id=(\d+)/)?.[1];
				const matchesTweetId = Boolean(
					tweetId && iframeTweetId && String(tweetId) === String(iframeTweetId),
				);
				if (event.source !== null) {
					if (iframe.contentWindow !== event.source) continue;
					if (tweetId && iframeTweetId && !matchesTweetId) continue;
				} else if (!matchesTweetId) {
					continue;
				}

				iframe.style.height = `${height}px`;
				const parent = iframe.parentElement;
				if (parent) {
					parent.style.height = 'auto';
				}
			}
		};

		window.addEventListener('message', handleMessage);
		return () => {
			window.removeEventListener('message', handleMessage);
		};
	}, [scrollerRef]);
}
