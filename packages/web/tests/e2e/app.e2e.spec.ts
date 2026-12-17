import { type APIRequestContext, expect, type Page, test } from '@playwright/test';

const apiBaseUrl = process.env.PLAYWRIGHT_API_BASE_URL ?? 'http://127.0.0.1:3100/api/v1';
let cachedAdminAccessToken: string | null = null;

async function sidebarAction(page: Page, name: string, action: 'Edit' | 'Delete') {
	await page.getByRole('button', { name: `Actions for ${name}`, exact: true }).click();
	await page
		.getByRole('menu', { name: `Actions for ${name}`, exact: true })
		.getByRole('menuitem', { name: action, exact: true })
		.click();
}

function unreadBadgeName(name: string) {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return new RegExp(`^${escaped}(?: \\d+ feeds?)?(?: \\d+)?$`);
}

function articleTitleName(title: string) {
	const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return new RegExp(`\\b${escaped}\\b`);
}

async function loginThroughApi(request: APIRequestContext, email: string, password: string) {
	const response = await request.post(`${apiBaseUrl}/auth/login`, {
		data: { email, password },
	});
	expect(response.ok()).toBeTruthy();
	return response.json();
}

async function setRegistrationLocked(request: APIRequestContext, locked: boolean) {
	if (!cachedAdminAccessToken) {
		const adminLogin = await loginThroughApi(request, 'admin@example.com', 'password123');
		cachedAdminAccessToken = adminLogin.data.tokens.accessToken;
	}

	let response = await request.patch(`${apiBaseUrl}/admin/settings`, {
		headers: {
			Authorization: `Bearer ${cachedAdminAccessToken}`,
		},
		data: { registrationLocked: locked },
	});

	if (response.status() === 401) {
		const adminLogin = await loginThroughApi(request, 'admin@example.com', 'password123');
		cachedAdminAccessToken = adminLogin.data.tokens.accessToken;
		response = await request.patch(`${apiBaseUrl}/admin/settings`, {
			headers: {
				Authorization: `Bearer ${cachedAdminAccessToken}`,
			},
			data: { registrationLocked: locked },
		});
	}

	expect(response.ok()).toBeTruthy();
}

async function loginThroughUi(page: Page, email: string, password: string) {
	await page.goto('/');
	await page.getByLabel('Email').fill(email);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Sign In' }).click();
	// Wait for both the article list to load AND the authenticated UI to render
	await expect(page.getByText('All Feeds')).toBeVisible();
	await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
}

async function submitQueuedFeed(page: Page, expectedLifecycle?: 'pending' | 'active') {
	const createResponse = page.waitForResponse((response) => {
		const url = new URL(response.url());
		return (
			url.pathname === '/api/v1/feeds' &&
			response.request().method() === 'POST' &&
			response.status() === 201
		);
	});
	await page.getByRole('button', { name: 'Add feed' }).last().click();
	const response = await createResponse;
	const body = (await response.json()) as {
		data: { lifecycleStatus?: string; ingestionRequestId?: string | null };
	};
	expect(['pending', 'active']).toContain(body.data.lifecycleStatus);
	if (expectedLifecycle) {
		expect(body.data.lifecycleStatus).toBe(expectedLifecycle);
	}
	expect(body.data.ingestionRequestId).toBeTruthy();
	await expect(
		page.getByText(
			body.data.lifecycleStatus === 'pending' ? /Validation is queued/ : 'Feed added successfully.',
		),
	).toBeVisible();
	await page.getByRole('button', { name: 'Done' }).click();
	return body.data;
}

test.describe.configure({ mode: 'serial' });

