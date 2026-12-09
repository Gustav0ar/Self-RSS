import type { ArticleDetail } from '@self-feed/shared';
import type { QueryClient } from '@tanstack/react-query';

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

export function enqueueArticleHtmlPrewarm(details: readonly ArticleDetail[]): void {
	if (!registeredHtmlPrewarmer) return;
	for (const detail of details) {
		if (!detail.contentHtml) continue;
		if (pendingPrewarmQueue.length >= 4) pendingPrewarmQueue.shift();
		pendingPrewarmQueue.push({ html: detail.contentHtml, title: detail.title });
	}
	schedulePrewarmDrain(250);
}

export function getWarmingArticleIds(qc: QueryClient): Set<string> {
	let set = warmingArticleIdsByClient.get(qc);
	if (!set) {
		set = new Set();
		warmingArticleIdsByClient.set(qc, set);
	}
	return set;
}

export function preloadImages(qc: QueryClient, urls: readonly (string | null | undefined)[]) {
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
