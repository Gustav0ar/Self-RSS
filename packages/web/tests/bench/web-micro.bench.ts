import 'fake-indexeddb/auto';
import { writeFileSync } from 'node:fs';
import type {
	ApiListResponse,
	ArticleDetail,
	ArticleListItem,
	ArticleMutationBatch,
	CategoryWithCounts,
	FeedWithCounts,
	MarkReadInput,
} from '@self-feed/shared';
import { QueryClient } from '@tanstack/react-query';
import { describe, it, vi } from 'vitest';
import {
	type BenchmarkMetric,
	measureAsync,
	measureSync,
	summarizeSamples,
} from '../../../../benchmarks/lib/stats.js';
import { mergeRetainedReadArticles } from '../../src/components/articles/feed-view-model';
import { applyArticleReadState } from '../../src/hooks/queries/article-cache-updates';
import { applyUnreadCountDelta } from '../../src/hooks/queries/unread-count-cache';
import {
	clearOfflineState,
	flushOfflineArticleMutations,
	persistQueryClient,
	queueArticleStateMutation,
	readOfflineSnapshot,
	setOfflineSessionUser,
} from '../../src/lib/offline-store';
import { sanitizeArticleHtml } from '../../src/lib/sanitize-article';

const USER_ID = 'bench-user-1';

function buildHeavyArticleHtml(index: number): string {
	const sections: string[] = [];
	for (let s = 0; s < 14; s += 1) {
		sections.push(`
			<section class="article-section">
				<div class="wrapper-outer"><div class="wrapper-inner"><div class="empty-spacer">   </div></div></div>
				<h2>Section ${s}: Deep Dive Into Browser Rendering #${index}</h2>
				<p>Paragraph ${s} explains layout thrashing, style invalidation, DOM sanitization, and IndexedDB serialization costs in modern single-page applications. Visit <a href="https://example.com/articles/${index}/${s}">reference ${s}</a> for benchmarks.</p>
				<figure>
					<a href="https://cdn.example.com/full/${index}-${s}.jpg">
						<img src="https://cdn.example.com/thumb/${index}-${s}.jpg" alt="Diagram ${index}-${s}" width="800" height="450" />
					</a>
					<figcaption>Figure ${s}: Latency trace</figcaption>
				</figure>
				<table><thead><tr><th>Metric</th><th>Before</th><th>After</th></tr></thead><tbody><tr><td>Parse</td><td>12ms</td><td>3ms</td></tr><tr><td>Commit</td><td>18ms</td><td>4ms</td></tr></tbody></table>
				<div><span></span></div>
			</section>
		`);
	}
	return `<article>
		<h1>Heavy Article Title ${index}</h1>
		<p>Lead summary paragraph for article ${index}.</p>
		<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ?si=tracking" width="560" height="315"></iframe>
		${sections.join('\n')}
	</article>`;
}

function makeArticleListItem(index: number, feedId: string, baseMs: number): ArticleListItem {
	const iso = new Date(baseMs - index * 60_000).toISOString();
	return {
		id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
		feedId,
		feedTitle: `Feed ${index % 50}`,
		title: `Benchmark Article ${index}`,
		feedFaviconUrl: null,
		canonicalUrl: `https://example.com/articles/${index}`,
		author: `Author ${index % 8}`,
		excerpt: `Short summary excerpt for benchmark article ${index}.`,
		heroImageUrl: `https://cdn.example.com/hero-${index % 20}.jpg`,
		publishedAt: iso,
		displayedAt: iso,
		isRead: index % 3 === 0,
		isSaved: index % 10 === 0,
		readRevision: 1,
		savedRevision: 0,
		contentStatus: 'full_ready',
		contentVersion: 1,
	};
}

function makeArticleDetail(index: number, feedId: string, baseMs: number): ArticleDetail {
	const item = makeArticleListItem(index, feedId, baseMs);
	const html = buildHeavyArticleHtml(index).slice(0, 10_000);
	return {
		...item,
		guid: item.id,
		hash: item.id,
		feedSiteUrl: null,
		isEnriched: true,
		enrichmentQueuedAt: null,
		enrichmentAttemptedAt: null,
		enrichedAt: null,
		enrichmentError: null,
		contentHtml: html,
		contentText: `Full readable content text for article ${index}. `.repeat(40),
		fetchedAt: item.publishedAt ?? new Date(baseMs).toISOString(),
		media: [
			{
				id: `media-${index}`,
				type: 'image',
				url: item.heroImageUrl ?? 'https://cdn.example.com/hero.jpg',
				provider: 'unknown',
				articleId: item.id,
				embedUrl: null,
				width: 800,
				height: 450,
				position: 0,
			},
		],
	};
}