test('new user can register, add a first feed immediately, and sign out', async ({ page }) => {
	const email = `fresh-${Date.now()}@example.com`;
	const firstFeedTitle = `First Feed ${Date.now()}`;
	await page.goto('/');
	await page.getByRole('button', { name: 'Register' }).click();
	await page.getByLabel('Email').fill(email);
	await page.getByLabel('Password').fill('password123');
	await page.getByRole('button', { name: 'Create Account' }).click();
	await expect(page.getByText(email)).toBeVisible();
	const appOrigin = new URL(page.url()).origin;

	await page.getByRole('button', { name: 'Add Feed' }).click();
	await expect(page.getByRole('note', { name: 'Default feed category' })).toContainText(
		'SelfFeed will create General first',
	);
	await page.getByLabel('Feed URL').fill(`${appOrigin}/test-feeds/devtools.xml`);
	await page.getByLabel('Custom name (optional)').fill(firstFeedTitle);
	await submitQueuedFeed(page);
	await expect(page.getByRole('button', { name: unreadBadgeName('General') })).toBeVisible();
	await page.getByRole('button', { name: unreadBadgeName('General') }).click();
	await expect(page.getByRole('button', { name: unreadBadgeName(firstFeedTitle) })).toBeVisible();

	await page.getByRole('button', { name: 'Sign out' }).click();
	await expect(page.getByText('Sign in to your account')).toBeVisible();
});

