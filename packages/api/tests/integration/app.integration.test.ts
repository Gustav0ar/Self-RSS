import { createServer } from 'node:http';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { createDeps } from '../../src/config/deps.js';
import { clearEnvCache } from '../../src/config/env.js';
import { closeDb, getDb } from '../../src/db/client.js';
import { CacheKeys, closeRedis, getRedis } from '../../src/db/redis.js';
import {
	articles,
	auditLogs,
	authSessions,
	feedFetchJobs,
	feeds,
	syncRuns,
	users,
} from '../../src/db/schema.js';
import { createDurableDeliveryWorker } from '../../src/jobs/durable-ingestion-runtime.js';
import { DurableFeedScheduler } from '../../src/services/durable-feed-scheduler.js';
import { DurableFeedWorker } from '../../src/services/durable-feed-worker.js';
import { FeedService } from '../../src/services/feed.service.js';
import { RATE_LIMITS } from '../../src/utils/rate-limiter.js';
import { createTokenUtils } from '../../src/utils/tokens.js';

const DATABASE_URL = process.env.DATABASE_URL;
const REDIS_URL = process.env.REDIS_URL;
const JWT_SECRET = process.env.JWT_SECRET;
const JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET;

if (!DATABASE_URL || !REDIS_URL || !JWT_SECRET || !JWT_REFRESH_SECRET) {
	throw new Error(
		'Integration tests require DATABASE_URL, REDIS_URL, JWT_SECRET, and JWT_REFRESH_SECRET',
	);
}

const db = getDb(DATABASE_URL);
const redis = getRedis(REDIS_URL);
const tokenUtils = createTokenUtils(JWT_SECRET, JWT_REFRESH_SECRET, '15m', '7d');
const deps = createDeps(db, redis, tokenUtils, {
	timeoutMs: 5000,
	maxContentLength: 1024 * 1024,
	concurrency: 1,
	allowPrivateHosts: true,
});
const app = createApp(deps, tokenUtils);
const v2Deps = createDeps(db, redis, tokenUtils, {
	timeoutMs: 5000,
	maxContentLength: 1024 * 1024,
	concurrency: 4,
	allowPrivateHosts: true,
	pipelineMode: 'v2',
});
const v2App = createApp(v2Deps, tokenUtils);

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function getCookieHeader(response: Response) {
	const cookie = response.headers.get('set-cookie');
	return cookie ? cookie.split(';')[0] : null;
}

async function resetDatabase() {
	db.run(sql.raw('PRAGMA foreign_keys = OFF;'));
	const tables = [
		'feed_discovery_candidates',
		'feed_refresh_request_items',
		'feed_snapshot_deliveries',
		'feed_fetch_snapshots',
		'feed_fetch_jobs',
		'feed_refresh_requests',
		'audit_logs',
		'auth_sessions',
		'sync_runs',
		'article_media',
		'article_saves',
		'article_reads',
		'articles',
		'feeds',
		'feed_sources',
		'feed_origins',
		'categories',
		'user_metrics_daily',
		'user_preferences',
		'app_settings',
		'users',
	];
	for (const table of tables) {
		db.run(sql.raw(`DELETE FROM ${table};`));
	}
	try {
		db.run(sql.raw('DELETE FROM sqlite_sequence;'));
	} catch (_e) {
		// Ignore if sqlite_sequence does not exist
	}
	db.run(sql.raw('PRAGMA foreign_keys = ON;'));
	await redis.flushall();
}

async function jsonRequest(path: string, init: RequestInit = {}) {
	const response = await app.request(path, init);
	const body = await response.json().catch(() => null);
	return { response, body };
}

async function registerUser(email: string, password = 'password123') {
	return jsonRequest('/api/v1/auth/register', {
		method: 'POST',
		headers: JSON_HEADERS,
		body: JSON.stringify({ email, password }),
	});
}

async function authedRequest(path: string, token: string, init: RequestInit = {}) {
	return jsonRequest(path, {
		...init,
		headers: {
			...(init.headers ?? {}),
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json',
		},
	});
}

async function v2AuthedRequest(path: string, token: string, init: RequestInit = {}) {
	const response = await v2App.request(path, {
		...init,
		headers: {
			...(init.headers ?? {}),
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json',
		},
	});
	return { response, body: await response.json().catch(() => null) };
}

async function authedFormRequest(path: string, token: string, body: FormData) {
	const response = await app.request(path, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${token}`,
		},
		body,
	});
	const payload = await response.json().catch(() => null);
	return { response, body: payload };
}

function createSseReader(response: Response) {
	const reader = response.body?.getReader();
	if (!reader) {
		throw new Error('Expected streaming response body');
	}
	const decoder = new TextDecoder();
	let buffer = '';

	function parse(rawEvent: string) {
		let event = 'message';
		const data: string[] = [];
		for (const rawLine of rawEvent.split('\n')) {
			const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
			if (line.startsWith(':')) {
				continue;
			}
			const separator = line.indexOf(':');
			const field = separator === -1 ? line : line.slice(0, separator);
			const rawValue = separator === -1 ? '' : line.slice(separator + 1);
			const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;
			if (field === 'event') {
				event = value;
			} else if (field === 'data') {
				data.push(value);
			}
		}
		return { event, data: data.length ? JSON.parse(data.join('\n')) : null };
	}

	return {
		async next(timeoutMs = 2000) {
			let timeoutId: ReturnType<typeof setTimeout> | null = null;
			const timeout = new Promise<never>((_, reject) => {
				timeoutId = setTimeout(
					() => reject(new Error('Timed out waiting for SSE event')),
					timeoutMs,
				);
			});

			try {
				return await Promise.race([
					(async () => {
						while (true) {
							const eventBoundary = buffer.indexOf('\n\n');
							if (eventBoundary >= 0) {
								const rawEvent = buffer.slice(0, eventBoundary);
								buffer = buffer.slice(eventBoundary + 2);
								if (rawEvent.trim()) {
									return parse(rawEvent);
								}
							}

							const { done, value } = await reader.read();
							if (done) {
								throw new Error('SSE stream closed before the next event');
							}
							buffer += decoder.decode(value, { stream: true });
						}
					})(),
					timeout,
				]);
			} finally {
				if (timeoutId) {
					clearTimeout(timeoutId);
				}
			}
		},
		async cancel() {
			await reader.cancel();
		},
	};
}

async function startFeedServer(xml: string) {
	let requestCount = 0;
	const server = createServer((_req, res) => {
		requestCount += 1;
		res.writeHead(200, { 'Content-Type': 'application/rss+xml; charset=utf-8' });
		res.end(xml);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Failed to start test RSS server');
	}
	return {
		url: `http://127.0.0.1:${address.port}/feed.xml`,
		get requestCount() {
			return requestCount;
		},
		async stop() {
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
		},
	};
}

beforeAll(async () => {
	await redis.connect();
});

beforeEach(async () => {
	await resetDatabase();
});

afterAll(async () => {
	await deps.services.realtime.close();
	await v2Deps.services.realtime.close();
	await closeRedis();
	await closeDb();
});

