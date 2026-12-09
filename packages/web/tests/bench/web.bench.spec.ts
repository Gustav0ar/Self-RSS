import { writeFileSync } from 'node:fs';
import { type CDPSession, expect, type Page, test } from '@playwright/test';
import { type BenchmarkMetric, summarizeSamples } from '../../../../benchmarks/lib/stats.js';

const CATEGORY_COUNT = 15;
const FEEDS_PER_CATEGORY = 6; // 90 feeds total
const TOTAL_ARTICLES = 600;
const PAGE_SIZE = 50;

function makeHeavyHtml(index: number): string {
	const chunks: string[] = [];
	for (let s = 0; s < 10; s += 1) {
		chunks.push(`<section>
			<div class="outer"><div class="inner"><div class="spacer"> </div></div></div>
			<h2>Section ${s}: Rendering Pipeline Analysis for Article ${index}</h2>
			<p>Article ${index} paragraph ${s} inspects frame scheduling, virtualized lists, DOM sanitization overhead, and cache invalidation. See <a href="https://example.com/posts/${index}/${s}">link ${s}</a> for full trace details.</p>
			<p>Additional dense prose examining browser layout passes, paint containment, and React context fan-out across large navigation trees with ${CATEGORY_COUNT * FEEDS_PER_CATEGORY} feeds.</p>
			<div><span></span></div>
		</section>`);
	}
	return `<article>
		<h1>Benchmark Article ${index}: Optimizing Full-Stack Readers</h1>
		<p>Executive summary for article ${index}.</p>
		${chunks.join('\n')}
	</article>`;
}

function buildFixtures() {
	const baseMs = Date.UTC(2026, 11, 9, 12, 0, 0);
	const categories: Record<string, unknown>[] = [];
	const feeds: Record<string, unknown>[] = [];

	for (let c = 0; c < CATEGORY_COUNT; c += 1) {
		const catId = `10000000-0000-4000-8000-${String(c).padStart(12, '0')}`;
		const catFeeds: Record<string, unknown>[] = [];
		for (let f = 0; f < FEEDS_PER_CATEGORY; f += 1) {
			const idx = c * FEEDS_PER_CATEGORY + f;
			const feedId = `20000000-0000-4000-8000-${String(idx).padStart(12, '0')}`;
			const feed = {
				id: feedId,
				categoryId: catId,
				title: `Bench Feed ${idx}`,
				feedUrl: `https://feed-${idx}.example.com/rss.xml`,
				siteUrl: `https://feed-${idx}.example.com`,
				description: `Benchmark feed ${idx}`,
				faviconUrl: null,
				status: 'active',
				lastSyncedAt: new Date(baseMs - idx * 60_000).toISOString(),
				lastSyncStatus: 'idle',
				lastSyncError: null,
				lastSyncErrorAt: null,
				consecutiveFailures: 0,
				unreadCount: 12,
				createdAt: '2026-10-01T00:00:00.000Z',
			};
			catFeeds.push(feed);
			feeds.push(feed);
		}
		categories.push({
			id: catId,
			parentCategoryId: null,
			name: `Bench Category ${c}`,
			slug: `bench-cat-${c}`,
			sortOrder: c,
			unreadCount: FEEDS_PER_CATEGORY * 12,
			feedCount: FEEDS_PER_CATEGORY,
			feeds: catFeeds,
			children: [],
		});
	}

	const articles = Array.from({ length: TOTAL_ARTICLES }, (_, i) => {
		const feed = feeds[i % feeds.length] as { id: string; title: string };
		const iso = new Date(baseMs - i * 120_000).toISOString();
		return {
			id: `30000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
			feedId: feed.id,
			feedTitle: feed.title,
			title: `Benchmark Article ${i}: Optimizing Full-Stack Readers`,
			url: `https://example.com/articles/${i}`,
			author: `Author ${i % 10}`,
			excerpt: `Concise excerpt for benchmark article ${i} covering backend, web, and mobile performance.`,
			heroImageUrl: null,
			publishedAt: iso,
			displayedAt: iso,
			isRead: false,
			isSaved: i % 15 === 0,
			readRevision: 0,
			savedRevision: 0,
			contentStatus: 'full_ready',
			contentVersion: 1,
		};
	});

	const detailsById = new Map<string, Record<string, unknown>>();
	for (let i = 0; i < articles.length; i += 1) {
		const a = articles[i]!;
		detailsById.set(a.id, {
			...a,
			contentHtml: makeHeavyHtml(i),
			contentText: `Readable body text for article ${i}. `.repeat(30),
			fetchedAt: a.publishedAt,
			media: [],
		});
	}

	return { categories, feeds, articles, detailsById };
}