test('seeded user can browse articles, search, use keyboard navigation, and persist preferences', async ({
	page,
	request,
}) => {
	// A serial retry reuses the account and its saved filters. Beta starts out read.
	const login = await loginThroughApi(request, 'reader@example.com', 'password123');
	const reset = await request.patch(`${apiBaseUrl}/preferences`, {
		headers: { Authorization: `Bearer ${login.data.tokens.accessToken}` },
		data: { hideRead: false, theme: 'system', fontFamily: 'Inter' },
	});
	expect(reset.ok()).toBeTruthy();
	await loginThroughUi(page, 'reader@example.com', 'password123');

	await expect(page.getByRole('button', { name: unreadBadgeName('Tech') })).toBeVisible();
	await page.getByRole('button', { name: unreadBadgeName('Tech') }).click();
	await page.getByRole('button', { name: unreadBadgeName('Bun Blog') }).click();
	const alphaRow = page.getByRole('button', { name: /Alpha Launch/ });
	await expect(alphaRow).toBeVisible();
	const unreadSummary = page
		.locator('span')
		.filter({ hasText: /^\d+ unread$/ })
		.first();
	const unreadBeforeCancel = await unreadSummary.textContent();
	let markAllReadRequests = 0;
	page.on('request', (request) => {
		if (new URL(request.url()).pathname === '/api/v1/articles/mark-all-read') {
			markAllReadRequests += 1;
		}
	});
	await page.getByRole('button', { name: 'Mark all read' }).click();
	const markAllDialog = page.getByRole('dialog', { name: 'Mark all as read?' });
	await expect(markAllDialog).toContainText('in feed “Bun Blog”');
	await markAllDialog.getByRole('button', { name: 'Cancel' }).click();
	await expect(markAllDialog).toHaveCount(0);
	expect(markAllReadRequests).toBe(0);
	await expect(unreadSummary).toHaveText(unreadBeforeCancel ?? '');
	await expect(alphaRow).toBeVisible();

	await expect(alphaRow).toContainText('Bun Blog');
	await expect(alphaRow).not.toContainText('Bun Team');
	await expect(alphaRow).not.toContainText('Alpha launch excerpt');
	await expect(alphaRow.locator('img[src="https://example.com/images/alpha.png"]')).toHaveCount(0);
	const betaRow = page.getByRole('button', { name: /Beta Update/ });
	await expect(betaRow).toBeVisible();

	await page.keyboard.press('j');
	await expect(page.getByRole('heading', { name: 'Alpha Launch' })).toBeVisible();
	await expect(alphaRow).toHaveAttribute('aria-current', 'true');
	const selectedAlphaBox = await alphaRow.boundingBox();
	expect(selectedAlphaBox?.height).toBeLessThanOrEqual(84);
	const readerVideo = page.locator('video[title="Media 1"]');
	await expect(readerVideo).toBeVisible();
	await readerVideo.scrollIntoViewIfNeeded();
	await readerVideo.click();
	await page.keyboard.press('j');
	await expect(page.getByRole('heading', { name: 'Beta Update' })).toBeVisible();
	await expect(betaRow).toHaveAttribute('aria-current', 'true');
	await page.keyboard.press('k');
	await expect(page.getByRole('heading', { name: 'Alpha Launch' })).toBeVisible();
	await expect(alphaRow).toHaveAttribute('aria-current', 'true');

	await page.getByPlaceholder('Search articles...').fill('Gamma');
	const gammaButton = page.getByRole('option', { name: /Gamma World/ });
	await expect(gammaButton).toBeVisible();
	await gammaButton.click();
	// The search-bar click navigates to /articles/:id. Wait for that
	// navigation to land and the reader pane to render the heading,
	// regardless of whether the surrounding feed-scope article list
	// still contains the article (the deep-link path renders it
	// directly from the single-article fetch).
	await page.waitForURL(/\/articles\//);
	await expect(page.getByRole('heading', { name: 'Gamma World' })).toBeVisible();

	await page.getByRole('button', { name: 'Preferences' }).press('Enter');
	const dialog = page.getByRole('dialog', { name: 'Preferences' });
	await expect(dialog).toBeVisible();
	await dialog.getByRole('button').first().press('/');
	await expect(page.getByRole('combobox', { name: 'Search articles' })).not.toBeFocused();
	await page.getByRole('combobox', { name: 'Theme' }).selectOption('dark');
	await page.getByRole('combobox', { name: 'Font Family' }).selectOption('Georgia');
	await page.getByRole('checkbox', { name: 'Hide read articles' }).check();
	await page.getByRole('button', { name: 'Close' }).click();
	await expect(page.locator('html')).toHaveClass(/dark/);

	await page.reload();
	await expect(page.getByText('All Feeds')).toBeVisible();
	await page.getByRole('button', { name: 'Preferences' }).click();
	await expect(page.getByRole('combobox', { name: 'Theme' })).toHaveValue('dark');
	await expect(page.getByRole('combobox', { name: 'Font Family' })).toHaveValue('Georgia');
	await expect(page.getByRole('checkbox', { name: 'Hide read articles' })).toBeChecked();
});

test('reader can manage categories and feeds from the sidebar', async ({ page }) => {
	test.setTimeout(90_000);
	await loginThroughUi(page, 'reader@example.com', 'password123');
	const appOrigin = new URL(page.url()).origin;
	const categoryName = `Daily ${Date.now()}`;
	const renamedCategory = `${categoryName} Updated`;
	const emptyCategory = `Empty ${Date.now()}`;

	await page.getByRole('button', { name: 'Add Category' }).click();
	await page.getByLabel('Name').fill(categoryName);
	await page.getByRole('button', { name: 'Add category' }).last().click();
	await expect(page.getByRole('button', { name: unreadBadgeName(categoryName) })).toBeVisible();

	await sidebarAction(page, categoryName, 'Edit');
	await page.getByLabel('Name').fill(renamedCategory);
	await page.getByRole('button', { name: 'Save changes' }).click();
	await expect(page.getByRole('button', { name: unreadBadgeName(renamedCategory) })).toBeVisible();

	await page.getByRole('button', { name: 'Add Feed' }).click();
	await page.getByLabel('Feed URL').fill(`${appOrigin}/test-feeds/devtools.xml`);
	await page.getByLabel('Feed category').selectOption({ label: renamedCategory });
	await submitQueuedFeed(page);
	await page.getByRole('button', { name: unreadBadgeName(renamedCategory) }).click();
	await expect(page.getByRole('button', { name: unreadBadgeName('DevTools Digest') })).toBeVisible({
		timeout: 30_000,
	});
	await page.getByRole('button', { name: unreadBadgeName('DevTools Digest') }).click();
	await expect(page.getByRole('button', { name: /Inspector improvements/ })).toBeVisible();

	await page.getByRole('button', { name: 'Add Category' }).click();
	await page.getByLabel('Name').fill(emptyCategory);
	await page.getByRole('button', { name: 'Add category' }).last().click();
	await expect(page.getByRole('button', { name: unreadBadgeName(emptyCategory) })).toBeVisible();

	await sidebarAction(page, emptyCategory, 'Delete');
	await page.getByRole('button', { name: 'Delete' }).last().click();
	await expect(page.getByRole('heading', { name: 'Delete category' })).toHaveCount(0);
	await expect(page.getByRole('button', { name: unreadBadgeName(emptyCategory) })).toHaveCount(0);

	await sidebarAction(page, 'DevTools Digest', 'Edit');
	await expect(page.getByLabel('Feed URL')).toHaveValue(`${appOrigin}/test-feeds/devtools.xml`);
	await page.getByLabel('Feed URL').fill(`${appOrigin}/test-feeds/platform.xml`);
	await page.getByLabel('Custom name (optional)').fill('My DevTools');
	const replacementResponse = page.waitForResponse(
		(response) =>
			response.url().includes('/api/v1/feeds/') &&
			response.request().method() === 'PATCH' &&
			response.status() === 200,
	);
	await page.getByRole('button', { name: 'Save changes' }).click();
	const replacementBody = (await (await replacementResponse).json()) as {
		data: { lifecycleStatus?: string; ingestionRequestId?: string | null };
	};
	expect(replacementBody.data.lifecycleStatus).toBe('replacement_pending');
	expect(replacementBody.data.ingestionRequestId).toBeTruthy();
	await expect(
		page.getByText(
			'Replacement validation is queued; the current source remains active until validation succeeds.',
		),
	).toBeVisible();
	await page.getByRole('button', { name: 'Done' }).click();
	const replacementFeedButton = page.getByRole('button', { name: unreadBadgeName('My DevTools') });
	await expect(replacementFeedButton).toBeVisible();
	await expect(page.getByRole('button', { name: /Platform release notes/ })).toBeVisible({
		timeout: 30_000,
	});

	await sidebarAction(page, 'My DevTools', 'Delete');
	await page.getByRole('button', { name: 'Delete' }).last().click();
	await expect(page.getByRole('heading', { name: 'Delete feed' })).toHaveCount(0);
	await expect(page.getByRole('button', { name: unreadBadgeName('My DevTools') })).toHaveCount(0);
});

test('pending feed creation reports queued validation honestly', async ({ page }) => {
	await loginThroughUi(page, 'reader@example.com', 'password123');
	await page.route('**/api/v1/feeds', async (route) => {
		if (route.request().method() !== 'POST') {
			await route.continue();
			return;
		}
		const body = route.request().postDataJSON() as { categoryId: string; feedUrl: string };
		await route.fulfill({
			status: 201,
			contentType: 'application/json',
			body: JSON.stringify({
				data: {
					id: '11111111-1111-4111-8111-111111111111',
					userId: '22222222-2222-4222-8222-222222222222',
					categoryId: body.categoryId,
					title: 'Pending source',
					feedUrl: body.feedUrl,
					siteUrl: null,
					faviconUrl: null,
					description: null,
					pollingIntervalMinutes: 60,
					lastSyncedAt: null,
					lastSyncError: null,
					lastSyncErrorAt: null,
					syncStatus: 'pending',
					lifecycleStatus: 'pending',
					createdAt: new Date().toISOString(),
					updatedAt: new Date().toISOString(),
					unreadCount: 0,
				},
			}),
		});
	});

	await page.getByRole('button', { name: 'Add Feed' }).click();
	await page.getByLabel('Feed URL').fill('https://example.com/pending.xml');
	await page.getByRole('button', { name: 'Add feed' }).last().click();

	await expect(page.getByText(/Validation is queued/)).toBeVisible();
	await expect(page.getByRole('button', { name: 'Done' })).toBeVisible();
});

test('feed health stays compact, dismissible, and actionable', async ({ page }) => {
	let reorderBody: { updates: Array<{ id: string; sortOrder: number }> } | null = null;
	await page.route('**/api/v1/categories/reorder', async (route) => {
		reorderBody = route.request().postDataJSON() as typeof reorderBody;
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({ data: { updated: reorderBody?.updates.length ?? 0 } }),
		});
	});
	await page.route('**/api/v1/categories', async (route) => {
		if (route.request().method() !== 'GET') {
			await route.continue();
			return;
		}
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({
				data: {
					totalUnread: 0,
					categories: [
						{
							id: 'health-category',
							userId: 'reader',
							parentCategoryId: null,
							name: 'Health checks',
							slug: 'health-checks',
							sortOrder: 0,
							createdAt: '2026-07-15T00:00:00.000Z',
							updatedAt: '2026-07-15T00:00:00.000Z',
							feedCount: 1,
							unreadCount: 0,
							feeds: [
								{
									id: 'broken-feed',
									userId: 'reader',
									categoryId: 'health-category',
									title: 'Broken Feed',
									feedUrl: 'https://example.com/broken.xml',
									siteUrl: 'https://example.com',
									faviconUrl: null,
									description: 'Feed description remains readable',
									pollingIntervalMinutes: 60,
									lastSyncedAt: null,
									lastSyncError: 'HTTP 403: Forbidden',
									lastSyncErrorAt: '2026-07-15T10:00:00.000Z',
									syncStatus: 'error',
									createdAt: '2026-07-15T00:00:00.000Z',
									updatedAt: '2026-07-15T10:00:00.000Z',
									unreadCount: 0,
								},
							],
							children: [],
						},
						{
							id: 'saved-category',
							userId: 'reader',
							parentCategoryId: null,
							name: 'Saved',
							slug: 'saved',
							sortOrder: 1,
							createdAt: '2026-07-15T00:00:00.000Z',
							updatedAt: '2026-07-15T00:00:00.000Z',
							feedCount: 0,
							unreadCount: 0,
							feeds: [],
							children: [],
						},
					],
				},
			}),
		});
	});

	await loginThroughUi(page, 'reader@example.com', 'password123');
	await page.setViewportSize({ width: 390, height: 844 });
	await page.getByRole('button', { name: 'Open menu' }).click();
	const healthStatus = page.getByRole('status', { name: '1 feed is not updating' });
	await expect(healthStatus).toBeVisible();
	await page.getByRole('button', { name: 'Expand Health checks' }).click();

	const warningIcon = page.getByRole('button', {
		name: 'Show health details for Broken Feed',
	});
	await warningIcon.click();
	await expect(page.getByRole('tooltip')).toContainText('Your SelfFeed account is not blocked');

	await page.getByRole('button', { name: 'Actions for Health checks' }).click();
	await page.getByRole('menuitem', { name: 'Move down' }).click();
	await expect(page.getByText('Health checks moved down to position 2 of 2.')).toBeAttached();
	expect(reorderBody).toEqual({
		updates: [
			{ id: 'saved-category', sortOrder: 0 },
			{ id: 'health-category', sortOrder: 1 },
		],
	});

	await page.getByRole('button', { name: 'Dismiss feed health summary' }).click();
	await expect(healthStatus).toHaveCount(0);

	await page.getByRole('button', { name: 'Broken Feed', exact: true }).hover();
	await sidebarAction(page, 'Broken Feed', 'Edit');
	await expect(page.getByRole('status', { name: 'Feed refresh issue' })).toContainText(
		'HTTP 403: Forbidden',
	);
});