function buildCategoryTree(
	categoryCount: number,
	feedsPerCat: number,
): {
	categories: CategoryWithCounts[];
	feeds: FeedWithCounts[];
} {
	const categories: CategoryWithCounts[] = [];
	const feeds: FeedWithCounts[] = [];
	for (let c = 0; c < categoryCount; c += 1) {
		const catId = `cat-${c}`;
		const catFeeds: FeedWithCounts[] = [];
		for (let f = 0; f < feedsPerCat; f += 1) {
			const idx = c * feedsPerCat + f;
			const feed: FeedWithCounts = {
				id: `feed-${idx}`,
				categoryId: catId,
				title: `Feed ${idx}`,
				feedUrl: `https://feed-${idx}.example.com/rss.xml`,
				siteUrl: `https://feed-${idx}.example.com`,
				description: null,
				faviconUrl: null,
				lifecycleStatus: 'active',
				userId: USER_ID,
				pollingIntervalMinutes: 60,
				lastSyncedAt: '2026-12-09T12:00:00.000Z',
				syncStatus: 'idle',
				lastSyncError: null,
				lastSyncErrorAt: null,
				updatedAt: '2026-12-09T12:00:00.000Z',
				unreadCount: 25,
				createdAt: '2026-10-01T00:00:00.000Z',
			};
			catFeeds.push(feed);
			feeds.push(feed);
		}
		categories.push({
			id: catId,
			userId: USER_ID,
			createdAt: '2026-10-01T00:00:00.000Z',
			updatedAt: '2026-12-09T12:00:00.000Z',
			parentCategoryId: null,
			name: `Category ${c}`,
			slug: `category-${c}`,
			sortOrder: c,
			unreadCount: feedsPerCat * 25,
			feedCount: feedsPerCat,
			feeds: catFeeds,
			children: [],
		});
	}
	return { categories, feeds };
}