async function getCdpPerf(cdp: CDPSession): Promise<Record<string, number>> {
	const { metrics } = await cdp.send('Performance.getMetrics');
	const out: Record<string, number> = {};
	for (const m of metrics) {
		out[m.name] = m.value;
	}
	return out;
}

function cdpMainThreadMs(before: Record<string, number>, after: Record<string, number>): number {
	const script = (after.ScriptDuration ?? 0) - (before.ScriptDuration ?? 0);
	const layout = (after.LayoutDuration ?? 0) - (before.LayoutDuration ?? 0);
	const style = (after.RecalcStyleDuration ?? 0) - (before.RecalcStyleDuration ?? 0);
	return (script + layout + style) * 1000;
}

async function waitForDoubleRaf(page: Page) {
	await page.evaluate(
		() =>
			new Promise<void>((resolve) => {
				requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
			}),
	);
}

async function installApiMocks(
	page: Page,
	fixtures: ReturnType<typeof buildFixtures>,
	options: { apiDelayMs: number; onRequest?: (method: string, path: string) => void },
) {
	const user = {
		id: '90000000-0000-4000-8000-000000000001',
		email: 'bench@example.com',
		role: 'admin',
		createdAt: '2026-01-01T00:00:00.000Z',
	};
	const preferences = {
		userId: user.id,
		theme: 'dark',
		accentColor: 'amber',
		fontFamily: 'sans',
		fontSize: 16,
		lineHeight: 1.6,
		density: 'comfortable',
		defaultSort: 'latest',
		autoMarkReadMode: 'on_navigate',
		updatedAt: '2026-12-09T00:00:00.000Z',
	};

	await page.route('**/api/v1/**', async (route) => {
		const req = route.request();
		const url = new URL(req.url());
		const path = url.pathname;
		const method = req.method();
		options.onRequest?.(method, path);

		if (options.apiDelayMs > 0 && !path.endsWith('/events/stream')) {
			await new Promise((r) => setTimeout(r, options.apiDelayMs));
		}

		const json = (data: unknown, status = 200) =>
			route.fulfill({
				status,
				contentType: 'application/json',
				body: JSON.stringify(data),
			});

		if (path === '/api/v1/auth/refresh') {
			return json({ data: { user, tokens: { accessToken: 'bench-access-token' } } });
		}
		if (path === '/api/v1/auth/me') {
			return json({ data: user });
		}
		if (path === '/api/v1/preferences') {
			return json({ data: preferences });
		}
		if (path === '/api/v1/categories') {
			return json({ data: fixtures.categories });
		}
		if (path === '/api/v1/feeds') {
			return json({ data: fixtures.feeds });
		}
		if (path === '/api/v1/feeds/sync/status') {
			return json({
				data: {
					jobId: null,
					phase: 'idle',
					scope: {},
					totalFeeds: 0,
					completedFeeds: 0,
					syncedFeeds: 0,
					failedFeeds: 0,
					skippedFeeds: 0,
					newArticles: 0,
					queuedAt: null,
					startedAt: null,
					completedAt: null,
					error: null,
				},
			});
		}
		if (path === '/api/v1/articles') {
			const cursorRaw = url.searchParams.get('cursor');
			const offset = cursorRaw ? Number(cursorRaw) : 0;
			const limit = Number(url.searchParams.get('limit') ?? PAGE_SIZE);
			const slice = fixtures.articles.slice(offset, offset + limit);
			const nextOffset = offset + slice.length;
			const hasMore = nextOffset < fixtures.articles.length;
			return json({
				data: slice,
				meta: { cursor: hasMore ? String(nextOffset) : null, hasMore },
			});
		}
		if (path === '/api/v1/articles/detail') {
			const id = url.searchParams.get('id') ?? '';
			const detail = fixtures.detailsById.get(id);
			return detail ? json({ data: detail }) : json({ error: { message: 'Not found' } }, 404);
		}
		if (path === '/api/v1/articles/details' && method === 'POST') {
			const body = (req.postDataJSON() ?? { articleIds: [] }) as { articleIds?: string[] };
			const list = (body.articleIds ?? [])
				.map((id) => fixtures.detailsById.get(id))
				.filter(Boolean);
			return json({ data: list });
		}
		if (path === '/api/v1/articles/states' && method === 'POST') {
			const body = (req.postDataJSON() ?? { articleIds: [] }) as { articleIds?: string[] };
			const states = (body.articleIds ?? []).map((id) => ({
				articleId: id,
				isRead: false,
				isSaved: false,
				readRevision: 0,
				savedRevision: 0,
			}));
			return json({ data: { states } });
		}
		if (path.endsWith('/read') && method === 'PATCH') {
			const body = (req.postDataJSON() ?? { read: true }) as { read?: boolean };
			return json({
				data: {
					success: true,
					applied: true,
					conflict: false,
					duplicate: false,
					read: Boolean(body.read),
					revision: 1,
				},
			});
		}
		if (path.endsWith('/save') && method === 'PATCH') {
			const body = (req.postDataJSON() ?? { saved: true }) as { saved?: boolean };
			return json({
				data: {
					success: true,
					applied: true,
					conflict: false,
					duplicate: false,
					saved: Boolean(body.saved),
					revision: 1,
				},
			});
		}
		if (path === '/api/v1/search') {
			const q = (url.searchParams.get('q') ?? '').toLowerCase();
			const matched = fixtures.articles
				.filter((a) => a.title.toLowerCase().includes(q) || a.excerpt.toLowerCase().includes(q))
				.slice(0, 40);
			return json({ data: matched, meta: { cursor: null, hasMore: false } });
		}
		if (path === '/api/v1/events/stream') {
			return route.fulfill({
				status: 200,
				headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
				body: ': ok\n\n',
			});
		}
		if (path === '/api/v1/analytics/events') {
			return json({ data: { accepted: 0 } }, 202);
		}
		return json({ data: {} });
	});
}