test('reader can add and read a feed through the authenticated fallback relay', async ({
	page,
}) => {
	const blockedFeedUrl = process.env.PLAYWRIGHT_RELAY_BLOCKED_FEED_URL;
	test.skip(
		!blockedFeedUrl,
		'Relay fallback server is available only in the repository E2E harness',
	);
	await loginThroughUi(page, 'reader@example.com', 'password123');
	const categoryName = `Relay ${Date.now()}`;

	await page.getByRole('button', { name: 'Add Category' }).click();
	await page.getByLabel('Name').fill(categoryName);
	await page.getByRole('button', { name: 'Add category' }).last().click();
	await expect(page.getByRole('button', { name: unreadBadgeName(categoryName) })).toBeVisible();

	await page.getByRole('button', { name: 'Add Feed' }).click();
	await page.getByLabel('Feed URL').fill(blockedFeedUrl!);
	await page.getByLabel('Feed category').selectOption({ label: categoryName });
	await submitQueuedFeed(page);

	await page.getByRole('button', { name: unreadBadgeName(categoryName) }).click();
	const feedButton = page.getByRole('button', { name: unreadBadgeName('Relay Hardware News') });
	await expect(feedButton).toBeVisible({ timeout: 30_000 });
	await feedButton.click();
	await expect(page.getByRole('button', { name: /Relay fallback article/ })).toBeVisible();
});

