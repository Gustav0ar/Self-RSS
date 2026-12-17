import { expect, type Page, test } from '@playwright/test';
import type {
	ArticleDetail,
	ArticleListItem,
	CategoryWithCounts,
	FeedWithCounts,
	ReadingPosition,
} from '@self-feed/shared';

const techCategoryId = '11111111-1111-4111-8111-111111111111';
const bunFeedId = '22222222-2222-4222-8222-222222222222';
const alphaArticleId = '33333333-3333-4333-8333-333333333333';
const betaArticleId = '44444444-4444-4444-8444-444444444444';
const gammaArticleId = '55555555-5555-4555-8555-555555555555';
const timestamp = '2025-01-10T10:00:00.000Z';

const bunFeed: FeedWithCounts = {
	id: bunFeedId,
	userId: 'reader',
	categoryId: techCategoryId,
	title: 'Bun Blog',
	feedUrl: 'https://example.com/bun.xml',
	siteUrl: 'https://example.com/bun',
	faviconUrl: null,
	description: 'Bun updates',
	pollingIntervalMinutes: 60,
	lastSyncedAt: timestamp,
	lastSyncError: null,
	lastSyncErrorAt: null,
	syncStatus: 'idle',
	lifecycleStatus: 'active',
	createdAt: timestamp,
	updatedAt: timestamp,
	unreadCount: 2,
};

const categories: CategoryWithCounts[] = [
	{
		id: techCategoryId,
		userId: 'reader',
		parentCategoryId: null,
		name: 'Tech',
		slug: 'tech',
		sortOrder: 0,
		createdAt: timestamp,
		updatedAt: timestamp,
		feedCount: 1,
		unreadCount: 2,
		feeds: [bunFeed],
		children: [],
	},
];

const alphaArticle: ArticleListItem = {
	id: alphaArticleId,
	feedId: bunFeedId,
	feedTitle: 'Bun Blog',
	feedFaviconUrl: null,
	canonicalUrl: 'https://example.com/alpha-launch',
	title: 'Alpha Launch',
	author: 'Bun Team',
	excerpt: 'Alpha launch ships fast JavaScript tooling.',
	heroImageUrl: null,
	publishedAt: timestamp,
	displayedAt: timestamp,
	isRead: false,
	isSaved: false,
	contentStatus: 'full_ready',
	contentVersion: 1,
};

const betaArticle: ArticleListItem = {
	...alphaArticle,
	id: betaArticleId,
	title: 'Beta Update',
	excerpt: 'Beta update improves package installs.',
	publishedAt: '2025-01-09T10:00:00.000Z',
	displayedAt: '2025-01-09T10:00:00.000Z',
};

const gammaArticle: ArticleListItem = {
	...alphaArticle,
	id: gammaArticleId,
	feedId: '66666666-6666-4666-8666-666666666666',
	feedTitle: 'World News',
	title: 'Gamma World',
	author: 'Reporter',
	excerpt: 'Gamma world coverage and analysis.',
	publishedAt: '2025-01-08T10:00:00.000Z',
	displayedAt: '2025-01-08T10:00:00.000Z',
};

function articleDetail(article: ArticleListItem): ArticleDetail {
	return {
		...article,
		guid: article.id,
		canonicalUrl: `https://example.com/articles/${article.id}`,
		contentHtml: `<p>${article.excerpt}</p>`,
		contentText: article.excerpt,
		fetchedAt: timestamp,
		hash: article.id,
		enrichmentQueuedAt: null,
		enrichmentAttemptedAt: null,
		enrichedAt: timestamp,
		enrichmentError: null,
		feedSiteUrl: 'https://example.com',
		media: [],
		isEnriched: true,
	};
}