describe('API integration', () => {
	it('rejects access and refresh after absolute or idle session expiration', async () => {
		const absolute = await registerUser('absolute-expiry@example.com');
		const [absoluteSession] = await db.select().from(authSessions);
		expect(absoluteSession).toBeDefined();
		await db
			.update(authSessions)
			.set({ expiresAt: new Date(Date.now() - 1_000) })
			.where(eq(authSessions.id, absoluteSession!.id));
		expect(
			(await authedRequest('/api/v1/auth/me', absolute.body.data.tokens.accessToken as string))
				.response.status,
		).toBe(401);
		expect(
			(
				await jsonRequest('/api/v1/auth/refresh', {
					method: 'POST',
					headers: { Cookie: getCookieHeader(absolute.response)! },
				})
			).response.status,
		).toBe(401);

		await resetDatabase();
		const idle = await registerUser('idle-expiry@example.com');
		const [idleSession] = await db.select().from(authSessions);
		expect(idleSession).toBeDefined();
		await db
			.update(authSessions)
			.set({ lastSeenAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1_000) })
			.where(eq(authSessions.id, idleSession!.id));
		expect(
			(await authedRequest('/api/v1/auth/me', idle.body.data.tokens.accessToken as string)).response
				.status,
		).toBe(401);
	});

	it('paginates owned feed sync history and sanitizes stored errors', async () => {
		const owner = await registerUser('history-owner@example.com');
		const ownerToken = owner.body.data.tokens.accessToken as string;
		const category = await authedRequest('/api/v1/categories', ownerToken, {
			method: 'POST',
			body: JSON.stringify({ name: 'History' }),
		});
		const [feed] = await db
			.insert(feeds)
			.values({
				userId: owner.body.data.user.id,
				categoryId: category.body.data.id,
				feedUrl: 'https://example.com/history.xml',
				title: 'History feed',
			})
			.returning();
		expect(feed).toBeDefined();
		await db.insert(syncRuns).values([
			{
				feedId: feed!.id,
				status: 'failed',
				startedAt: new Date('2026-01-02T00:00:00.000Z'),
				finishedAt: new Date('2026-01-02T00:00:05.000Z'),
				httpStatus: 503,
				errorMessage: 'x'.repeat(700),
			},
			{
				feedId: feed!.id,
				status: 'success',
				startedAt: new Date('2026-01-01T00:00:00.000Z'),
				finishedAt: new Date('2026-01-01T00:00:03.000Z'),
				httpStatus: 200,
				itemCount: 12,
			},
		]);

		const firstPage = await authedRequest(
			`/api/v1/feeds/${feed!.id}/sync-runs?limit=1`,
			ownerToken,
		);
		expect(firstPage.response.status).toBe(200);
		expect(firstPage.body.data.runs).toHaveLength(1);
		expect(firstPage.body.data.runs[0].feedTitle).toBe('History feed');
		expect(firstPage.body.data.runs[0].errorMessage).toHaveLength(500);
		expect(firstPage.body.data.hasMore).toBe(true);

		const secondPage = await authedRequest(
			`/api/v1/feeds/${feed!.id}/sync-runs?limit=1&cursor=${firstPage.body.data.cursor}`,
			ownerToken,
		);
		expect(secondPage.body.data.runs[0].status).toBe('success');
		expect(secondPage.body.data.hasMore).toBe(false);

		const foreign = await registerUser('history-foreign@example.com');
		const foreignResult = await authedRequest(
			`/api/v1/feeds/${feed!.id}/sync-runs`,
			foreign.body.data.tokens.accessToken,
		);
		expect(foreignResult.response.status).toBe(404);
		expect(await db.select().from(feeds)).toHaveLength(1);
	});

	it('blocks public registration when ALLOW_REGISTRATION is false, even for bootstrap admin', async () => {
		const previousAllowRegistration = process.env.ALLOW_REGISTRATION;
		process.env.ALLOW_REGISTRATION = 'false';
		clearEnvCache();

		try {
			const status = await jsonRequest('/api/v1/auth/registration-status');
			expect(status.response.status).toBe(200);
			expect(status.body.data.registrationEnabled).toBe(false);

			const blocked = await registerUser('bootstrap-blocked@example.com');
			expect(blocked.response.status).toBe(403);
			expect(blocked.body.error.message).toContain('Registration is disabled');

			const userCountRows = await db.select({ count: sql<number>`count(*)` }).from(users);
			expect(userCountRows[0]?.count).toBe(0);
		} finally {
			if (previousAllowRegistration === undefined) {
				delete process.env.ALLOW_REGISTRATION;
			} else {
				process.env.ALLOW_REGISTRATION = previousAllowRegistration;
			}
			clearEnvCache();
		}
	});

	it('covers auth, refresh, logout, registration lock, and admin user creation', async () => {
		await deps.repos.settings.update({ registrationLocked: true });

		const registered = await registerUser('user@example.com');
		expect(registered.response.status).toBe(201);
		expect(registered.body.data.user.email).toBe('user@example.com');
		expect(registered.body.data.user.role).toBe('admin');

		const me = await authedRequest('/api/v1/auth/me', registered.body.data.tokens.accessToken);
		expect(me.response.status).toBe(200);
		expect(me.body.data.email).toBe('user@example.com');
		expect(me.body.data.role).toBe('admin');

		const refreshCookie = getCookieHeader(registered.response);
		expect(refreshCookie).toBeTruthy();

		const refreshed = await jsonRequest('/api/v1/auth/refresh', {
			method: 'POST',
			headers: {
				Cookie: refreshCookie!,
			},
		});
		expect(refreshed.response.status).toBe(200);
		expect(refreshed.body.data.tokens.accessToken).not.toBe(
			registered.body.data.tokens.accessToken,
		);

		const rotatedRefreshCookie = getCookieHeader(refreshed.response);
		expect(rotatedRefreshCookie).toBeTruthy();

		const reusedRefresh = await jsonRequest('/api/v1/auth/refresh', {
			method: 'POST',
			headers: {
				Cookie: refreshCookie!,
			},
		});
		expect(reusedRefresh.response.status).toBe(401);
		expect(reusedRefresh.response.headers.get('set-cookie')).toBeNull();

		const adminToken = refreshed.body.data.tokens.accessToken;

		const sessions = await authedRequest('/api/v1/auth/sessions', adminToken);
		expect(sessions.response.status).toBe(200);
		expect(sessions.body.data.sessions).toHaveLength(1);
		expect(sessions.body.data.sessions[0].current).toBe(true);

		const [storedSession] = await db.select().from(authSessions);
		expect(storedSession).toBeTruthy();
		expect(await redis.get(CacheKeys.authSessionActive(storedSession!.id))).toBeNull();
		expect(await redis.get(CacheKeys.authSessionRevoked(storedSession!.id))).toBeNull();
		const unchangedHash = storedSession!.refreshTokenHash;
		const staleRotate = await deps.repos.authSession.rotate(
			storedSession!.id,
			'stale-refresh-token-hash',
			'next-refresh-token-hash',
			{ deviceName: 'Stale rotation' },
		);
		expect(staleRotate).toBeUndefined();
		const [unchangedSession] = await db.select().from(authSessions);
		expect(unchangedSession!.refreshTokenHash).toBe(unchangedHash);
		expect(unchangedSession!.deviceName).not.toBe('Stale rotation');

		const androidLogin = await jsonRequest('/api/v1/auth/login', {
			method: 'POST',
			headers: {
				...JSON_HEADERS,
				'X-Self-Feed-Client-Id': 'android-client',
				'X-Self-Feed-Device-Name': 'Android app on Pixel 8',
				'X-Forwarded-For': '203.0.113.10',
			},
			body: JSON.stringify({ email: 'user@example.com', password: 'password123' }),
		});
		expect(androidLogin.response.status).toBe(200);

		const sessionsWithAndroid = await authedRequest('/api/v1/auth/sessions', adminToken);
		expect(sessionsWithAndroid.response.status).toBe(200);
		expect(sessionsWithAndroid.body.data.sessions).toHaveLength(2);
		const androidSession = sessionsWithAndroid.body.data.sessions.find(
			(session: { deviceName: string }) => session.deviceName === 'Android app on Pixel 8',
		);
		if (!androidSession) {
			throw new Error('Expected Android session to be listed');
		}

		const revokedAndroid = await authedRequest(
			`/api/v1/auth/sessions/${androidSession.id}`,
			adminToken,
			{ method: 'DELETE' },
		);
		expect(revokedAndroid.response.status).toBe(200);
		expect(await redis.get(CacheKeys.authSessionActive(androidSession.id))).toBeNull();
		expect(await redis.get(CacheKeys.authSessionRevoked(androidSession.id))).toBe('1');
		const revokedAndroidTtl = await redis.ttl(CacheKeys.authSessionRevoked(androidSession.id));
		expect(revokedAndroidTtl).toBeGreaterThan(0);
		expect(revokedAndroidTtl).toBeLessThanOrEqual(tokenUtils.accessExpiresIn);

		const revokedAndroidMe = await authedRequest(
			'/api/v1/auth/me',
			androidLogin.body.data.tokens.accessToken,
		);
		expect(revokedAndroidMe.response.status).toBe(401);

		const lockRegistration = await authedRequest('/api/v1/admin/settings', adminToken, {
			method: 'PATCH',
			body: JSON.stringify({ registrationLocked: true }),
		});
		expect(lockRegistration.response.status).toBe(200);
		expect(lockRegistration.body.data.registrationLocked).toBe(true);

		const blocked = await registerUser('blocked@example.com');
		expect(blocked.response.status).toBe(403);
		expect(blocked.body.error.message).toContain('Registration is currently closed');

		const createdByAdmin = await authedRequest('/api/v1/admin/users', adminToken, {
			method: 'POST',
			body: JSON.stringify({ email: 'manual@example.com', password: 'password123', role: 'user' }),
		});
		expect(createdByAdmin.response.status).toBe(201);
		expect(createdByAdmin.body.data.email).toBe('manual@example.com');

		const auditLogCounts = await db.select({ count: sql<number>`count(*)` }).from(auditLogs);
		expect(auditLogCounts[0]?.count).toBe(2);

		const listedUsers = await authedRequest('/api/v1/admin/users?limit=1', adminToken);
		expect(listedUsers.response.status).toBe(200);
		expect(listedUsers.body.data.users).toHaveLength(1);
		expect(listedUsers.body.data.users[0]).not.toHaveProperty('passwordHash');
		expect(listedUsers.body.data.hasMore).toBe(true);

		const manualLogin = await jsonRequest('/api/v1/auth/login', {
			method: 'POST',
			body: JSON.stringify({ email: 'manual@example.com', password: 'password123' }),
		});
		expect(manualLogin.response.status).toBe(200);
		const manualToken = manualLogin.body.data.tokens.accessToken as string;

		const deactivateManual = await authedRequest(
			`/api/v1/admin/users/${createdByAdmin.body.data.id}`,
			adminToken,
			{ method: 'PATCH', body: JSON.stringify({ isActive: false }) },
		);
		expect(deactivateManual.response.status).toBe(200);
		expect(deactivateManual.body.data.isActive).toBe(false);
		expect((await authedRequest('/api/v1/auth/me', manualToken)).response.status).toBe(401);

		const reactivateManual = await authedRequest(
			`/api/v1/admin/users/${createdByAdmin.body.data.id}`,
			adminToken,
			{ method: 'PATCH', body: JSON.stringify({ isActive: true }) },
		);
		expect(reactivateManual.response.status).toBe(200);

		const resetManual = await authedRequest(
			`/api/v1/admin/users/${createdByAdmin.body.data.id}/reset-password`,
			adminToken,
			{ method: 'POST', body: JSON.stringify({ password: 'new-password123' }) },
		);
		expect(resetManual.response.status).toBe(200);
		expect(resetManual.body.data).not.toHaveProperty('passwordHash');
		expect(
			(
				await jsonRequest('/api/v1/auth/login', {
					method: 'POST',
					body: JSON.stringify({ email: 'manual@example.com', password: 'password123' }),
				})
			).response.status,
		).toBe(401);
		expect(
			(
				await jsonRequest('/api/v1/auth/login', {
					method: 'POST',
					body: JSON.stringify({ email: 'manual@example.com', password: 'new-password123' }),
				})
			).response.status,
		).toBe(200);

		const blockedSelfDemotion = await authedRequest(
			`/api/v1/admin/users/${registered.body.data.user.id}`,
			adminToken,
			{ method: 'PATCH', body: JSON.stringify({ role: 'user' }) },
		);
		expect(blockedSelfDemotion.response.status).toBe(400);
		expect((await authedRequest('/api/v1/auth/me', adminToken)).response.status).toBe(200);

		const logout = await jsonRequest('/api/v1/auth/logout', {
			method: 'POST',
			headers: {
				Cookie: rotatedRefreshCookie!,
			},
		});
		expect(logout.response.status).toBe(200);
		expect(await redis.get(CacheKeys.authSessionActive(storedSession!.id))).toBeNull();
		expect(await redis.get(CacheKeys.authSessionRevoked(storedSession!.id))).toBe('1');
		const loggedOutTtl = await redis.ttl(CacheKeys.authSessionRevoked(storedSession!.id));
		expect(loggedOutTtl).toBeGreaterThan(0);
		expect(loggedOutTtl).toBeLessThanOrEqual(tokenUtils.accessExpiresIn);

		const revokedRefresh = await jsonRequest('/api/v1/auth/refresh', {
			method: 'POST',
			headers: {
				Cookie: rotatedRefreshCookie!,
			},
		});
		expect(revokedRefresh.response.status).toBe(401);

		const loggedOutAccess = await authedRequest('/api/v1/auth/me', adminToken);
		expect(loggedOutAccess.response.status).toBe(401);
	});

	it('changes a password by rotating credentials and revoking every old session', async () => {
		const registered = await registerUser('password-change@example.com', 'current-password');
		const originalToken = registered.body.data.tokens.accessToken as string;
		const originalCookie = getCookieHeader(registered.response);
		expect(originalCookie).toBeTruthy();

		const secondLogin = await jsonRequest('/api/v1/auth/login', {
			method: 'POST',
			headers: JSON_HEADERS,
			body: JSON.stringify({
				email: 'password-change@example.com',
				password: 'current-password',
			}),
		});
		const secondToken = secondLogin.body.data.tokens.accessToken as string;

		const rejected = await authedRequest('/api/v1/auth/change-password', originalToken, {
			method: 'POST',
			headers: { Cookie: originalCookie! },
			body: JSON.stringify({
				currentPassword: 'wrong-password',
				newPassword: 'new-password-123',
			}),
		});
		expect(rejected.response.status).toBe(400);
		expect((await authedRequest('/api/v1/auth/me', secondToken)).response.status).toBe(200);

		const changed = await authedRequest('/api/v1/auth/change-password', originalToken, {
			method: 'POST',
			headers: {
				Cookie: originalCookie!,
				'X-Self-Feed-Client-Id': 'rotated-client',
			},
			body: JSON.stringify({
				currentPassword: 'current-password',
				newPassword: 'new-password-123',
			}),
		});
		expect(changed.response.status).toBe(200);
		const rotatedToken = changed.body.data.tokens.accessToken as string;
		const rotatedCookie = getCookieHeader(changed.response);
		expect(rotatedCookie).toBeTruthy();
		expect((await authedRequest('/api/v1/auth/me', rotatedToken)).response.status).toBe(200);
		expect((await authedRequest('/api/v1/auth/me', originalToken)).response.status).toBe(401);
		expect((await authedRequest('/api/v1/auth/me', secondToken)).response.status).toBe(401);

		const sessions = await authedRequest('/api/v1/auth/sessions', rotatedToken);
		expect(sessions.body.data.sessions).toHaveLength(1);
		expect(sessions.body.data.sessions[0]).toMatchObject({
			clientId: 'rotated-client',
			current: true,
		});
		expect(
			(
				await jsonRequest('/api/v1/auth/login', {
					method: 'POST',
					headers: JSON_HEADERS,
					body: JSON.stringify({
						email: 'password-change@example.com',
						password: 'current-password',
					}),
				})
			).response.status,
		).toBe(401);
		expect(
			(
				await jsonRequest('/api/v1/auth/login', {
					method: 'POST',
					headers: JSON_HEADERS,
					body: JSON.stringify({
						email: 'password-change@example.com',
						password: 'new-password-123',
					}),
				})
			).response.status,
		).toBe(200);
		const refreshed = await jsonRequest('/api/v1/auth/refresh', {
			method: 'POST',
			headers: { Cookie: rotatedCookie! },
		});
		expect(refreshed.response.status).toBe(200);
	});

	it('only records session IPs from proxy headers when proxy trust is enabled', async () => {
		const previousTrustProxy = process.env.TRUST_PROXY;
		process.env.TRUST_PROXY = 'false';
		clearEnvCache();

		try {
			const registered = await jsonRequest('/api/v1/auth/register', {
				method: 'POST',
				headers: {
					...JSON_HEADERS,
					'X-Forwarded-For': '198.51.100.1',
					'X-Self-Feed-Device-Name': 'Untrusted browser',
				},
				body: JSON.stringify({ email: 'proxy-user@example.com', password: 'password123' }),
			});
			expect(registered.response.status).toBe(201);

			const untrustedSessions = await authedRequest(
				'/api/v1/auth/sessions',
				registered.body.data.tokens.accessToken,
			);
			expect(untrustedSessions.response.status).toBe(200);
			expect(untrustedSessions.body.data.sessions[0].ipAddress).toBeNull();

			process.env.TRUST_PROXY = 'true';
			clearEnvCache();

			const trustedLogin = await jsonRequest('/api/v1/auth/login', {
				method: 'POST',
				headers: {
					...JSON_HEADERS,
					'X-Forwarded-For': '203.0.113.25',
					'X-Self-Feed-Device-Name': 'Trusted browser',
				},
				body: JSON.stringify({ email: 'proxy-user@example.com', password: 'password123' }),
			});
			expect(trustedLogin.response.status).toBe(200);

			const trustedSessions = await authedRequest(
				'/api/v1/auth/sessions',
				trustedLogin.body.data.tokens.accessToken,
			);
			const trustedSession = trustedSessions.body.data.sessions.find(
				(session: { deviceName: string }) => session.deviceName === 'Trusted browser',
			);
			expect(trustedSession?.ipAddress).toBe('203.0.113.25');

			const fallbackLogin = await jsonRequest('/api/v1/auth/login', {
				method: 'POST',
				headers: {
					...JSON_HEADERS,
					'X-Forwarded-For': 'not an ip',
					'X-Real-Ip': 'also not an ip',
					'CF-Connecting-IP': '198.51.100.77',
					'X-Self-Feed-Device-Name': 'Fallback proxy browser',
				},
				body: JSON.stringify({ email: 'proxy-user@example.com', password: 'password123' }),
			});
			expect(fallbackLogin.response.status).toBe(200);

			const fallbackSessions = await authedRequest(
				'/api/v1/auth/sessions',
				fallbackLogin.body.data.tokens.accessToken,
			);
			const fallbackSession = fallbackSessions.body.data.sessions.find(
				(session: { deviceName: string }) => session.deviceName === 'Fallback proxy browser',
			);
			expect(fallbackSession?.ipAddress).toBe('198.51.100.77');
		} finally {
			if (previousTrustProxy === undefined) {
				delete process.env.TRUST_PROXY;
			} else {
				process.env.TRUST_PROXY = previousTrustProxy;
			}
			clearEnvCache();
		}
	});

	it('bounds stored session metadata from request headers', async () => {
		const longDeviceName = 'D'.repeat(180);
		const longClientId = 'C'.repeat(220);
		const longUserAgent = 'U'.repeat(700);
		const registered = await jsonRequest('/api/v1/auth/register', {
			method: 'POST',
			headers: {
				...JSON_HEADERS,
				'User-Agent': longUserAgent,
				'X-Self-Feed-Client-Id': ` ${longClientId} `,
				'X-Self-Feed-Device-Name': ` ${longDeviceName} `,
			},
			body: JSON.stringify({ email: 'metadata-user@example.com', password: 'password123' }),
		});
		expect(registered.response.status).toBe(201);

		const sessions = await authedRequest(
			'/api/v1/auth/sessions',
			registered.body.data.tokens.accessToken,
		);
		expect(sessions.response.status).toBe(200);
		const [session] = sessions.body.data.sessions;
		expect(session.deviceName).toBe('D'.repeat(120));
		expect(session.clientId).toBe('C'.repeat(160));
		expect(session.userAgent).toBe('U'.repeat(512));
	});

	it('rejects local feed URLs when private hosts are not allowed', async () => {
		const feedService = new FeedService({} as never, {} as never, {} as never, {
			maxContentLength: 1024 * 1024,
			allowPrivateHosts: false,
		});

		await expect(feedService.normalizeFeedUrl('http://127.0.0.1/feed.xml')).rejects.toMatchObject({
			code: 'BAD_REQUEST',
			message: 'Feed URL must not target a local or private network host',
		});
	});

	it('covers category and feed CRUD plus ownership boundaries', async () => {
		const user1 = await registerUser('owner@example.com');
		const user2 = await registerUser('other@example.com');
		const token1 = user1.body.data.tokens.accessToken;
		const token2 = user2.body.data.tokens.accessToken;
		const feedServer = await startFeedServer(`<?xml version="1.0" encoding="UTF-8"?>
		<rss version="2.0">
			<channel>
				<title>Example Feed</title>
				<link>https://example.com</link>
				<description>Example feed description</description>
				<item>
					<title>Example item</title>
					<link>https://example.com/item</link>
					<guid>example-item</guid>
					<description><![CDATA[<p>Example item body</p>]]></description>
				</item>
			</channel>
		</rss>`);

		try {
			const parentCategory = await authedRequest('/api/v1/categories', token1, {
				method: 'POST',
				body: JSON.stringify({ name: 'Tech' }),
			});
			expect(parentCategory.response.status).toBe(201);

			const childCategory = await authedRequest('/api/v1/categories', token1, {
				method: 'POST',
				body: JSON.stringify({ name: 'Bun', parentCategoryId: parentCategory.body.data.id }),
			});
			expect(childCategory.response.status).toBe(201);
			expect(childCategory.body.data.parentCategoryId).toBe(parentCategory.body.data.id);

			const grandchildCategory = await authedRequest('/api/v1/categories', token1, {
				method: 'POST',
				body: JSON.stringify({ name: 'Runtime', parentCategoryId: childCategory.body.data.id }),
			});
			expect(grandchildCategory.response.status).toBe(201);

			const cycleUpdate = await authedRequest(
				`/api/v1/categories/${parentCategory.body.data.id}`,
				token1,
				{
					method: 'PATCH',
					body: JSON.stringify({ parentCategoryId: grandchildCategory.body.data.id }),
				},
			);
			expect(cycleUpdate.response.status).toBe(400);
			expect(cycleUpdate.body.error.message).toContain('descendants');

			const parentDeleteWithChild = await authedRequest(
				`/api/v1/categories/${parentCategory.body.data.id}`,
				token1,
				{ method: 'DELETE' },
			);
			expect(parentDeleteWithChild.response.status).toBe(400);
			expect(parentDeleteWithChild.body.error.message).toContain('subcategories');

			const leafDelete = await authedRequest(
				`/api/v1/categories/${grandchildCategory.body.data.id}`,
				token1,
				{ method: 'DELETE' },
			);
			expect(leafDelete.response.status).toBe(200);

			const createFeed = await authedRequest('/api/v1/feeds', token1, {
				method: 'POST',
				body: JSON.stringify({
					categoryId: childCategory.body.data.id,
					feedUrl: feedServer.url,
				}),
			});
			expect(createFeed.response.status).toBe(201);
			expect(createFeed.body.data.title).toBe('Example Feed');
			expect(createFeed.body.data.unreadCount).toBe(0);

			const parentScopedFeeds = await authedRequest(
				`/api/v1/feeds?categoryId=${parentCategory.body.data.id}`,
				token1,
			);
			expect(parentScopedFeeds.response.status).toBe(200);
			expect(parentScopedFeeds.body.data.map((feed: { id: string }) => feed.id)).toContain(
				createFeed.body.data.id,
			);

			const categoryTree = await authedRequest('/api/v1/categories', token1);
			expect(categoryTree.body.data.categories[0]).toMatchObject({
				id: parentCategory.body.data.id,
				feedCount: 1,
				children: [
					expect.objectContaining({
						id: childCategory.body.data.id,
						feedCount: 1,
					}),
				],
			});

			const duplicateFeed = await authedRequest('/api/v1/feeds', token1, {
				method: 'POST',
				body: JSON.stringify({
					categoryId: childCategory.body.data.id,
					feedUrl: feedServer.url,
				}),
			});
			expect(duplicateFeed.response.status).toBe(409);

			const replacementUrl = `${feedServer.url}?source=updated`;
			const updatedFeed = await authedRequest(`/api/v1/feeds/${createFeed.body.data.id}`, token1, {
				method: 'PATCH',
				body: JSON.stringify({ feedUrl: replacementUrl }),
			});
			expect(updatedFeed.response.status).toBe(200);
			expect(updatedFeed.body.data.feedUrl).toBe(replacementUrl);
			expect(updatedFeed.body.data.syncStatus).toBe('idle');
			expect(updatedFeed.body.data.unreadCount).toBe(0);

			const crossUserFeed = await authedRequest('/api/v1/feeds', token2, {
				method: 'POST',
				body: JSON.stringify({
					categoryId: childCategory.body.data.id,
					feedUrl: 'https://example.com/other.xml',
					title: 'Cross User Feed',
				}),
			});
			expect(crossUserFeed.response.status).toBe(404);

			const unauthorizedUpdate = await authedRequest(
				`/api/v1/categories/${childCategory.body.data.id}`,
				token2,
				{
					method: 'PATCH',
					body: JSON.stringify({ name: 'Nope' }),
				},
			);
			expect(unauthorizedUpdate.response.status).toBe(404);

			const unauthorizedDelete = await authedRequest(
				`/api/v1/feeds/${createFeed.body.data.id}`,
				token2,
				{
					method: 'DELETE',
				},
			);
			expect(unauthorizedDelete.response.status).toBe(404);
		} finally {
			await feedServer.stop();
		}
	});

	it('covers OPML import success, duplicate skipping, and invalid files', async () => {
		const registered = await registerUser('importer@example.com');
		const token = registered.body.data.tokens.accessToken;
		const firstFeedServer = await startFeedServer(`<?xml version="1.0" encoding="UTF-8"?>
		<rss version="2.0"><channel><title>Imported Alpha</title><link>https://example.com/a</link><description>Alpha</description><item><title>Alpha</title><link>https://example.com/a1</link><guid>a1</guid><description><![CDATA[<p>Alpha story</p>]]></description></item></channel></rss>`);
		const secondFeedServer = await startFeedServer(`<?xml version="1.0" encoding="UTF-8"?>
		<rss version="2.0"><channel><title>Imported Beta</title><link>https://example.com/b</link><description>Beta</description><item><title>Beta</title><link>https://example.com/b1</link><guid>b1</guid><description><![CDATA[<p>Beta story</p>]]></description></item></channel></rss>`);

		try {
			const opml = `<?xml version="1.0" encoding="UTF-8"?>
			<opml version="2.0">
				<body>
					<outline text="Engineering">
						<outline text="Frontend">
							<outline text="Imported Alpha" xmlUrl="${firstFeedServer.url}" />
							<outline text="Imported Beta" xmlUrl="${secondFeedServer.url}" />
							<outline text="Imported Alpha Duplicate" xmlUrl="${firstFeedServer.url}" />
						</outline>
					</outline>
				</body>
			</opml>`;

			const formData = new FormData();
			formData.set('file', new File([opml], 'feeds.opml', { type: 'text/xml' }));

			const imported = await authedFormRequest('/api/v1/feeds/import/opml', token, formData);
			expect(imported.response.status).toBe(201);
			expect(imported.body.data.createdCategories).toBe(2);
			expect(imported.body.data.createdFeeds).toBe(2);
			expect(imported.body.data.skippedDuplicates).toBe(1);

			const categories = await authedRequest('/api/v1/categories', token);
			const categoryNames = categories.body.data.categories.flatMap(function collect(category: {
				name: string;
				children?: unknown[];
			}): string[] {
				return [
					category.name,
					...(category.children ?? []).flatMap((child) =>
						collect(child as { name: string; children?: unknown[] }),
					),
				];
			});
			expect(categoryNames).toEqual(expect.arrayContaining(['Engineering', 'Frontend']));

			const feeds = await authedRequest('/api/v1/feeds', token);
			expect(feeds.body.data.map((feed: { title: string }) => feed.title)).toEqual(
				expect.arrayContaining(['Imported Alpha', 'Imported Beta']),
			);

			const badFormData = new FormData();
			badFormData.set('file', new File(['not xml'], 'broken.opml', { type: 'text/xml' }));
			const invalidImport = await authedFormRequest(
				'/api/v1/feeds/import/opml',
				token,
				badFormData,
			);
			expect(invalidImport.response.status).toBe(400);
			expect(invalidImport.body.error.message).toContain('Invalid OPML file');

			const oversizedFormData = new FormData();
			oversizedFormData.set(
				'file',
				new File(['a'.repeat(5_242_881)], 'huge.opml', { type: 'text/xml' }),
			);
			const oversizedImport = await authedFormRequest(
				'/api/v1/feeds/import/opml',
				token,
				oversizedFormData,
			);
			expect(oversizedImport.response.status).toBe(413);
			expect(oversizedImport.body.error.message).toContain('exceeds maximum size');
		} finally {
			await firstFeedServer.stop();
			await secondFeedServer.stop();
		}
	});

	it('isolates positions and only marks old unread articles after an enabled, scoped review', async () => {
		const owner = await registerUser('reader-settings@example.com');
		const token = owner.body.data.tokens.accessToken;
		const other = (await registerUser('reader-other@example.com')).body.data.tokens.accessToken;
		const category = await authedRequest('/api/v1/categories', token, {
			method: 'POST',
			body: JSON.stringify({ name: 'Inbox' }),
		});
		const feedId = crypto.randomUUID(),
			second = crypto.randomUUID(),
			fresh = crypto.randomUUID(),
			id = crypto.randomUUID();
		for (const feed of [feedId, second])
			await db.insert(feeds).values({
				id: feed,
				userId: owner.body.data.user.id,
				categoryId: category.body.data.id,
				title: 'Feed',
				feedUrl: `https://example.org/${feed}`,
			});
		const old = new Date(Date.now() - 10 * 86400000);
		for (const [articleId, feed, date] of [
			[id, feedId, old],
			[fresh, feedId, new Date()],
			[crypto.randomUUID(), second, old],
		] as const) {
			await db.insert(articles).values({
				id: articleId,
				feedId: feed,
				title: 'News',
				guid: articleId,
				hash: articleId,
				publishedAt: date,
			});
		}
		const patch = (path: string, body: unknown, access = token) =>
			authedRequest(`/api/v1/${path}`, access, { method: 'PATCH', body: JSON.stringify(body) });
		const path = `articles/${id}/position`;
		const position = { fraction: 0.42, paragraph: 4, device: 'web', recordedAt: Date.now() - 1000 };
		expect((await patch(path, position)).body.data.position).toEqual(position);
		expect((await patch(path, position, other)).response.status).toBe(404);
		const offline = {
			...position,
			device: 'android',
			fraction: 0.22,
			recordedAt: position.recordedAt - 10000,
		};
		expect((await patch(path, offline)).body.data.position).toEqual(position);
		const openArticle = (access: string) =>
			authedRequest('/api/v1/articles/open', access, {
				method: 'POST',
				body: JSON.stringify({ articleId: id, openedAt: Date.now() }),
			});
		expect((await openArticle(other)).response.status).toBe(404);
		expect((await openArticle(token)).body.data.position).toEqual(position);
		expect((await authedRequest('/api/v1/articles/history', token)).body.data).toMatchObject([
			{ id, title: 'News', position },
		]);
		expect((await authedRequest('/api/v1/articles/history', other)).body.data).toEqual([]);
		expect((await patch(path, { ...position, fraction: 2 })).response.status).toBe(400);
		const action = 'articles/read-older',
			preview = { feedId, days: 7, preview: true };
		expect((await patch(action, preview)).response.status).toBe(409);
		const reading = {
			olderDays: 7,
			savedSearches: ['Rail'],
			feedModes: { [feedId]: 'excerpt' },
			mutedAuthors: ['Ada'],
		};
		expect((await patch('preferences', { reading })).body.data.reading).toMatchObject(reading);
		expect((await authedRequest('/api/v1/preferences', token)).body.data.reading).toMatchObject(
			reading,
		);
		const editReading = (next: object) =>
			patch('preferences', { readingBase: reading, reading: { ...reading, ...next } });
		await editReading({
			savedSearches: ['Rail', 'Books'],
			mutedAuthors: [],
			feedModes: { [second]: 'original' },
		});
		const merged = (
			await editReading({ savedSearches: ['Rail', 'Trains'], groupDuplicates: false })
		).body.data.reading;
		expect(merged).toMatchObject({
			olderDays: 7,
			savedSearches: ['Rail', 'Books', 'Trains'],
			mutedAuthors: [],
			groupDuplicates: false,
			feedModes: { [second]: 'original' },
		});
		expect(merged.feedModes[feedId]).toBeUndefined();
		const review = (await patch(action, preview)).body.data;
		expect(review.count).toBe(1);
		const confirm = {
			...preview,
			preview: false,
			before: review.before,
			reviewId: review.reviewId,
		};
		expect((await patch(action, { ...confirm, reviewId: undefined })).response.status).toBe(400);
		const later = crypto.randomUUID();
		await db.insert(articles).values({
			id: later,
			feedId,
			title: 'Late arrival',
			guid: later,
			hash: later,
			publishedAt: old,
		});
		expect((await patch(action, confirm)).response.status).toBe(409);
		expect((await patch(action, preview)).body.data.count).toBe(2);
		await patch(`articles/${id}/read`, { read: true });
		expect((await patch(action, confirm)).response.status).toBe(409);
		const revised = (await patch(action, preview)).body.data;
		expect(revised.count).toBe(1);
		confirm.before = revised.before;
		confirm.reviewId = revised.reviewId;
		expect(
			(await patch(action, { ...confirm, before: Math.ceil(Date.now() / 1000) })).response.status,
		).toBe(400);
		const receipt = (await patch(action, confirm)).body.data;
		expect(receipt.count).toBe(1);
		expect(receipt.undoId).toBeTruthy();
		expect((await patch(action, preview)).body.data.count).toBe(0);
		expect((await patch(action, { days: 7, preview: true })).body.data.count).toBe(1);
		const undo = 'articles/undo-read';
		const claim = { undoId: receipt.undoId };
		expect((await patch(undo, claim, other)).body.data.count).toBe(0);
		expect((await patch(undo, claim)).body.data.count).toBe(1);
		expect((await patch(undo, claim)).body.data.count).toBe(0);
		expect((await patch(action, preview)).body.data.count).toBe(1);
		const all = (await patch('articles/mark-all-read', { feedId })).body.data;
		expect(all.markedCount).toBe(2);
		await patch(`articles/${later}/read`, { read: false });
		await patch(`articles/${later}/read`, { read: true });
		expect((await patch(undo, { undoId: all.undoId })).body.data.count).toBe(1);
		expect((await patch(action, preview)).body.data.count).toBe(0);
		expect((await authedRequest(`/api/v1/${path}`, token)).body.data.position).toEqual(position);
		const stamped = (await patch(path, { device: 'web', fraction: 0.75 })).body.data.position;
		expect(stamped.recordedAt).toBeGreaterThan(offline.recordedAt);
		expect((await patch(path, offline)).body.data.position).toEqual(stamped);
		const sentAt = Date.now() - 86400000;
		const corrected = await authedRequest(`/api/v1/${path}`, token, {
			method: 'PATCH',
			headers: { 'X-Self-Feed-Client-Time': String(sentAt) },
			body: JSON.stringify({ device: 'android', fraction: 0.9, recordedAt: sentAt }),
		});
		expect(corrected.body.data.position.fraction).toBe(0.9);
		const again = (await patch('articles/mark-all-read', { feedId })).body.data;
		expect(again.markedCount).toBe(1);
		await patch(`articles/${fresh}/read`, { read: true, source: 'manual' });
		expect((await patch(undo, { undoId: again.undoId })).body.data.count).toBe(0);
		await patch('preferences', { reading: { olderDays: 0 } });
		expect((await patch(action, confirm)).response.status).toBe(409);
	});

	it('acknowledges mixed offline changes in order and charges each item on replay', async () => {
		const registered = await registerUser('batch-mutations@example.com');
		const token = registered.body.data.tokens.accessToken;
		const userId = registered.body.data.user.id;
		const category = await authedRequest('/api/v1/categories', token, {
			method: 'POST',
			body: JSON.stringify({ name: 'Offline' }),
		});
		const feedId = crypto.randomUUID();
		const articleId = crypto.randomUUID();
		await db.insert(feeds).values({
			id: feedId,
			userId,
			categoryId: category.body.data.id,
			title: 'Offline',
			feedUrl: 'https://example.com/offline.xml',
		});
		await db
			.insert(articles)
			.values({ id: articleId, feedId, guid: articleId, title: 'Offline', hash: 'offline' });
		const read = {
			articleId,
			mutationId: crypto.randomUUID(),
			kind: 'read',
			desiredState: true,
			baseRevision: 0,
		};
		const missing = { ...read, mutationId: crypto.randomUUID(), articleId: crypto.randomUUID() };
		const save = { ...read, mutationId: crypto.randomUUID(), kind: 'saved' };
		const conflict = { ...read, mutationId: crypto.randomUUID(), desiredState: false };
		const send = (mutations: unknown[]) =>
			authedRequest('/api/v1/articles/states', token, {
				method: 'PATCH',
				body: JSON.stringify({ mutations }),
			});
		expect((await send([read, read])).response.status).toBe(400);
		const first = await send([read, missing, save, conflict]);
		expect(first.response.status).toBe(200);
		expect(first.response.headers.get('X-RateLimit-Remaining')).toBe(
			String(RATE_LIMITS.articlesMutate.maxRequests - 4),
		);
		expect(first.body.data).toMatchObject([
			{ mutationId: read.mutationId, result: { read: true, revision: 1 } },
			{ mutationId: missing.mutationId, result: null },
			{ mutationId: save.mutationId, result: { saved: true, revision: 1 } },
			{ mutationId: conflict.mutationId, result: { read: true, conflict: true, revision: 1 } },
		]);
		const replay = await send([read, save]);
		expect(replay.body.data).toMatchObject([
			{ result: { duplicate: true, read: true, revision: 1 } },
			{ result: { duplicate: true, saved: true, revision: 1 } },
		]);
		expect(replay.response.headers.get('X-RateLimit-Remaining')).toBe(
			String(RATE_LIMITS.articlesMutate.maxRequests - 6),
		);
	});

	it('article state lookup returns paired current revisions after bulk changes without cached bodies', async () => {
		const registered = await registerUser('state-lookup@example.com');
		const token = registered.body.data.tokens.accessToken;
		const userId = registered.body.data.user.id;
		const category = await authedRequest('/api/v1/categories', token, {
			method: 'POST',
			body: JSON.stringify({ name: 'State lookup' }),
		});
		const feedId = crypto.randomUUID();
		const articleId = crypto.randomUUID();
		await db.insert(feeds).values({
			id: feedId,
			userId,
			categoryId: category.body.data.id,
			title: 'State lookup',
			feedUrl: 'https://example.com/state-lookup.xml',
		});
		await db.insert(articles).values({
			id: articleId,
			feedId,
			guid: articleId,
			title: 'State lookup',
			hash: 'state-lookup',
			contentHtml: '<p>Large cached body</p>',
		});
		await deps.services.article.getArticle(userId, articleId);
		await deps.services.article.markAllRead(userId, { feedId });
		deps.repos.article.setReadState(userId, articleId, false, 'manual');
		deps.repos.article.setSavedState(userId, articleId, true);
		const lookup = await authedRequest('/api/v1/articles/states', token, {
			method: 'POST',
			body: JSON.stringify({ articleIds: [articleId, articleId] }),
		});
		expect(lookup.response.status).toBe(200);
		expect(lookup.response.headers.get('Cache-Control')).toBe('no-store');
		expect(lookup.body).toEqual({
			data: {
				states: [
					{ id: articleId, isRead: false, isSaved: true, readRevision: 2, savedRevision: 1 },
				],
				missingIds: [],
			},
		});
	});

	it('article state lookup treats missing and unowned articles alike without changing stored data', async () => {
		const owner = await registerUser('state-owner@example.com');
		const stranger = await registerUser('state-stranger@example.com');
		const token = owner.body.data.tokens.accessToken;
		const category = await authedRequest('/api/v1/categories', token, {
			method: 'POST',
			body: JSON.stringify({ name: 'Owned state' }),
		});
		const feedId = crypto.randomUUID();
		const articleId = crypto.randomUUID();
		const missingId = crypto.randomUUID();
		await db.insert(feeds).values({
			id: feedId,
			userId: owner.body.data.user.id,
			categoryId: category.body.data.id,
			title: 'Owned state',
			feedUrl: 'https://example.com/owned-state.xml',
		});
		await db.insert(articles).values({
			id: articleId,
			feedId,
			guid: articleId,
			title: 'Owned state',
			hash: 'owned-state',
			contentHtml: '<p>Preserved</p>',
		});
		deps.repos.article.setSavedState(owner.body.data.user.id, articleId, true);
		const lookup = await authedRequest(
			'/api/v1/articles/states',
			stranger.body.data.tokens.accessToken,
			{ method: 'POST', body: JSON.stringify({ articleIds: [articleId, missingId, missingId] }) },
		);
		expect(lookup.response.status).toBe(200);
		expect(lookup.body).toEqual({ data: { states: [], missingIds: [articleId, missingId] } });
		const stored = await deps.repos.article.findDetailForUser(owner.body.data.user.id, articleId);
		expect(stored).toMatchObject({ contentHtml: '<p>Preserved</p>', savedRevision: 1 });
		expect(Boolean(stored?.isSaved)).toBe(true);
		await db.delete(articles).where(eq(articles.id, articleId));
		const deleted = await authedRequest('/api/v1/articles/states', token, {
			method: 'POST',
			body: JSON.stringify({ articleIds: [articleId] }),
		});
		expect(deleted.body).toEqual({ data: { states: [], missingIds: [articleId] } });
	});

	it('article state lookup validates the submitted batch before deduplicating and accepts 100 IDs', async () => {
		const registered = await registerUser('state-validation@example.com');
		const token = registered.body.data.tokens.accessToken;
		for (const body of [
			{},
			{ articleIds: [] },
			{ articleIds: ['bad-id'] },
			{ articleIds: crypto.randomUUID() },
			{ articleIds: Array(101).fill(crypto.randomUUID()) },
		]) {
			const result = await authedRequest('/api/v1/articles/states', token, {
				method: 'POST',
				body: JSON.stringify(body),
			});
			expect(result.response.status).toBe(400);
		}
		const articleIds = Array.from({ length: 100 }, () => crypto.randomUUID());
		const result = await authedRequest('/api/v1/articles/states', token, {
			method: 'POST',
			body: JSON.stringify({ articleIds }),
		});
		expect(result.response.status).toBe(200);
		expect(result.body).toEqual({ data: { states: [], missingIds: articleIds } });
	});

	it('article state lookup requires authentication', async () => {
		const result = await jsonRequest('/api/v1/articles/states', {
			method: 'POST',
			headers: JSON_HEADERS,
			body: JSON.stringify({ articleIds: [crypto.randomUUID()] }),
		});
		expect(result.response.status).toBe(401);
	});

	it('article state lookup shares the article read rate limit', async () => {
		const registered = await registerUser('state-rate-limit@example.com');
		await redis.set(
			CacheKeys.rateLimit(`articles-read:${registered.body.data.user.id}`),
			RATE_LIMITS.articlesRead.maxRequests,
			'PX',
			60_000,
		);
		const result = await authedRequest(
			'/api/v1/articles/states',
			registered.body.data.tokens.accessToken,
			{ method: 'POST', body: JSON.stringify({ articleIds: [crypto.randomUUID()] }) },
		);
		expect(result.response.status).toBe(429);
		expect(result.response.headers.get('X-RateLimit-Remaining')).toBe('0');
	});

	it('returns 400 for malformed UUID route params', async () => {
		const registered = await registerUser('bad-ids@example.com');
		const token = registered.body.data.tokens.accessToken;

		const badArticle = await authedRequest('/api/v1/articles/not-a-uuid', token);
		expect(badArticle.response.status).toBe(400);

		const badFeed = await authedRequest('/api/v1/feeds/not-a-uuid', token, {
			method: 'DELETE',
		});
		expect(badFeed.response.status).toBe(400);

		const badCategory = await authedRequest('/api/v1/categories/not-a-uuid', token, {
			method: 'DELETE',
		});
		expect(badCategory.response.status).toBe(400);
	});

	it('normalizes RSS 1.0 dc dates when ingesting articles', async () => {
		const registered = await registerUser('rdf-reader@example.com');
		const token = registered.body.data.tokens.accessToken;
		const category = await authedRequest('/api/v1/categories', token, {
			method: 'POST',
			body: JSON.stringify({ name: 'RDF feeds' }),
		});
		const feedServer = await startFeedServer(`<?xml version="1.0" encoding="UTF-8"?>
		<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
			xmlns="http://purl.org/rss/1.0/"
			xmlns:dc="http://purl.org/dc/elements/1.1/">
			<channel rdf:about="https://example.com/rdf.xml">
				<title>RDF Integration Feed</title>
				<link>https://example.com/</link>
				<description>RSS 1.0 fixture</description>
			</channel>
			<item rdf:about="https://example.com/rdf-story">
				<title>RDF dated story</title>
				<link>https://example.com/rdf-story</link>
				<description>RDF content</description>
				<dc:date>2025-03-04T05:06:07.000Z</dc:date>
			</item>
		</rdf:RDF>`);

		try {
			const feed = await authedRequest('/api/v1/feeds', token, {
				method: 'POST',
				body: JSON.stringify({
					categoryId: category.body.data.id,
					feedUrl: feedServer.url,
				}),
			});
			expect(feed.response.status).toBe(201);

			const sync = await authedRequest(`/api/v1/feeds/${feed.body.data.id}/sync`, token, {
				method: 'POST',
			});
			expect(sync.response.status).toBe(200);
			expect(sync.body.data.newArticles).toBe(1);

			const articles = await authedRequest(
				`/api/v1/articles?feedId=${feed.body.data.id}&sort=latest&limit=10`,
				token,
			);
			expect(articles.body.data[0]).toMatchObject({
				title: 'RDF dated story',
				publishedAt: '2025-03-04T05:06:07.000Z',
			});
		} finally {
			await feedServer.stop();
		}
	});

	it('reuses prefetched content and suppresses repeated manual refresh publisher requests', async () => {
		const registered = await registerUser('manual-cooldown@example.com');
		const userId = registered.body.data.user.id;
		const token = registered.body.data.tokens.accessToken;
		const category = await authedRequest('/api/v1/categories', token, {
			method: 'POST',
			body: JSON.stringify({ name: 'Manual cooldown' }),
		});
		const feedServer = await startFeedServer(`<?xml version="1.0" encoding="UTF-8"?>
		<rss version="2.0"><channel>
			<title>Manual cooldown feed</title>
			<link>https://example.com/</link>
			<description>Cooldown fixture</description>
			<item><title>One story</title><link>https://example.com/one</link><guid>one</guid></item>
		</channel></rss>`);

		try {
			const feed = await authedRequest('/api/v1/feeds', token, {
				method: 'POST',
				body: JSON.stringify({
					categoryId: category.body.data.id,
					feedUrl: feedServer.url,
				}),
			});
			expect(feed.response.status).toBe(201);
			expect(feedServer.requestCount).toBe(1);

			const firstRefresh = await deps.services.feedSync.syncAllFeeds(userId);
			expect(firstRefresh).toMatchObject({ syncedFeeds: 1, skippedFeeds: 0 });
			expect(feedServer.requestCount).toBe(1);

			const repeatedRefresh = await deps.services.feedSync.syncAllFeeds(userId);
			expect(repeatedRefresh).toMatchObject({ syncedFeeds: 0, skippedFeeds: 1 });
			expect(feedServer.requestCount).toBe(1);
		} finally {
			await feedServer.stop();
		}
	});

	it('covers feed sync, articles, search, mark read, mark all read, preferences, and stats', async () => {
		const registered = await registerUser('reader@example.com');
		const token = registered.body.data.tokens.accessToken;

		const category = await authedRequest('/api/v1/categories', token, {
			method: 'POST',
			body: JSON.stringify({ name: 'Testing' }),
		});

		const feedXml = `<?xml version="1.0" encoding="UTF-8"?>
		<rss version="2.0">
			<channel>
				<title>Integration Feed</title>
				<link>https://example.com</link>
				<description>Integration feed description</description>
				<item>
					<title>Alpha Integration Story</title>
					<link>https://example.com/alpha</link>
					<guid>alpha-integration</guid>
					<description><![CDATA[<p>Alpha integration content body.</p>]]></description>
					<pubDate>Wed, 08 Jan 2025 10:00:00 GMT</pubDate>
				</item>
				<item>
					<title>Beta Integration Story</title>
					<link>https://example.com/beta</link>
					<guid>beta-integration</guid>
					<description><![CDATA[<p>Beta integration content body.</p>]]></description>
					<pubDate>Thu, 09 Jan 2025 10:00:00 GMT</pubDate>
				</item>
			</channel>
		</rss>`;

		const feedServer = await startFeedServer(feedXml);
		let events: ReturnType<typeof createSseReader> | null = null;
		try {
			const feed = await authedRequest('/api/v1/feeds', token, {
				method: 'POST',
				body: JSON.stringify({
					categoryId: category.body.data.id,
					feedUrl: feedServer.url,
					title: 'Integration Feed',
				}),
			});
			expect(feed.response.status).toBe(201);

			const sync = await authedRequest(`/api/v1/feeds/${feed.body.data.id}/sync`, token, {
				method: 'POST',
			});
			expect(sync.response.status).toBe(200);
			expect(sync.body.data.newArticles).toBe(2);

			const feedListAfterSync = await authedRequest('/api/v1/feeds', token);
			expect(feedListAfterSync.response.status).toBe(200);
			expect(feedListAfterSync.body.data[0].unreadCount).toBe(2);

			const articles = await authedRequest(
				`/api/v1/articles?feedId=${feed.body.data.id}&sort=latest&limit=10`,
				token,
			);
			expect(articles.response.status).toBe(200);
			expect(articles.body.data).toHaveLength(2);
			expect(articles.body.data[0].title).toBe('Beta Integration Story');
			expect(articles.body.data[0]).toMatchObject({
				contentStatus: 'enrichment_pending',
				contentVersion: 1,
				isSaved: false,
			});

			const articleId = articles.body.data[0].id;
			const detail = await authedRequest(`/api/v1/articles/${articleId}`, token);
			expect(detail.response.status).toBe(200);
			expect(detail.body.data.contentHtml).toContain('Beta integration content body');
			expect(detail.body.data.canonicalUrl).toBe('https://example.com/beta');
			expect(detail.body.data).toMatchObject({
				contentStatus: 'enrichment_pending',
				contentVersion: 1,
				isSaved: false,
				isEnriched: false,
			});

			const saved = await authedRequest(`/api/v1/articles/${articleId}/saved`, token, {
				method: 'PATCH',
				body: JSON.stringify({ saved: true }),
			});
			expect(saved.response.status).toBe(200);
			const savedOnly = await authedRequest('/api/v1/articles?savedOnly=true&limit=10', token);
			expect(savedOnly.body.data).toHaveLength(1);
			expect(savedOnly.body.data[0]).toMatchObject({ id: articleId, isSaved: true });
			const savedTag = savedOnly.response.headers.get('etag');
			expect(savedTag).toBeTruthy();
			const conditional = { headers: { 'If-None-Match': savedTag ?? '' } };
			const unchangedSaved = await authedRequest(
				'/api/v1/articles?savedOnly=true&limit=10',
				token,
				conditional,
			);
			expect(unchangedSaved.response.status).toBe(304);
			expect(unchangedSaved.body).toBeNull();
			const savedDetail = await authedRequest(`/api/v1/articles/${articleId}`, token);
			expect(savedDetail.body.data.isSaved).toBe(true);

			const queuedEnrichment = await authedRequest(`/api/v1/articles/${articleId}/enrich`, token, {
				method: 'POST',
			});
			expect(queuedEnrichment.response.status).toBe(200);
			expect(queuedEnrichment.body.data).toEqual({ success: true, queued: true });

			const search = await authedRequest('/api/v1/search?q=Alpha', token);
			expect(search.response.status).toBe(200);
			expect(search.body.data[0].title).toBe('Alpha Integration Story');
			expect(search.body.data[0].isSaved).toBe(false);

			const eventResponse = await app.request('/api/v1/events/read-state', {
				headers: {
					Authorization: `Bearer ${token}`,
					'X-Self-Feed-Client-Id': 'listener-client',
				},
			});
			expect(eventResponse.status).toBe(200);
			expect(eventResponse.headers.get('Content-Type')).toContain('text/event-stream');
			events = createSseReader(eventResponse);
			const connectedEvent = await events.next();
			expect(connectedEvent.event).toBe('read-state.connected');

			const markRead = await authedRequest(`/api/v1/articles/${articleId}/read`, token, {
				method: 'PATCH',
				headers: {
					'X-Self-Feed-Client-Id': 'writer-client',
				},
				body: JSON.stringify({ read: true }),
			});
			expect(markRead.response.status).toBe(200);
			const markReadEvent = await events.next();
			expect(markReadEvent.event).toBe('read-state');
			expect(markReadEvent.data).toMatchObject({
				type: 'article.read_state_changed',
				articleId,
				feedId: feed.body.data.id,
				isRead: true,
				source: 'manual',
				clientId: 'writer-client',
			});

			const feedListAfterMarkRead = await authedRequest('/api/v1/feeds', token);
			expect(feedListAfterMarkRead.response.status).toBe(200);
			expect(feedListAfterMarkRead.body.data[0].unreadCount).toBe(1);

			const unreadOnly = await authedRequest(
				`/api/v1/articles?feedId=${feed.body.data.id}&unreadOnly=true&limit=10`,
				token,
			);
			expect(unreadOnly.body.data).toHaveLength(1);

			const markAll = await authedRequest('/api/v1/articles/mark-all-read', token, {
				method: 'PATCH',
				headers: {
					'X-Self-Feed-Client-Id': 'writer-client',
				},
				body: JSON.stringify({ categoryId: category.body.data.id }),
			});
			expect(markAll.response.status).toBe(200);
			expect(markAll.body.data.markedCount).toBe(1);
			const markAllEvent = await events.next();
			expect(markAllEvent.event).toBe('read-state');
			expect(markAllEvent.data).toMatchObject({
				type: 'articles.marked_read',
				feedIds: [feed.body.data.id],
				scope: { categoryId: category.body.data.id },
				markedCount: 1,
				clientId: 'writer-client',
			});
			await events.cancel();
			events = null;

			const feedListAfterMarkAll = await authedRequest('/api/v1/feeds', token);
			expect(feedListAfterMarkAll.response.status).toBe(200);
			expect(feedListAfterMarkAll.body.data[0].unreadCount).toBe(0);

			const unsaved = await authedRequest(`/api/v1/articles/${articleId}/saved`, token, {
				method: 'PATCH',
				body: JSON.stringify({ saved: false }),
			});
			expect(unsaved.response.status).toBe(200);
			const emptySaved = await authedRequest(
				'/api/v1/articles?savedOnly=true&limit=10',
				token,
				conditional,
			);
			expect(emptySaved.response.status).toBe(200);
			expect(emptySaved.response.headers.get('etag')).not.toBe(savedTag);
			expect(emptySaved.body.data).toHaveLength(0);

			const updatedPreferences = await authedRequest('/api/v1/preferences', token, {
				method: 'PATCH',
				body: JSON.stringify({ theme: 'dark', fontFamily: 'Georgia', hideRead: true }),
			});
			expect(updatedPreferences.response.status).toBe(200);
			expect(updatedPreferences.body.data.theme).toBe('dark');
			expect(updatedPreferences.body.data.fontFamily).toBe('Georgia');
			expect(updatedPreferences.body.data.autoMarkReadMode).toBe('on_navigate');

			const preferences = await authedRequest('/api/v1/preferences', token);
			expect(preferences.body.data.hideRead).toBe(true);

			const stats = await authedRequest('/api/v1/stats', token);
			expect(stats.response.status).toBe(200);
			expect(stats.body.data.totalFeeds).toBe(1);
			expect(stats.body.data.totalCategories).toBe(1);
			expect(stats.body.data.totalRead).toBe(2);
			expect(stats.body.data.dailyMetrics[0].searchCount).toBeGreaterThanOrEqual(1);
		} finally {
			await events?.cancel().catch(() => undefined);
			await feedServer.stop();
		}
	});

	it('deduplicates client analytics and limits the product report to admins', async () => {
		const admin = await registerUser('analytics-admin@example.com');
		const adminToken = admin.body.data.tokens.accessToken as string;
		const occurredOn = new Date().toISOString().slice(0, 10);
		const events = [
			{ id: 'eb7ca44b-9d55-4165-93c2-f2477d9d7d37', type: 'app_opened', occurredOn },
			{ id: '27e218a0-4943-4c84-870e-b179e67c2eaf', type: 'offline_restore', occurredOn },
			{ id: '1ff02c6d-a84c-4221-85a2-5ccfebc21e00', type: 'article_completed', occurredOn },
		];

		const recorded = await authedRequest('/api/v1/analytics/events', adminToken, {
			method: 'POST',
			body: JSON.stringify({ events }),
		});
		expect(recorded.response.status).toBe(200);
		expect(recorded.body.data.accepted).toBe(3);

		const retried = await authedRequest('/api/v1/analytics/events', adminToken, {
			method: 'POST',
			body: JSON.stringify({ events }),
		});
		expect(retried.response.status).toBe(200);
		expect(retried.body.data.accepted).toBe(0);

		const report = await authedRequest('/api/v1/admin/product-analytics', adminToken);
		expect(report.response.status).toBe(200);
		expect(report.body.data).toMatchObject({
			periodDays: 30,
			throughDate: new Date(Date.now() - 24 * 60 * 60 * 1_000).toISOString().slice(0, 10),
			totals: {
				activeUsers: expect.any(Number),
				offlineRestores: 0,
				articlesCompleted: 0,
			},
		});
		expect(report.body.data.daily).toHaveLength(30);

		const reader = await registerUser('analytics-reader@example.com');
		const forbidden = await authedRequest(
			'/api/v1/admin/product-analytics',
			reader.body.data.tokens.accessToken,
		);
		expect(forbidden.response.status).toBe(403);
	});

	it('protects saved articles from retention cleanup', async () => {
		const registered = await registerUser('saved-retention@example.com');
		const userId = registered.body.data.user.id as string;
		const token = registered.body.data.tokens.accessToken as string;
		const category = await authedRequest('/api/v1/categories', token, {
			method: 'POST',
			body: JSON.stringify({ name: 'Saved retention' }),
		});
		const [feed] = await db
			.insert(feeds)
			.values({
				userId,
				categoryId: category.body.data.id,
				feedUrl: 'https://example.com/saved-retention.xml',
				title: 'Saved retention feed',
			})
			.returning();
		const [article] = await db
			.insert(articles)
			.values({
				feedId: feed!.id,
				guid: 'saved-retention-article',
				title: 'Keep this article',
				hash: 'saved-retention-hash',
				fetchedAt: new Date('2020-01-01T00:00:00.000Z'),
			})
			.returning();

		const saved = await authedRequest(`/api/v1/articles/${article!.id}/saved`, token, {
			method: 'PATCH',
			body: JSON.stringify({ saved: true }),
		});
		expect(saved.response.status).toBe(200);
		expect(await deps.repos.article.deleteOlderThan(90)).toBe(0);
		expect(await db.select().from(articles).where(eq(articles.id, article!.id))).toHaveLength(1);

		await authedRequest(`/api/v1/articles/${article!.id}/saved`, token, {
			method: 'PATCH',
			body: JSON.stringify({ saved: false }),
		});
		expect(await deps.repos.article.countOlderThan(90)).toBe(1);
		await authedRequest(`/api/v1/articles/${article!.id}/position`, token, {
			method: 'PATCH',
			body: JSON.stringify({ device: 'web', fraction: 0.44, recordedAt: Date.parse('2021-01-01') }),
		});
		expect(await deps.repos.article.countOlderThan(90)).toBe(0);
		expect(await deps.repos.article.deleteOlderThan(90)).toBe(0);
		await authedRequest(`/api/v1/articles/${article!.id}/position`, token, {
			method: 'PATCH',
			body: JSON.stringify({ device: 'web', fraction: 1, recordedAt: Date.parse('2022-01-01') }),
		});
		expect(await deps.repos.article.deleteOlderThan(90)).toBe(1);
		expect(await db.select().from(articles).where(eq(articles.id, article!.id))).toHaveLength(0);
	});

	it('normalizes relative publisher and article URLs during feed sync', async () => {
		const registered = await registerUser('relative-urls@example.com');
		const token = registered.body.data.tokens.accessToken;
		const category = await authedRequest('/api/v1/categories', token, {
			method: 'POST',
			body: JSON.stringify({ name: 'Relative URLs' }),
		});
		const feedServer = await startFeedServer(`<?xml version="1.0" encoding="UTF-8"?>
			<rss version="2.0">
				<channel>
					<title>Relative URL Feed</title>
					<link>/publisher/</link>
					<description>Relative publisher URLs</description>
					<image>
						<url>icons/feed.png</url>
						<title>Relative URL Feed</title>
						<link>/publisher/</link>
					</image>
					<item>
						<title>Relative Story</title>
						<link>stories/alpha</link>
						<guid>relative-alpha</guid>
						<description><![CDATA[
							<p><a href="/about">About</a></p>
							<img src="../media/hero.jpg" srcset="../media/small.jpg 480w, ../media/large.jpg 960w">
							<a href="javascript:alert(1)">Unsafe</a>
						]]></description>
					</item>
				</channel>
			</rss>`);
		const origin = new URL(feedServer.url).origin;

		try {
			const feed = await authedRequest('/api/v1/feeds', token, {
				method: 'POST',
				body: JSON.stringify({
					categoryId: category.body.data.id,
					feedUrl: feedServer.url,
					title: 'Relative URL Feed',
				}),
			});
			expect(feed.response.status).toBe(201);

			const sync = await authedRequest(`/api/v1/feeds/${feed.body.data.id}/sync`, token, {
				method: 'POST',
			});
			expect(sync.response.status).toBe(200);

			const feeds = await authedRequest('/api/v1/feeds', token);
			expect(feeds.body.data[0]).toMatchObject({
				siteUrl: `${origin}/publisher/`,
				faviconUrl: `${origin}/publisher/icons/feed.png`,
			});

			const articles = await authedRequest(`/api/v1/articles?feedId=${feed.body.data.id}`, token);
			expect(articles.body.data).toHaveLength(1);
			const detail = await authedRequest(`/api/v1/articles/${articles.body.data[0].id}`, token);
			expect(detail.body.data.canonicalUrl).toBe(`${origin}/publisher/stories/alpha`);
			expect(detail.body.data.heroImageUrl).toBe(`${origin}/publisher/media/hero.jpg`);
			expect(detail.body.data.contentHtml).toContain(`href="${origin}/about"`);
			expect(detail.body.data.contentHtml).toContain(`src="${origin}/publisher/media/hero.jpg"`);
			expect(detail.body.data.contentHtml).toContain(
				`srcset="${origin}/publisher/media/small.jpg 480w, ${origin}/publisher/media/large.jpg 960w"`,
			);
			expect(detail.body.data.contentHtml).not.toContain('javascript:');
			expect(detail.body.data.media[0].url).toBe(`${origin}/publisher/media/hero.jpg`);
		} finally {
			await feedServer.stop();
		}
	});

	it('paginates article lists with a stable cursor', async () => {
		const registered = await registerUser('pagination@example.com');
		const token = registered.body.data.tokens.accessToken;

		const category = await authedRequest('/api/v1/categories', token, {
			method: 'POST',
			body: JSON.stringify({ name: 'Pagination' }),
		});

		const items = Array.from({ length: 35 }, (_, index) => {
			const storyNumber = 35 - index;
			const publishedAt = new Date(Date.UTC(2026, 0, storyNumber, 12, 0, 0)).toUTCString();
			return `<item>
				<title>Cursor Story ${storyNumber}</title>
				<link>https://example.com/cursor/${storyNumber}</link>
				<guid>cursor-story-${storyNumber}</guid>
				<description><![CDATA[<p>Cursor story ${storyNumber} body.</p>]]></description>
				<pubDate>${publishedAt}</pubDate>
			</item>`;
		}).join('');

		const feedXml = `<?xml version="1.0" encoding="UTF-8"?>
		<rss version="2.0">
			<channel>
				<title>Cursor Feed</title>
				<link>https://example.com/cursor</link>
				<description>Cursor pagination feed</description>
				${items}
			</channel>
		</rss>`;

		const feedServer = await startFeedServer(feedXml);
		try {
			const feed = await authedRequest('/api/v1/feeds', token, {
				method: 'POST',
				body: JSON.stringify({
					categoryId: category.body.data.id,
					feedUrl: feedServer.url,
					title: 'Cursor Feed',
				}),
			});
			expect(feed.response.status).toBe(201);

			const sync = await authedRequest(`/api/v1/feeds/${feed.body.data.id}/sync`, token, {
				method: 'POST',
			});
			expect(sync.response.status).toBe(200);
			expect(sync.body.data.newArticles).toBe(35);

			const firstPage = await authedRequest(
				`/api/v1/articles?feedId=${feed.body.data.id}&sort=latest&limit=30`,
				token,
			);
			expect(firstPage.response.status).toBe(200);
			expect(firstPage.body.data).toHaveLength(30);
			expect(firstPage.body.hasMore).toBe(true);
			expect(firstPage.body.data[0].title).toBe('Cursor Story 35');
			expect(firstPage.body.data.at(-1)?.title).toBe('Cursor Story 6');

			const secondPage = await authedRequest(
				`/api/v1/articles?feedId=${feed.body.data.id}&sort=latest&limit=30&cursor=${firstPage.body.cursor}`,
				token,
			);
			expect(secondPage.response.status).toBe(200);
			expect(secondPage.body.data).toHaveLength(5);
			expect(secondPage.body.hasMore).toBe(false);
			expect(secondPage.body.data[0].title).toBe('Cursor Story 5');
			expect(secondPage.body.data.at(-1)?.title).toBe('Cursor Story 1');

			const firstPageIds = new Set(
				firstPage.body.data.map((article: { id: string }) => article.id),
			);
			for (const article of secondPage.body.data as Array<{ id: string }>) {
				expect(firstPageIds.has(article.id)).toBe(false);
			}
		} finally {
			await feedServer.stop();
		}
	});

	it('paginates warm cached article lists with a stable cursor', async () => {
		const registered = await registerUser('cached-pagination@example.com');
		const token = registered.body.data.tokens.accessToken;
		const userId = registered.body.data.user.id;

		const category = await authedRequest('/api/v1/categories', token, {
			method: 'POST',
			body: JSON.stringify({ name: 'Cached Pagination' }),
		});

		const items = Array.from({ length: 35 }, (_, index) => {
			const storyNumber = 35 - index;
			const publishedAt = new Date(Date.UTC(2026, 1, storyNumber, 12, 0, 0)).toUTCString();
			return `<item>
				<title>Cached Cursor Story ${storyNumber}</title>
				<link>https://example.com/cached-cursor/${storyNumber}</link>
				<guid>cached-cursor-story-${storyNumber}</guid>
				<description><![CDATA[<p>Cached cursor story ${storyNumber} body.</p>]]></description>
				<pubDate>${publishedAt}</pubDate>
			</item>`;
		}).join('');

		const feedXml = `<?xml version="1.0" encoding="UTF-8"?>
		<rss version="2.0">
			<channel>
				<title>Cached Cursor Feed</title>
				<link>https://example.com/cached-cursor</link>
				<description>Cached cursor pagination feed</description>
				${items}
			</channel>
		</rss>`;

		const feedServer = await startFeedServer(feedXml);
		try {
			const feed = await authedRequest('/api/v1/feeds', token, {
				method: 'POST',
				body: JSON.stringify({
					categoryId: category.body.data.id,
					feedUrl: feedServer.url,
					title: 'Cached Cursor Feed',
				}),
			});
			expect(feed.response.status).toBe(201);

			const sync = await authedRequest(`/api/v1/feeds/${feed.body.data.id}/sync`, token, {
				method: 'POST',
			});
			expect(sync.response.status).toBe(200);
			expect(sync.body.data.newArticles).toBe(35);

			await deps.services.articleCache.populateCache(userId);

			const firstPage = await authedRequest('/api/v1/articles?sort=latest&limit=30', token);
			expect(firstPage.response.status).toBe(200);
			expect(firstPage.body.data).toHaveLength(30);
			expect(firstPage.body.hasMore).toBe(true);
			expect(firstPage.body.cursor.split(':')).toHaveLength(3);
			expect(firstPage.body.data[0].title).toBe('Cached Cursor Story 35');
			expect(firstPage.body.data.at(-1)?.title).toBe('Cached Cursor Story 6');

			const secondPage = await authedRequest(
				`/api/v1/articles?sort=latest&limit=30&cursor=${encodeURIComponent(firstPage.body.cursor)}`,
				token,
			);
			expect(secondPage.response.status).toBe(200);
			expect(secondPage.body.data).toHaveLength(5);
			expect(secondPage.body.hasMore).toBe(false);
			expect(secondPage.body.data[0].title).toBe('Cached Cursor Story 5');
			expect(secondPage.body.data.at(-1)?.title).toBe('Cached Cursor Story 1');

			const firstPageIds = new Set(
				firstPage.body.data.map((article: { id: string }) => article.id),
			);
			for (const article of secondPage.body.data as Array<{ id: string }>) {
				expect(firstPageIds.has(article.id)).toBe(false);
			}
		} finally {
			await feedServer.stop();
		}
	});

	it('syncs only the selected feed from the scoped bulk sync endpoint', async () => {
		const registered = await registerUser('sync-all@example.com');
		const token = registered.body.data.tokens.accessToken;

		const category = await authedRequest('/api/v1/categories', token, {
			method: 'POST',
			body: JSON.stringify({ name: 'Bulk Sync' }),
		});

		const firstFeedServer = await startFeedServer(`<?xml version="1.0" encoding="UTF-8"?>
		<rss version="2.0">
			<channel>
				<title>First Feed</title>
				<link>https://example.com/first</link>
				<description>First bulk feed</description>
				<item>
					<title>First Story</title>
					<link>https://example.com/first/story</link>
					<guid>first-story</guid>
					<description><![CDATA[<p>First story body.</p>]]></description>
					<pubDate>Wed, 08 Jan 2025 10:00:00 GMT</pubDate>
				</item>
			</channel>
		</rss>`);
		const secondFeedServer = await startFeedServer(`<?xml version="1.0" encoding="UTF-8"?>
		<rss version="2.0">
			<channel>
				<title>Second Feed</title>
				<link>https://example.com/second</link>
				<description>Second bulk feed</description>
				<item>
					<title>Second Story</title>
					<link>https://example.com/second/story</link>
					<guid>second-story</guid>
					<description><![CDATA[<p>Second story body.</p>]]></description>
					<pubDate>Thu, 09 Jan 2025 10:00:00 GMT</pubDate>
				</item>
				<item>
					<title>Third Story</title>
					<link>https://example.com/third/story</link>
					<guid>third-story</guid>
					<description><![CDATA[<p>Third story body.</p>]]></description>
					<pubDate>Fri, 10 Jan 2025 10:00:00 GMT</pubDate>
				</item>
			</channel>
		</rss>`);

		try {
			const firstFeed = await authedRequest('/api/v1/feeds', token, {
				method: 'POST',
				body: JSON.stringify({
					categoryId: category.body.data.id,
					feedUrl: firstFeedServer.url,
					title: 'First Feed',
				}),
			});
			expect(firstFeed.response.status).toBe(201);

			const secondFeed = await authedRequest('/api/v1/feeds', token, {
				method: 'POST',
				body: JSON.stringify({
					categoryId: category.body.data.id,
					feedUrl: secondFeedServer.url,
					title: 'Second Feed',
				}),
			});
			expect(secondFeed.response.status).toBe(201);

			const sync = await authedRequest(
				`/api/v1/feeds/sync?feedId=${secondFeed.body.data.id}&categoryId=${category.body.data.id}`,
				token,
				{
					method: 'POST',
				},
			);
			expect(sync.response.status).toBe(202);
			expect(sync.body.data).toMatchObject({
				accepted: true,
				alreadyQueued: false,
				jobId: expect.any(String),
				status: {
					active: true,
					queued: true,
					scope: { feedId: secondFeed.body.data.id },
				},
			});

			const queuedStatus = await authedRequest('/api/v1/feeds/sync/status', token);
			expect(queuedStatus.response.status).toBe(200);
			expect(queuedStatus.body.data).toMatchObject({
				queued: true,
				running: false,
				active: true,
				stale: false,
				totalFeeds: 0,
				completedFeeds: 0,
				newArticles: 0,
				jobId: sync.body.data.jobId,
				scope: { feedId: secondFeed.body.data.id },
			});
			expect(queuedStatus.body.data.queuedAt).toEqual(expect.any(String));
			expect(queuedStatus.body.data.startedAt).toBeNull();
			expect(queuedStatus.body.data.heartbeatAt).toBeNull();

			await redis.set(
				CacheKeys.feedSyncAllQueued(registered.body.data.user.id),
				String(Date.now() - 120_000),
				'EX',
				1800,
			);
			const staleMarkerStatus = await authedRequest('/api/v1/feeds/sync/status', token);
			expect(staleMarkerStatus.response.status).toBe(200);
			expect(staleMarkerStatus.body.data).toMatchObject({
				queued: true,
				running: false,
				active: true,
			});
			expect(staleMarkerStatus.body.data.queuedAt).toEqual(expect.any(String));

			await redis.del(CacheKeys.feedSyncAllQueued(registered.body.data.user.id));
			const queuedWithoutMarkerStatus = await authedRequest('/api/v1/feeds/sync/status', token);
			expect(queuedWithoutMarkerStatus.response.status).toBe(200);
			expect(queuedWithoutMarkerStatus.body.data).toMatchObject({
				queued: true,
				running: false,
				active: true,
			});
			expect(queuedWithoutMarkerStatus.body.data.queuedAt).toBeNull();

			const duplicateSync = await authedRequest('/api/v1/feeds/sync', token, {
				method: 'POST',
			});
			expect(duplicateSync.response.status).toBe(202);
			expect(duplicateSync.body.data).toMatchObject({
				accepted: true,
				alreadyQueued: true,
				jobId: sync.body.data.jobId,
			});
			await expect(redis.llen(CacheKeys.feedSyncAllQueue())).resolves.toBe(1);

			await redis.set(
				CacheKeys.feedSyncAllLock(registered.body.data.user.id),
				JSON.stringify({
					startedAt: Date.now(),
					heartbeatAt: Date.now(),
					ownerToken: 'other-worker',
				}),
				'EX',
				1800,
			);
			const ignoredWhileRunning = await deps.services.feedSync.processNextQueuedSyncAllFeeds();
			expect(ignoredWhileRunning).toEqual({
				userId: registered.body.data.user.id,
				skipped: true,
			});
			// Peeking rather than popping makes the command durable across a
			// competing worker or restart.
			await expect(redis.llen(CacheKeys.feedSyncAllQueue())).resolves.toBe(1);
			await redis.del(CacheKeys.feedSyncAllLock(registered.body.data.user.id));

			const queuedResult = await deps.services.feedSync.processNextQueuedSyncAllFeeds();
			expect(queuedResult).toMatchObject({
				userId: registered.body.data.user.id,
				skipped: false,
				result: {
					totalFeeds: 1,
					syncedFeeds: 1,
					failedFeeds: 0,
					skippedFeeds: 0,
					newArticles: 2,
				},
			});
			await expect(redis.llen(CacheKeys.feedSyncAllQueue())).resolves.toBe(0);

			const completedStatus = await authedRequest('/api/v1/feeds/sync/status', token);
			expect(completedStatus.response.status).toBe(200);
			expect(completedStatus.body.data).toMatchObject({
				queued: false,
				running: false,
				active: false,
				stale: false,
				queuedAt: null,
				startedAt: null,
				heartbeatAt: null,
				totalFeeds: 1,
				completedFeeds: 1,
				newArticles: 2,
				articleRevision: expect.any(Number),
			});

			const feeds = await authedRequest('/api/v1/feeds', token);
			expect(feeds.response.status).toBe(200);
			expect(feeds.body.data).toHaveLength(2);
			expect(
				feeds.body.data.reduce(
					(total: number, feed: { unreadCount: number }) => total + feed.unreadCount,
					0,
				),
			).toBe(2);

			const articles = await authedRequest('/api/v1/articles?sort=latest&limit=10', token);
			expect(articles.response.status).toBe(200);
			expect(articles.body.data).toHaveLength(2);
			expect(articles.body.data.map((article: { title: string }) => article.title)).not.toContain(
				'First Story',
			);
		} finally {
			await firstFeedServer.stop();
			await secondFeedServer.stop();
		}
	});

	it('covers registration status checking and lock boundaries', async () => {
		// 1. Initial check (no users exist yet): registration status should return enabled: true
		const initialStatus = await jsonRequest('/api/v1/auth/registration-status');
		expect(initialStatus.response.status).toBe(200);
		expect(initialStatus.body.data.registrationEnabled).toBe(true);

		// 2. Register first user (role becomes admin, database is now not empty)
		const firstUser = await registerUser('first@example.com');
		expect(firstUser.response.status).toBe(201);
		const firstToken = firstUser.body.data.tokens.accessToken;

		// 3. Check registration status: should still be true (since registrationLocked defaults to false)
		const statusAfterFirst = await jsonRequest('/api/v1/auth/registration-status');
		expect(statusAfterFirst.response.status).toBe(200);
		expect(statusAfterFirst.body.data.registrationEnabled).toBe(true);

		// 4. Lock registration using admin settings
		const lockResult = await authedRequest('/api/v1/admin/settings', firstToken, {
			method: 'PATCH',
			body: JSON.stringify({ registrationLocked: true }),
		});
		expect(lockResult.response.status).toBe(200);

		// 5. Check registration status: should now return enabled: false (since locked and users exist)
		const statusAfterLock = await jsonRequest('/api/v1/auth/registration-status');
		expect(statusAfterLock.response.status).toBe(200);
		expect(statusAfterLock.body.data.registrationEnabled).toBe(false);

		// 6. Direct registration attempt should be blocked (403)
		const blockedRegister = await registerUser('second@example.com');
		expect(blockedRegister.response.status).toBe(403);
		expect(blockedRegister.body.error.message).toContain('Registration is currently closed');
	});

	it('delivers a V2 OPML subscription and refreshes already-cached corrected articles', async () => {
		const account = await registerUser('durable-import@example.com');
		const userId = account.body.data.user.id;
		const url = 'https://192.0.2.1/news';
		const imported = await v2Deps.services.opmlImport.import(
			userId,
			'feed.opml',
			`<opml><body><outline text="My news" xmlUrl="${url}" /></body></opml>`,
		);
		expect(imported.createdFeeds).toBe(1);
		let now = new Date(Date.now() + 2_000);
		let title = 'First version';
		const scheduler = new DurableFeedScheduler(v2Deps.repos.feedIngestion);
		const worker = new DurableFeedWorker(v2Deps.repos.feedIngestion, {
			now: () => now,
			fetch: async () =>
				new Response(
					`<rss version="2.0"><channel><title>News</title><item><guid>one</guid><title>${title}</title></item></channel></rss>`,
				),
		});
		const delivery = createDurableDeliveryWorker(v2Deps);
		await scheduler.tick(now);
		expect(await worker.drainOnce()).toBe(1);
		expect(await delivery.drainOnce('import-test', { now })).toBe(1);
		const article = await db.select().from(articles).get();
		expect(article?.title).toBe(title);
		const detail = await v2Deps.services.article.getArticle(userId, article!.id);
		const key = CacheKeys.articleDetail(userId, detail.id);
		expect(await redis.exists(key)).toBe(1);
		title = 'Publisher correction';
		now = new Date(now.getTime() + 16 * 60_000);
		await scheduler.tick(now);
		expect(await worker.drainOnce()).toBe(1);
		const publish = vi.spyOn(v2Deps.services.realtime, 'publishEvent');
		try {
			expect(await delivery.drainOnce('import-test', { now })).toBe(1);
			expect(await redis.exists(key)).toBe(0);
			const fresh = await v2Deps.services.article.getArticle(userId, detail.id);
			expect(fresh.title).toBe(title);
			expect(fresh.contentVersion).toBe(detail.contentVersion + 1);
			expect(publish).toHaveBeenCalledWith(
				userId,
				expect.objectContaining({
					type: 'article.updated',
					articleId: detail.id,
					feedId: detail.feedId,
					contentVersion: fresh.contentVersion,
				}),
			);
		} finally {
			publish.mockRestore();
		}
	});

	it('queues v2 creates and refreshes without inline or duplicate publisher fetches', async () => {
		const publisher = await startFeedServer(
			'<rss version="2.0"><channel><title>Durable publisher</title><link>https://example.com</link><item><guid>durable-1</guid><title>Durable item</title></item></channel></rss>',
		);
		try {
			const first = await registerUser('durable-first@example.com');
			const firstToken = first.body.data.tokens.accessToken;
			const firstCategory = await v2AuthedRequest('/api/v1/categories', firstToken, {
				method: 'POST',
				body: JSON.stringify({ name: 'Durable first' }),
			});
			const second = await registerUser('durable-second@example.com');
			const secondToken = second.body.data.tokens.accessToken;
			const secondCategory = await v2AuthedRequest('/api/v1/categories', secondToken, {
				method: 'POST',
				body: JSON.stringify({ name: 'Durable second' }),
			});

			const [firstCreate, secondCreate] = await Promise.all([
				v2AuthedRequest('/api/v1/feeds', firstToken, {
					method: 'POST',
					body: JSON.stringify({
						categoryId: firstCategory.body.data.id,
						feedUrl: publisher.url,
					}),
				}),
				v2AuthedRequest('/api/v1/feeds', secondToken, {
					method: 'POST',
					body: JSON.stringify({
						categoryId: secondCategory.body.data.id,
						feedUrl: publisher.url,
					}),
				}),
			]);
			expect(firstCreate.response.status).toBe(201);
			expect(secondCreate.response.status).toBe(201);
			expect(firstCreate.body.data).toMatchObject({
				syncStatus: 'pending',
				lifecycleStatus: 'pending',
				sourceId: null,
			});
			expect(publisher.requestCount).toBe(0);
			expect(
				(await db.select().from(feedFetchJobs)).filter((job) =>
					['queued', 'running'].includes(job.status),
				),
			).toHaveLength(1);

			const worker = new DurableFeedWorker(v2Deps.repos.feedIngestion, {
				workerId: 'v2-api-worker',
				allowPrivateHosts: true,
				originStartGapSeconds: 0,
				handleDiscovery: (input) => v2Deps.services.durableFeed.persistDiscoveryCandidates(input),
			});
			expect(await worker.drainOnce()).toBe(1);
			expect(publisher.requestCount).toBe(1);
			const statusUrl = '/api/v1/feeds/sync/status';
			const beforeDelivery = (await v2AuthedRequest(statusUrl, firstToken)).body.data;
			expect(beforeDelivery.newArticles).toBe(0);
			const delivery = createDurableDeliveryWorker(v2Deps);
			expect(await delivery.drainOnce('v2-api-delivery', { limit: 10 })).toBe(2);
			expect(await db.select().from(articles)).toHaveLength(2);
			for (const token of [firstToken, secondToken]) {
				const status = (await v2AuthedRequest(statusUrl, token)).body.data;
				expect(status).toMatchObject({ status: 'completed', newArticles: 1 });
				expect(status.articleRevision).toBeGreaterThan(beforeDelivery.articleRevision);
			}

			const deleted = await v2AuthedRequest(
				`/api/v1/feeds/${firstCreate.body.data.id}`,
				firstToken,
				{ method: 'DELETE' },
			);
			expect(deleted.response.status).toBe(200);
			const resubscribed = await v2AuthedRequest('/api/v1/feeds', firstToken, {
				method: 'POST',
				body: JSON.stringify({
					categoryId: firstCategory.body.data.id,
					feedUrl: publisher.url,
				}),
			});
			expect(resubscribed.response.status).toBe(201);
			expect(resubscribed.body.data).toMatchObject({
				title: 'Durable publisher',
				syncStatus: 'idle',
				lifecycleStatus: 'active',
				pendingSourceId: null,
			});
			expect(resubscribed.body.data.sourceId).toBeTruthy();
			expect(publisher.requestCount).toBe(1);
			expect(await worker.drainOnce()).toBe(0);
			expect(await delivery.drainOnce('v2-api-reuse-delivery', { limit: 10 })).toBe(1);
			expect(await db.select().from(articles)).toHaveLength(2);
			expect(publisher.requestCount).toBe(1);

			const idempotencyHeaders = { 'Idempotency-Key': 'durable-refresh-1' };
			const queued = await v2AuthedRequest('/api/v1/feeds/sync', firstToken, {
				method: 'POST',
				headers: idempotencyHeaders,
			});
			const duplicate = await v2AuthedRequest('/api/v1/feeds/sync', firstToken, {
				method: 'POST',
				headers: idempotencyHeaders,
			});
			expect(queued.response.status).toBe(202);
			expect(duplicate.body.data.requestId).toBe(queued.body.data.requestId);
			expect(duplicate.body.data.alreadyQueued).toBe(true);
			expect(queued.body.data.status).toMatchObject({
				queued: false,
				active: false,
				syncedFeeds: 0,
				skippedFeeds: 1,
				newArticles: 0,
			});
			await redis.flushall();
			const persistedStatus = await v2AuthedRequest(
				`/api/v1/feeds/sync/status?requestId=${queued.body.data.requestId}`,
				firstToken,
			);
			expect(persistedStatus.body.data).toMatchObject({
				requestId: queued.body.data.requestId,
				queued: false,
				active: false,
				skippedFeeds: 1,
			});
			expect(await worker.drainOnce()).toBe(0);
			expect(publisher.requestCount).toBe(1);
			expect(persistedStatus.body.data.items[0]).toMatchObject(
				expect.objectContaining({
					status: 'completed',
					errorCode: 'manual_refresh_deferred',
					publisherRequestStarted: false,
				}),
			);
		} finally {
			await publisher.stop();
		}
	});
});