test('user sees unread badges, respects publisher cooldown, and loads older articles on scroll', async ({
	page,
}) => {
	const email = `scroll-${Date.now()}@example.com`;
	await page.goto('/');
	await page.getByRole('button', { name: 'Register' }).click();
	await page.getByLabel('Email').fill(email);
	await page.getByLabel('Password').fill('password123');
	await page.getByRole('button', { name: 'Create Account' }).click();
	await expect(page.getByText(email)).toBeVisible();

	const appOrigin = new URL(page.url()).origin;
	const categoryName = `Scroll ${Date.now()}`;

	await page.getByRole('button', { name: 'Add Category' }).click();
	await page.getByLabel('Name').fill(categoryName);
	await page.getByRole('button', { name: 'Add category' }).last().click();
	await page.getByRole('button', { name: unreadBadgeName(categoryName) }).click();

	await page.getByRole('button', { name: 'Add Feed' }).click();
	await page.getByLabel('Feed URL').fill(`${appOrigin}/test-feeds/infinite-scroll.xml`);
	await page.getByLabel('Feed category').selectOption({ label: categoryName });
	await submitQueuedFeed(page);

	const feedButton = page.getByRole('button', { name: unreadBadgeName('Infinite Scroll Digest') });
	await expect(feedButton).toBeVisible({ timeout: 30_000 });
	await feedButton.click();

	await expect(
		page.getByRole('button', { name: articleTitleName('Infinite Story 35') }),
	).toBeVisible();
	await expect(feedButton).toContainText('35');
	await expect(page.getByRole('button', { name: /All Feeds/ })).toContainText('35');
	await expect(
		page.getByRole('button', { name: articleTitleName('Infinite Story 5') }),
	).toHaveCount(0);

	await page.getByRole('button', { name: articleTitleName('Infinite Story 35') }).click();
	await expect(page.getByRole('heading', { name: 'Infinite Story 35', level: 1 })).toBeVisible();
	await expect(feedButton).toContainText('35');
	await expect(page.getByRole('button', { name: /All Feeds/ })).toContainText('35');
	await page.getByRole('button', { name: 'Mark read', exact: true }).click();
	await expect(feedButton).toContainText('34');
	await expect(page.getByRole('button', { name: /All Feeds/ })).toContainText('34');

	await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeDisabled();

	await page.getByTestId('article-list-scroll').evaluate((element) => {
		element.scrollTop = element.scrollHeight;
	});
	await expect(
		page.getByRole('button', { name: articleTitleName('Infinite Story 5') }),
	).toBeVisible();
	const oldestArticle = page.getByRole('button', { name: articleTitleName('Infinite Story 1') });
	await oldestArticle.scrollIntoViewIfNeeded();
	await expect(oldestArticle).toBeVisible();
});