async function installStableReaderFixture(page: Page) {
	await page.route('**/api/v1/**', async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		const { pathname } = url;

		if (request.method() === 'GET' && pathname === '/api/v1/categories') {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: { categories, totalUnread: 2 } }),
			});
			return;
		}

		if (request.method() === 'GET' && pathname === '/api/v1/feeds') {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: [bunFeed] }),
			});
			return;
		}

		if (request.method() === 'GET' && pathname === '/api/v1/feeds/sync/status') {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: { queued: false, running: false, active: false } }),
			});
			return;
		}

		if (request.method() === 'POST' && pathname === '/api/v1/feeds/sync') {
			await route.fulfill({
				status: 202,
				contentType: 'application/json',
				body: JSON.stringify({
					data: {
						accepted: true,
						alreadyQueued: false,
						jobId: 'browser-matrix-job',
						status: {
							queued: true,
							running: false,
							active: true,
							jobId: 'browser-matrix-job',
							scope: { feedId: url.searchParams.get('feedId') ?? undefined },
							queuedAt: timestamp,
						},
					},
				}),
			});
			return;
		}

		if (request.method() === 'GET' && pathname === '/api/v1/articles') {
			const data = url.searchParams.has('feedId')
				? [alphaArticle, betaArticle]
				: [alphaArticle, betaArticle, gammaArticle];
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data, hasMore: false, cursor: null }),
			});
			return;
		}

		if (request.method() === 'GET' && pathname === '/api/v1/articles/detail') {
			const articleId = url.searchParams.get('id');
			const article =
				articleId === gammaArticleId
					? gammaArticle
					: articleId === betaArticleId
						? betaArticle
						: alphaArticle;
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: articleDetail(article) }),
			});
			return;
		}

		if (request.method() === 'PATCH' && /^\/api\/v1\/articles\/[^/]+\/read$/.test(pathname)) {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: { success: true } }),
			});
			return;
		}

		if (request.method() === 'GET' && pathname === '/api/v1/search') {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: [gammaArticle], hasMore: false, cursor: null }),
			});
			return;
		}

		await route.continue();
	});
}

function unreadBadgeName(name: string) {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return new RegExp(`^${escaped}(?: \\d+ feeds?)?(?: \\d+)?$`);
}

async function loginThroughUi(page: Page, email = 'reader@example.com', password = 'password123') {
	await page.goto('/');
	await page.getByLabel('Email').fill(email);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Sign In' }).click();
	await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
	await expect(page.getByText('Reading queue', { exact: true })).toBeVisible();
}

async function openSidebarWhenCollapsed(page: Page) {
	const openMenu = page.getByRole('button', { name: 'Open menu' });
	if (await openMenu.isVisible()) {
		await openMenu.click();
		await expect(page.getByRole('dialog', { name: 'Feeds' })).toBeVisible();
	}
}

async function selectBunFeed(page: Page) {
	await openSidebarWhenCollapsed(page);
	await page.getByRole('button', { name: unreadBadgeName('Tech') }).click();
	await expect(page.getByRole('heading', { name: 'Tech' })).toBeVisible();

	await openSidebarWhenCollapsed(page);
	await page.getByRole('button', { name: unreadBadgeName('Bun Blog') }).click();
	await expect(page.getByRole('heading', { name: 'Bun Blog' })).toBeVisible();
}

async function readingFixture(page: Page, initial: ReadingPosition | null, long = false) {
	await installStableReaderFixture(page);
	if (long) {
		const contentHtml = '<p>A long paragraph of text.</p>'.repeat(80);
		await page.route(`**/api/v1/articles/detail?id=${alphaArticleId}`, (route) =>
			route.fulfill({ json: { data: { ...articleDetail(alphaArticle), contentHtml } } }),
		);
	}
	let position = initial;
	await page.route('**/api/v1/articles/history', (route) =>
		route.fulfill({
			json: { data: position ? [{ ...alphaArticle, openedAt: Date.now(), position }] : [] },
		}),
	);
	await page.route('**/api/v1/articles/open', (route) =>
		route.fulfill({
			json: {
				data: {
					position: route.request().postDataJSON().articleId === alphaArticleId ? position : null,
				},
			},
		}),
	);
	await page.route(`**/api/v1/articles/${alphaArticleId}/position`, (route) => {
		position = route.request().postDataJSON();
		return route.fulfill({ json: { data: { position } } });
	});
	const loaded = page.waitForResponse('**/api/v1/articles/history');
	await loginThroughUi(page);
	await loaded;
	const next = page.getByRole('button', { name: /Continue reading.*Alpha Launch/ });
	return { next, progress: () => position?.fraction };
}