describe('web micro benchmarks', () => {
	it('runs all frontend micro benchmarks and writes JSON output', async () => {
		const metrics: BenchmarkMetric[] = [];
		const baseMs = Date.UTC(2026, 11, 9, 12, 0, 0);

		// 1. sanitizeArticleHtml cold (20 distinct heavy articles)
		const heavyHtmls = Array.from({ length: 20 }, (_, i) => ({
			html: buildHeavyArticleHtml(i),
			title: `Heavy Article Title ${i}`,
		}));
		let coldSalt = 0;
		metrics.push(
			measureSync(
				'micro.sanitizeArticleHtml.cold20',
				() => {
					coldSalt += 1;
					for (const item of heavyHtmls) {
						// Append a tiny unique comment so cold benchmark always measures uncached sanitization
						sanitizeArticleHtml(`${item.html}<!-- cold-${coldSalt} -->`, item.title);
					}
				},
				{ warmup: 1, iterations: 5 },
			),
		);

		// 2. sanitizeArticleHtml repeat (revisiting same 20 articles)
		for (const item of heavyHtmls) {
			sanitizeArticleHtml(item.html, item.title);
		}
		metrics.push(
			measureSync(
				'micro.sanitizeArticleHtml.repeat20',
				() => {
					for (const item of heavyHtmls) {
						sanitizeArticleHtml(item.html, item.title);
					}
				},
				{ warmup: 2, iterations: 8 },
			),
		);

		// 3. Offline IndexedDB persistQueryClient + readOfflineSnapshot (250 cached articles ~2.5MB)
		const userId = USER_ID;
		setOfflineSessionUser(userId);
		await clearOfflineState();
		const persistQc = new QueryClient();
		for (let i = 0; i < 250; i += 1) {
			const detail = makeArticleDetail(i, `feed-${i % 50}`, baseMs);
			persistQc.setQueryData(['article', detail.id], detail);
		}
		metrics.push(
			await measureAsync(
				'micro.offlinePersist250',
				async () => {
					await persistQueryClient(persistQc, userId);
				},
				{ warmup: 1, iterations: 5 },
			),
		);

		metrics.push(
			await measureAsync(
				'micro.offlineSnapshotRead250',
				async () => {
					const snap = await readOfflineSnapshot(userId, undefined);
					if (snap.articleIds.size < 200) {
						throw new Error(`Expected >=200 cached articleIds, got ${snap.articleIds.size}`);
					}
				},
				{ warmup: 1, iterations: 6 },
			),
		);
		// Measure writes and IndexedDB reads separately from the warm mirror paths above.
		const changed = makeArticleDetail(0, 'feed-0', baseMs);
		metrics.push(
			await measureAsync(
				'micro.offlinePersistChanged250',
				async () => {
					persistQc.setQueryData<ArticleDetail>(['article', changed.id], (article) => {
						if (!article) throw new Error('Expected a cached article');
						return { ...article, isRead: !article.isRead };
					});
					await persistQueryClient(persistQc, userId);
				},
				{ warmup: 1, iterations: 10 },
			),
		);
		metrics.push(
			await measureAsync(
				'micro.offlineSnapshotReload250',
				async () => {
					setOfflineSessionUser(null);
					setOfflineSessionUser(userId);
					const snapshot = await readOfflineSnapshot(userId);
					if (!snapshot.articleIds.has(changed.id) || snapshot.articleIds.size < 200) {
						throw new Error('IndexedDB snapshot is incomplete');
					}
				},
				{ warmup: 1, iterations: 10 },
			),
		);
		// Queue outside the timer. The local responder isolates acknowledgement and storage costs.
		const replayTimes: number[] = [];
		const replayRequests: number[] = [];
		const responder = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
			const body = JSON.parse(String(init?.body)) as ArticleMutationBatch | MarkReadInput;
			if ('read' in body) {
				return Response.json({
					data: {
						read: body.read,
						revision: (body.baseRevision ?? 0) + 1,
						conflict: false,
						success: true,
					},
				});
			}
			const { mutations } = body;
			return Response.json({
				data: mutations.map(({ mutationId, kind, desiredState, baseRevision }) => ({
					mutationId,
					result: { [kind]: desiredState, revision: (baseRevision ?? 0) + 1, conflict: false },
				})),
			});
		});
		try {
			const ids = Array.from({ length: 20 }, () => crypto.randomUUID());
			for (let run = 0; run < 11; run++) {
				for (const id of ids) await queueArticleStateMutation('read', id, run % 2 === 0);
				responder.mockClear();
				const start = performance.now();
				const results = await flushOfflineArticleMutations();
				const elapsed = performance.now() - start;
				if (results.length !== ids.length || !results.every((item) => item.status === 'applied')) {
					throw new Error('Incomplete offline sync');
				}
				if (run > 0) {
					replayTimes.push(elapsed);
					replayRequests.push(responder.mock.calls.length);
				}
			}
		} finally {
			responder.mockRestore();
		}
		metrics.push(summarizeSamples('micro.outbox.flush20', replayTimes));
		metrics.push(summarizeSamples('micro.outbox.requests20', replayRequests, 'count'));
		await clearOfflineState();

		// 4. TanStack Query cache updates: applyArticleReadState + applyUnreadCountDelta
		// 8 cached ['articles'] queries x 10 pages x 30 items = 2,400 items + 150-feed category tree
		const cacheQc = new QueryClient();
		const { categories, feeds } = buildCategoryTree(15, 10);
		cacheQc.setQueryData(['categories'], categories);
		cacheQc.setQueryData(['feeds'], feeds);
		let sampleArticleId = '';
		let sampleFeedId = '';
		for (let q = 0; q < 8; q += 1) {
			const pages: ApiListResponse<ArticleListItem>[] = [];
			for (let p = 0; p < 10; p += 1) {
				const data: ArticleListItem[] = [];
				for (let k = 0; k < 30; k += 1) {
					const idx = q * 300 + p * 30 + k;
					const feedId = `feed-${idx % 150}`;
					const item = makeArticleListItem(idx, feedId, baseMs);
					if (q === 0 && p === 0 && k === 5) {
						sampleArticleId = item.id;
						sampleFeedId = feedId;
					}
					data.push(item);
				}
				pages.push({ data, cursor: null, hasMore: false });
			}
			cacheQc.setQueryData(
				['articles', { feedId: q === 0 ? undefined : `feed-${q}`, sort: 'latest' }],
				{
					pages,
					pageParams: pages.map((_, idx) => (idx === 0 ? undefined : `c-${idx}`)),
				},
			);
		}

		let queryNotifyCount = 0;
		const unsubscribe = cacheQc.getQueryCache().subscribe((event) => {
			if (event.type === 'updated') queryNotifyCount += 1;
		});
		let readFlag = false;
		const cacheSamples: number[] = [];
		for (let iter = 0; iter < 15; iter += 1) {
			if (iter === 3) queryNotifyCount = 0;
			const start = performance.now();
			for (let step = 0; step < 30; step += 1) {
				readFlag = !readFlag;
				applyArticleReadState(cacheQc, sampleArticleId, readFlag);
				applyUnreadCountDelta(cacheQc, sampleFeedId, readFlag ? -1 : 1);
			}
			const elapsed = performance.now() - start;
			if (iter >= 3) cacheSamples.push(elapsed);
		}
		unsubscribe();
		metrics.push(
			summarizeSamples('micro.cacheReadAndUnreadUpdate30', cacheSamples, 'ms', {
				queryNotificationsPer30Updates: Math.round(queryNotifyCount / 12),
			}),
		);

		// 5. Article list merge & sort (1,000 articles x 100 iterations)
		const thousandArticles = Array.from({ length: 1000 }, (_, i) =>
			makeArticleListItem(i, `feed-${i % 50}`, baseMs),
		);
		const emptyRetained = new Map();
		metrics.push(
			measureSync(
				'micro.articleListMergeSort1000x50',
				() => {
					for (let i = 0; i < 50; i += 1) {
						mergeRetainedReadArticles(thousandArticles, emptyRetained, 'latest', false);
					}
				},
				{ warmup: 2, iterations: 10 },
			),
		);

		const outPath = process.env.WEB_MICRO_OUT;
		if (outPath) {
			writeFileSync(outPath, JSON.stringify(metrics, null, 2), 'utf8');
		}
	}, 120_000);
});