test('reader sees the category delete warning for linked feeds and can import OPML files', async ({
	page,
}) => {
	await loginThroughUi(page, 'reader@example.com', 'password123');
	const appOrigin = new URL(page.url()).origin;
	const categoryName = `Linked ${Date.now()}`;

	await page.getByRole('button', { name: 'Add Category' }).click();
	await page.getByLabel('Name').fill(categoryName);
	await page.getByRole('button', { name: 'Add category' }).last().click();

	await page.getByRole('button', { name: 'Add Feed' }).click();
	await page.getByLabel('Feed URL').fill(`${appOrigin}/test-feeds/platform.xml`);
	await page.getByLabel('Feed category').selectOption({ label: categoryName });
	await submitQueuedFeed(page, 'active');
	await page.getByRole('button', { name: unreadBadgeName(categoryName) }).click();
	await expect(page.getByRole('button', { name: unreadBadgeName('Platform Weekly') })).toBeVisible({
		timeout: 30_000,
	});

	await sidebarAction(page, categoryName, 'Delete');
	await expect(
		page.getByText('server will block deletion until they are moved or removed'),
	).toBeVisible();
	await page.getByRole('button', { name: 'Try delete' }).last().click();
	await expect(
		page.getByText('Cannot delete category with feeds. Move or delete feeds first.'),
	).toBeVisible();
	await page.getByRole('button', { name: 'Cancel' }).click();

	await page.getByRole('button', { name: 'Import OPML' }).click();
	const opmlInput = page.getByLabel('OPML file');
	const opml = `<?xml version="1.0" encoding="UTF-8"?>
		<opml version="2.0">
			<body>
				<outline text="Imported Group">
					<outline text="Imported Subgroup">
						<outline text="DevTools Digest" xmlUrl="${appOrigin}/test-feeds/devtools.xml" />
						<outline text="Platform Weekly" xmlUrl="${appOrigin}/test-feeds/platform.xml" />
						<outline text="DevTools Digest Duplicate" xmlUrl="${appOrigin}/test-feeds/devtools.xml" />
					</outline>
				</outline>
			</body>
		</opml>`;
	await opmlInput.setInputFiles({
		name: 'feeds.opml',
		mimeType: 'text/xml',
		buffer: Buffer.from(opml),
	});
	await page.getByRole('button', { name: 'Import feeds' }).click();
	await expect(page.getByText('Import summary')).toBeVisible();
	await expect(page.getByText('Created categories')).toBeVisible();
	await expect(page.getByText('Skipped duplicates')).toBeVisible();
	await expect(page.getByRole('button', { name: unreadBadgeName('Imported Group') })).toBeVisible();

	await page.getByRole('button', { name: 'Close' }).click();
	await page.getByRole('button', { name: 'Import OPML' }).click();
	await opmlInput.setInputFiles({
		name: 'broken.opml',
		mimeType: 'text/xml',
		buffer: Buffer.from('not xml'),
	});
	await page.getByRole('button', { name: 'Import feeds' }).click();
	await expect(page.getByText('Invalid OPML file')).toBeVisible();
});

test('admin can lock registration and registration button is hidden', async ({ page, request }) => {
	await setRegistrationLocked(request, true);
	await page.goto('/');
	await expect(page.getByRole('button', { name: 'Register' })).toBeHidden();

	// Verify direct API registration is blocked
	const response = await request.post(`${apiBaseUrl}/auth/register`, {
		data: {
			email: `blocked-${Date.now()}@example.com`,
			password: 'password123',
		},
	});
	expect(response.status()).toBe(403);
	const body = await response.json();
	expect(body.error.message).toContain('Registration is currently closed');
});
