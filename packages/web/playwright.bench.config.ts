import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
	testDir: './tests/bench',
	testMatch: /web\.bench\.spec\.ts/,
	fullyParallel: false,
	workers: 1,
	timeout: 120_000,
	retries: 0,
	use: {
		baseURL: process.env.PLAYWRIGHT_BASE_URL ?? 'http://127.0.0.1:4173',
		trace: 'off',
		screenshot: 'off',
		headless: true,
	},
	projects: [
		{
			name: 'desktop-chromium',
			use: { ...devices['Desktop Chrome'] },
		},
	],
});