async function installIdbInstrumentation(page: Page) {
	await page.addInitScript(() => {
		const w = window as unknown as {
			__benchIdbTxCount: number;
			__benchIdbOpenCount: number;
			__benchLongTaskMs: number;
		};
		w.__benchIdbTxCount = 0;
		w.__benchIdbOpenCount = 0;
		w.__benchLongTaskMs = 0;

		const origOpen = IDBFactory.prototype.open;
		IDBFactory.prototype.open = function (...args) {
			w.__benchIdbOpenCount += 1;
			return origOpen.apply(this, args);
		};
		const origTx = IDBDatabase.prototype.transaction;
		IDBDatabase.prototype.transaction = function (...args) {
			w.__benchIdbTxCount += 1;
			return origTx.apply(this, args);
		};

		try {
			const observer = new PerformanceObserver((list) => {
				for (const entry of list.getEntries()) {
					if (entry.duration > 50) {
						w.__benchLongTaskMs += entry.duration - 50;
					}
				}
			});
			observer.observe({ entryTypes: ['longtask'] });
		} catch {
			// Ignore if unsupported
		}
	});
}

test('runs comprehensive real-browser web benchmarks', async ({ browser }) => {
	const fixtures = buildFixtures();
	const metrics: BenchmarkMetric[] = [];

	// 1. Cold authenticated startup (5 runs with realistic 25ms API latency)
	const startupWall: number[] = [];
	const startupRequests: number[] = [];
	const startupScriptMs: number[] = [];
	for (let run = 0; run < 4; run += 1) {
		const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
		const page = await context.newPage();
		const cdp = await context.newCDPSession(page);
		await cdp.send('Performance.enable');
		await installIdbInstrumentation(page);

		let reqCount = 0;
		await installApiMocks(page, fixtures, {
			apiDelayMs: 25,
			onRequest: (_m, p) => {
				if (!p.endsWith('/events/stream')) reqCount += 1;
			},
		});

		const beforePerf = await getCdpPerf(cdp);
		const t0 = performance.now();
		await page.goto('/', { waitUntil: 'domcontentloaded' });
		await expect(
			page.getByText('Benchmark Article 0: Optimizing Full-Stack Readers').first(),
		).toBeVisible({
			timeout: 15_000,
		});
		// Wait briefly for any immediate post-bootstrap duplicate fetches to fire
		await page.waitForTimeout(250);
		const wall = performance.now() - t0 - 250;
		const afterPerf = await getCdpPerf(cdp);

		if (run >= 1) {
			startupWall.push(wall);
			startupRequests.push(reqCount);
			startupScriptMs.push(
				((afterPerf.ScriptDuration ?? 0) - (beforePerf.ScriptDuration ?? 0)) * 1000,
			);
		}
		await context.close();
	}
	metrics.push(
		summarizeSamples('browser.startup.coldWall', startupWall, 'ms', {
			avgRequests: Math.round(startupRequests.reduce((a, b) => a + b, 0) / startupRequests.length),
		}),
	);
	metrics.push(summarizeSamples('browser.startup.coldScript', startupScriptMs, 'ms'));
	metrics.push(summarizeSamples('browser.startup.networkRequests', startupRequests, 'count'));

	// Shared interactive session for article nav, revisit, mark-read, search, and scroll
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
	const page = await context.newPage();
	const cdp = await context.newCDPSession(page);
	await cdp.send('Performance.enable');
	await installIdbInstrumentation(page);

	let warmDetailRequests = 0;
	await installApiMocks(page, fixtures, {
		apiDelayMs: 0,
		onRequest: (method, path) => {
			if (method === 'POST' && path === '/api/v1/articles/details') {
				warmDetailRequests += 1;
			}
		},
	});

	await page.goto('/', { waitUntil: 'networkidle' });
	await expect(
		page.getByText('Benchmark Article 0: Optimizing Full-Stack Readers').first(),
	).toBeVisible();
	// Click first article so ReaderPane is mounted and ready
	await page.getByText('Benchmark Article 0: Optimizing Full-Stack Readers').first().click();
	await expect(page.locator('article h1, .reader-content h2').first()).toBeVisible();
	await page.waitForTimeout(300);

	// 2. Rapid 'j' navigation through 20 heavy articles (autoMarkReadMode = on_navigate)
	const navBurstMainThread: number[] = [];
	const navBurstScript: number[] = [];
	const navBurstIdbTx: number[] = [];
	for (let trial = 0; trial < 3; trial += 1) {
		await page.evaluate(() => {
			const w = window as unknown as { __benchIdbTxCount: number; __benchIdbOpenCount: number };
			w.__benchIdbTxCount = 0;
			w.__benchIdbOpenCount = 0;
		});
		const pBefore = await getCdpPerf(cdp);
		for (let step = 0; step < 20; step += 1) {
			await page.keyboard.press('j');
			await waitForDoubleRaf(page);
		}
		const pAfter = await getCdpPerf(cdp);
		const idbTx = await page.evaluate(
			() => (window as unknown as { __benchIdbTxCount: number }).__benchIdbTxCount,
		);
		navBurstMainThread.push(cdpMainThreadMs(pBefore, pAfter));
		navBurstScript.push(((pAfter.ScriptDuration ?? 0) - (pBefore.ScriptDuration ?? 0)) * 1000);
		navBurstIdbTx.push(idbTx);
	}
	metrics.push(summarizeSamples('browser.articleNav.burst20MainThread', navBurstMainThread, 'ms'));
	metrics.push(summarizeSamples('browser.articleNav.burst20Script', navBurstScript, 'ms'));
	metrics.push(summarizeSamples('browser.articleNav.burst20IdbTx', navBurstIdbTx, 'count'));

	// 3. Revisit 15 previously opened heavy articles via 'k'/'j'
	const revisitMainThread: number[] = [];
	const revisitScript: number[] = [];
	for (let trial = 0; trial < 3; trial += 1) {
		const key = trial % 2 === 0 ? 'k' : 'j';
		const pBefore = await getCdpPerf(cdp);
		for (let step = 0; step < 15; step += 1) {
			await page.keyboard.press(key);
			await waitForDoubleRaf(page);
		}
		const pAfter = await getCdpPerf(cdp);
		revisitMainThread.push(cdpMainThreadMs(pBefore, pAfter));
		revisitScript.push(((pAfter.ScriptDuration ?? 0) - (pBefore.ScriptDuration ?? 0)) * 1000);
	}
	metrics.push(summarizeSamples('browser.articleNav.revisit15MainThread', revisitMainThread, 'ms'));
	metrics.push(summarizeSamples('browser.articleNav.revisit15Script', revisitScript, 'ms'));

	// 4. Mark-read toggle burst (15 toggles) + 2.4s settle to capture 2s persistQueryClient + cachedArticleIds spike
	const markReadMainThread: number[] = [];
	const markReadIdbTx: number[] = [];
	for (let trial = 0; trial < 3; trial += 1) {
		await page.evaluate(() => {
			const w = window as unknown as { __benchIdbTxCount: number; __benchLongTaskMs: number };
			w.__benchIdbTxCount = 0;
			w.__benchLongTaskMs = 0;
		});
		const pBefore = await getCdpPerf(cdp);
		for (let step = 0; step < 15; step += 1) {
			await page.keyboard.press('m');
			await waitForDoubleRaf(page);
		}
		// Let the 2s debounced persistQueryClient + OfflineStatus snapshot fire
		await page.waitForTimeout(2400);
		const pAfter = await getCdpPerf(cdp);
		const idbTx = await page.evaluate(
			() => (window as unknown as { __benchIdbTxCount: number }).__benchIdbTxCount,
		);
		markReadMainThread.push(cdpMainThreadMs(pBefore, pAfter));
		markReadIdbTx.push(idbTx);
	}
	metrics.push(
		summarizeSamples('browser.markRead.burst15MainThreadWithPersist', markReadMainThread, 'ms'),
	);
	metrics.push(summarizeSamples('browser.markRead.burst15IdbTx', markReadIdbTx, 'count'));

	// 5. Search typing latency: type 12 chars one-by-one into SearchBar
	const searchInput = page
		.getByRole('combobox')
		.or(page.getByPlaceholder(/search/i))
		.first();
	const searchMainThread: number[] = [];
	const searchScript: number[] = [];
	const searchLayouts: number[] = [];
	for (let trial = 0; trial < 4; trial += 1) {
		await searchInput.click();
		await searchInput.fill('');
		await waitForDoubleRaf(page);
		const pBefore = await getCdpPerf(cdp);
		for (const ch of 'optimization') {
			await page.keyboard.type(ch);
			await waitForDoubleRaf(page);
		}
		const pAfter = await getCdpPerf(cdp);
		if (trial >= 1) {
			searchMainThread.push(cdpMainThreadMs(pBefore, pAfter));
			searchScript.push(((pAfter.ScriptDuration ?? 0) - (pBefore.ScriptDuration ?? 0)) * 1000);
			searchLayouts.push((pAfter.LayoutCount ?? 0) - (pBefore.LayoutCount ?? 0));
		}
		await searchInput.fill('');
		await page.keyboard.press('Escape');
		await waitForDoubleRaf(page);
	}
	metrics.push(summarizeSamples('browser.search.typing12MainThread', searchMainThread, 'ms'));
	metrics.push(summarizeSamples('browser.search.typing12Script', searchScript, 'ms'));
	metrics.push(summarizeSamples('browser.search.typing12Layouts', searchLayouts, 'count'));

	// 6. Scroll virtualized article list rapidly (targeting actual article-list-scroll)
	const scrollContainer = page.getByTestId('article-list-scroll');
	const scrollMainThread: number[] = [];
	const scrollWarmReqs: number[] = [];
	for (let trial = 0; trial < 3; trial += 1) {
		warmDetailRequests = 0;
		const pBefore = await getCdpPerf(cdp);
		for (let step = 0; step < 25; step += 1) {
			await scrollContainer.evaluate((el, y) => {
				el.scrollTop = y;
			}, step * 350);
			await waitForDoubleRaf(page);
		}
		await scrollContainer.evaluate((el) => {
			el.scrollTop = 0;
		});
		await waitForDoubleRaf(page);
		const pAfter = await getCdpPerf(cdp);
		scrollMainThread.push(cdpMainThreadMs(pBefore, pAfter));
		scrollWarmReqs.push(warmDetailRequests);
	}
	metrics.push(summarizeSamples('browser.scroll.sweep25MainThread', scrollMainThread, 'ms'));
	metrics.push(summarizeSamples('browser.scroll.warmDetailRequests', scrollWarmReqs, 'count'));

	await context.close();

	const outPath = process.env.WEB_BROWSER_OUT;
	if (outPath) {
		writeFileSync(outPath, JSON.stringify(metrics, null, 2), 'utf8');
	}
});
