import { type APIRequestContext, expect, type Page } from '@playwright/test';
import type { ApiResponse, LoginResponse } from '@self-feed/shared';

export const apiBaseUrl = process.env.PLAYWRIGHT_API_BASE_URL ?? 'http://127.0.0.1:3100/api/v1';

export async function loginThroughApi(
	request: APIRequestContext,
	email = 'reader@example.com',
	password = 'password123',
) {
	const response = await request.post(`${apiBaseUrl}/auth/login`, { data: { email, password } });
	expect(response.ok()).toBeTruthy();
	const { data }: ApiResponse<LoginResponse> = await response.json();
	return data.tokens.accessToken;
}

let adminToken: string | undefined;

export async function setRegistrationLocked(request: APIRequestContext, locked: boolean) {
	const update = (token: string) =>
		request.patch(`${apiBaseUrl}/admin/settings`, {
			headers: { Authorization: `Bearer ${token}` },
			data: { registrationLocked: locked },
		});
	adminToken ??= await loginThroughApi(request, 'admin@example.com');
	let response = await update(adminToken);
	if (response.status() === 401) {
		adminToken = await loginThroughApi(request, 'admin@example.com');
		response = await update(adminToken);
	}
	expect(response.ok()).toBeTruthy();
}

export async function loginThroughUi(
	page: Page,
	email = 'reader@example.com',
	password = 'password123',
) {
	await page.goto('/');
	await page.getByLabel('Email').fill(email);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Sign In' }).click();
	await expect(page.getByText('All Feeds')).toBeVisible();
	await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
}

export function unreadBadgeName(name: string) {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return new RegExp(`^${escaped}(?: \\d+ feeds?)?(?: \\d+)?$`);
}