test.describe('bounded browser matrix', () => {
	test('clears unfinished progress when the entire article fits in the reader', async ({
		page,
	}) => {
		const { next, progress } = await readingFixture(page, { fraction: 0.56, device: 'web' });
		await next.click();
		await expect(page.locator('.reader-content')).toBeVisible();
		const reader = page.locator('.article-reader-pane > div.overflow-auto');
		expect(await reader.evaluate((node) => node.scrollHeight - node.clientHeight)).toBe(0);
		await expect(page.getByRole('button', { name: 'Mark read', exact: true })).toBeVisible();
		await expect(page.getByRole('button', { name: 'Mark unread' })).toBeVisible({ timeout: 8000 });
		await expect.poll(progress).toBe(1);
		await expect(page.getByRole('button', { name: /From start|Resume at/ })).toHaveCount(0);
		await page.goBack();
		await expect(page.getByText('Reading queue', { exact: true })).toBeVisible();
		await expect(next).toHaveCount(0);
	});

	test('manually marking a long article read clears unfinished progress before sync', async ({
		page,
	}) => {
		const { next, progress } = await readingFixture(page, { fraction: 0.56, device: 'web' }, true);
		await page.getByRole('button', { name: /Bun Blog.*Alpha Launch/ }).click();
		await expect(page.getByRole('button', { name: /Resume at/ })).toBeAttached();
		expect(progress()).toBe(0.56);
		await expect(page.getByRole('button', { name: 'Mark read', exact: true })).toBeVisible();
		await page.locator('.article-reader-pane > div.overflow-auto').evaluate(async (node) => {
			node.scrollTop = 100;
			await new Promise((resolve) => node.addEventListener('scroll', resolve, { once: true }));
		});
		const path = `**/api/v1/articles/${alphaArticleId}/position`;
		const release = Promise.withResolvers<void>();
		await page.route(path, async (route) => {
			await release.promise;
			await route.fallback();
		});
		const saving = page.waitForRequest(path);
		await page.getByRole('button', { name: 'Mark read', exact: true }).click();
		expect((await saving).postDataJSON()).toMatchObject({ fraction: 1 });
		await page.goBack();
		const refresh = page.waitForResponse('**/api/v1/articles/history');
		await page.getByRole('button', { name: 'History', exact: true }).click();
		await refresh;
		const dialog = page.getByRole('dialog', { name: 'Reading history' });
		await expect(dialog.getByText('100%')).toBeVisible();
		await dialog.getByRole('button', { name: 'Unfinished' }).click();
		await expect(dialog.getByText('No unfinished articles.')).toBeVisible();
		release.resolve();
		await expect.poll(progress).toBe(1);
		await dialog.getByRole('button', { name: 'Close history' }).click();
		await expect(next).toHaveCount(0);
	});

	test('keeps a partially scrolled article unread until the suggestion is marked read', async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1280, height: 720 });
		const { next, progress } = await readingFixture(page, null, true);
		await page.getByRole('button', { name: /Alpha Launch/ }).click();
		await expect(page.getByRole('button', { name: 'Mark read', exact: true })).toBeVisible();
		await page.locator('.article-reader-pane > div.overflow-auto').evaluate(async (node) => {
			node.scrollTop = (node.scrollHeight - node.clientHeight) / 2;
			await new Promise((resolve) => node.addEventListener('scroll', resolve, { once: true }));
		});
		await page.keyboard.press('j');
		await expect(page.getByRole('heading', { name: 'Beta Update' })).toBeVisible();
		await expect(next).toContainText('50%');
		await expect.poll(progress).toBeCloseTo(0.5);
		const read = page.waitForRequest((request) =>
			request.url().endsWith(`/${alphaArticleId}/read`),
		);
		await page.getByRole('button', { name: 'Mark Alpha Launch read' }).click();
		expect((await read).postDataJSON()).toMatchObject({ source: 'manual', read: true });
		await expect(next).toHaveCount(0);
		await expect.poll(progress).toBe(1);
		await expect(page.getByRole('heading', { name: 'Beta Update' })).toBeVisible();
	});

	test('only marks a scrollable article read when the reader reaches the end', async ({ page }) => {
		const { progress } = await readingFixture(page, null, true);
		const reads: boolean[] = [];
		page.on('request', (request) => {
			if (request.url().endsWith(`/${alphaArticleId}/read`))
				reads.push(request.postDataJSON().read);
		});
		await page.getByRole('button', { name: /Alpha Launch/ }).click();
		const reader = page.locator('.article-reader-pane > div.overflow-auto');
		await reader.evaluate((node) => {
			node.scrollTop = (node.scrollHeight - node.clientHeight) * 0.95;
		});
		await expect.poll(progress).toBeCloseTo(0.95);
		expect(reads).toEqual([]);
		await reader.evaluate((node) => {
			node.scrollTop = node.scrollHeight;
		});
		await expect.poll(progress).toBe(1);
		await expect.poll(() => reads).toEqual([true]);
		await page.keyboard.press('m');
		await expect.poll(() => reads).toEqual([true, false]);
		await expect(page.getByRole('button', { name: 'Mark read', exact: true })).toBeVisible();
	});

	test('resumes an Android paragraph across a different layout and records web progress', async ({
		page,
	}) => {
		await installStableReaderFixture(page);
		const contentHtml = Array.from(
			{ length: 60 },
			(_, i) => `<p>Paragraph ${i}. Read this report across screen sizes.</p>`,
		).join('');
		await page.route('**/api/v1/articles/detail?*', (route) =>
			route.fulfill({ json: { data: { ...articleDetail(alphaArticle), contentHtml } } }),
		);
		const saved: unknown[] = [];
		await page.route(/\/api\/v1\/articles\/(?:open|[a-f0-9-]+\/position)$/, (route) => {
			const request = route.request();
			if (request.method() === 'PATCH') saved.push(request.postDataJSON());
			return route.fulfill({
				json: { data: { position: { device: 'android', paragraph: 16, fraction: 0.62 } } },
			});
		});
		await loginThroughUi(page);
		await page.getByRole('button', { name: /Alpha Launch/ }).click();
		const resume = page.getByRole('button', { name: /Resume at 62%.*Android/ });
		await expect(resume).toBeVisible();
		expect(saved).toEqual([]);
		await resume.click();
		await expect.poll(() => saved.at(-1)).toMatchObject({ device: 'web', paragraph: 16 });
		await page.getByRole('button', { name: /From start/ }).click();
		await expect.poll(() => saved.at(-1)).toMatchObject({ device: 'web', fraction: 0 });
	});

	test('history opens an unfinished story outside the current inbox and resumes it', async ({
		page,
	}) => {
		await installStableReaderFixture(page);
		const old = {
			...alphaArticle,
			id: '88888888-8888-4888-8888-888888888888',
			title: 'Night train',
			isRead: true, // Older clients marked articles read as soon as they opened.
			openedAt: Date.now(),
			position: { fraction: 0.25, paragraph: 7, device: 'android' },
		};
		const contentHtml = Array.from(
			{ length: 65 },
			(_, i) => `<p>Railway paragraph ${i}. Across the foothills and up into the valley.</p>`,
		).join('');
		await page.route('**/api/v1/articles/history', (route) =>
			route.fulfill({
				json: {
					data: [
						old,
						{ ...betaArticle, openedAt: Date.now() - 10, position: { fraction: 1, device: 'web' } },
					],
				},
			}),
		);
		await page.route('**/api/v1/articles/detail?*', (route) =>
			route.fulfill({ json: { data: { ...articleDetail(old), contentHtml } } }),
		);
		// Progress advanced on the phone after the Inbox loaded.
		await page.route('**/api/v1/articles/open', (route) =>
			route.fulfill({
				json: { data: { position: { ...old.position, fraction: 0.42, paragraph: 12 } } },
			}),
		);
		await loginThroughUi(page);
		await expect(page.getByRole('button', { name: /Continue reading.*Night train/ })).toBeVisible();
		await page.getByRole('button', { name: 'History', exact: true }).click();
		const dialog = page.getByRole('dialog', { name: 'Reading history' });
		await dialog.getByRole('button', { name: 'Unfinished' }).click();
		await expect(dialog.getByText('Beta Update')).toHaveCount(0);
		await dialog.getByRole('button', { name: /Night train/ }).click();
		await expect(page.getByRole('heading', { name: 'Night train' })).toBeVisible();
		await expect(page.getByRole('button', { name: /From start/ })).toBeVisible();
		await expect
			.poll(() =>
				page
					.locator('.reader-content p')
					.nth(12)
					.evaluate((node) => {
						const scroller = node.closest('div.overflow-auto');
						if (!scroller) throw Error('Missing reader scroller');
						const bar = scroller.querySelector('.reader-mobile-bar');
						return Math.abs(
							node.getBoundingClientRect().top -
								scroller.getBoundingClientRect().top -
								(bar?.getBoundingClientRect().height ?? 0),
						);
					}),
			)
			.toBeLessThan(2);
	});

	test('mobile reader returns to the feed list after an article fails to load', async ({
		page,
	}) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await installStableReaderFixture(page);
		await page.route('**/api/v1/articles/detail?*', async (route) => {
			await route.fulfill({ status: 503, json: { error: { message: 'Temporarily unavailable' } } });
		});
		await loginThroughUi(page);
		await selectBunFeed(page);
		const feedListUrl = page.url();
		await page.getByRole('button', { name: /Alpha Launch/ }).click();

		await expect(page.getByText('Could not load this article')).toBeVisible();
		await expect(page.getByRole('button', { name: /Alpha Launch/ })).toBeHidden();
		await page.getByRole('button', { name: 'Back to article list' }).click();

		await expect(page).toHaveURL(feedListUrl);
		await expect(page.getByRole('button', { name: /Alpha Launch/ })).toBeVisible();
	});

	test('offline text and pending changes remain distinct, and Retry delivers the queue', async ({
		page,
		context,
	}, testInfo) => {
		await page.emulateMedia({ colorScheme: 'dark' });
		await installStableReaderFixture(page);
		let rejectDelivery = true;
		await page.route(`**/api/v1/articles/${alphaArticleId}/saved`, async (route) => {
			await route.fulfill({
				status: rejectDelivery ? 503 : 200,
				contentType: 'application/json',
				body: JSON.stringify(
					rejectDelivery
						? { error: { message: 'Temporarily unavailable' } }
						: {
								data: {
									success: true,
									applied: true,
									conflict: false,
									duplicate: false,
									saved: true,
									revision: 1,
								},
							},
				),
			});
		});
		await loginThroughUi(page);
		await page.getByRole('button', { name: /Alpha Launch/ }).click();
		await expect(page.locator('article').getByText('Text available offline')).toBeVisible();
		await expect(page.getByRole('status').filter({ hasText: 'Up to date' })).toBeVisible();
		await context.setOffline(true);
		await page.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(page.getByText('1 change waiting', { exact: true })).toBeVisible();
		await expect(page.getByText('Syncs when online')).toBeVisible();
		await expect(page.locator('article').getByText('Text available offline')).toBeVisible();
		await page.screenshot({ path: testInfo.outputPath('offline-reader.png') });
		const failedDelivery = page.waitForResponse(
			(response) =>
				response.url().endsWith(`/articles/${alphaArticleId}/saved`) && response.status() === 503,
		);
		await context.setOffline(false);
		await failedDelivery;
		const retry = page.getByRole('button', { name: 'Retry', exact: true });
		await expect(retry).toBeEnabled();
		rejectDelivery = false;
		await retry.click();
		await expect(page.getByRole('status').filter({ hasText: 'Up to date' })).toBeVisible();
		await expect(retry).toHaveCount(0);
	});

	test('login, navigation, reader back, search, and preferences remain usable', async ({
		page,
	}) => {
		await installStableReaderFixture(page);
		await loginThroughUi(page);
		await selectBunFeed(page);

		await page.getByRole('button', { name: /Alpha Launch/ }).click();
		await expect(page.getByRole('heading', { name: 'Alpha Launch' })).toBeVisible();

		const backToList = page.getByRole('button', { name: 'Back to article list' });
		if (await backToList.isVisible()) {
			await backToList.click();
		} else {
			await page.goBack();
		}
		await expect(page.getByRole('heading', { name: 'Bun Blog' })).toBeVisible();
		await expect(page.getByRole('button', { name: /Alpha Launch/ })).toBeVisible();

		await page.getByRole('combobox', { name: 'Search articles' }).fill('Gamma');
		const gammaResult = page.getByRole('option', { name: /Gamma World/ });
		await expect(gammaResult).toBeVisible();
		await gammaResult.click();
		await expect(page).toHaveURL(/\/articles\//);
		await expect(page.getByRole('heading', { name: 'Gamma World' })).toBeVisible();

		await page.getByRole('button', { name: 'Preferences' }).click();
		const preferences = page.getByRole('dialog', { name: 'Preferences' });
		await expect(preferences).toBeVisible();
		await expect(preferences.getByRole('combobox', { name: 'Theme' })).toBeVisible();
		await expect(preferences.getByRole('combobox', { name: 'Font Family' })).toBeVisible();
		await preferences.getByRole('button', { name: 'Close' }).click();
		await expect(preferences).toHaveCount(0);
	});

	test('mark-all confirmation remains scoped and cancel is non-destructive', async ({ page }) => {
		await installStableReaderFixture(page);
		await loginThroughUi(page);
		await selectBunFeed(page);

		let markAllRequests = 0;
		page.on('request', (request) => {
			if (new URL(request.url()).pathname === '/api/v1/articles/mark-all-read') {
				markAllRequests += 1;
			}
		});

		await page.getByRole('button', { name: 'Mark all read' }).click();
		const dialog = page.getByRole('dialog', { name: 'Mark all as read?' });
		await expect(dialog).toContainText('in feed “Bun Blog”');
		await dialog.getByRole('button', { name: 'Cancel' }).click();
		await expect(dialog).toHaveCount(0);
		expect(markAllRequests).toBe(0);
		await expect(page.getByRole('button', { name: /Alpha Launch/ })).toBeVisible();
		const undoId = '99999999-9999-4999-8999-999999999999';
		await page.route('**/api/v1/articles/mark-all-read', (route) =>
			route.fulfill({ json: { data: { markedCount: 2, feedIds: [bunFeedId], undoId } } }),
		);
		let receipt: unknown;
		await page.route('**/api/v1/articles/undo-read', (route) => {
			receipt = route.request().postDataJSON();
			return route.fulfill({ json: { data: { count: 2, feedIds: [bunFeedId] } } });
		});
		await page.getByRole('button', { name: 'Mark all read' }).click();
		await dialog.getByRole('button', { name: 'Mark all read' }).click();
		const undo = page.getByRole('button', { name: 'Undo', exact: true });
		await undo.click();
		await expect(undo).toHaveCount(0);
		expect(receipt).toEqual({ undoId });
	});

	test('failed search is distinct from an empty result and Retry recovers', async ({ page }) => {
		await installStableReaderFixture(page);
		let attempts = 0;
		await page.route('**/api/v1/search**', async (route) => {
			attempts += 1;
			if (attempts <= 3) {
				await route.fulfill({
					status: 503,
					contentType: 'application/json',
					body: JSON.stringify({ error: { message: 'Search is temporarily unavailable' } }),
				});
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: [gammaArticle], hasMore: false, cursor: null }),
			});
		});
		await loginThroughUi(page);

		await page.getByRole('combobox', { name: 'Search articles' }).fill('Gamma');
		await expect(page.getByRole('alert')).toContainText('Search failed');
		await expect(page.getByText('No results found')).toHaveCount(0);
		await page.getByRole('button', { name: 'Retry' }).click();
		await expect(page.getByRole('option', { name: /Gamma World/ })).toBeVisible();
		expect(attempts).toBe(4);
	});

	test('the v shortcut opens the canonical publisher URL', async ({ page }) => {
		await installStableReaderFixture(page);
		await loginThroughUi(page);
		await selectBunFeed(page);
		await page.getByRole('button', { name: /Alpha Launch/ }).click();
		await expect(page.getByRole('heading', { name: 'Alpha Launch' })).toBeVisible();

		const popupPromise = page.waitForEvent('popup');
		await page.keyboard.press('v');
		const popup = await popupPromise;
		await expect(popup).toHaveURL('https://example.com/alpha-launch');
		await popup.close();
	});

	test('administrators can reach the protected account console', async ({ page }, testInfo) => {
		const email = `matrix-${testInfo.project.name}@example.com`;
		await installStableReaderFixture(page);
		await loginThroughUi(page, email);

		await page.getByRole('link', { name: 'Admin' }).click();
		await expect(page).toHaveURL(/\/admin$/);
		await expect(page.getByRole('heading', { name: 'Administration' })).toBeVisible();
		await expect(page.getByRole('heading', { name: 'Accounts' })).toBeVisible();
		await expect(page.getByRole('main').getByText(email, { exact: true })).toBeVisible();
	});
});
