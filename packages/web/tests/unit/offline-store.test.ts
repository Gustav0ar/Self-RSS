import 'fake-indexeddb/auto';
import type { User } from '@self-feed/shared';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTokens, setTokens } from '../../src/lib/api';
import { offlineRevisionsKey, putOfflineValue, readOfflineValue } from '../../src/lib/offline-idb';
import { REVISION_HISTORY_LIMIT } from '../../src/lib/offline-outbox';
import { flushPositions, loadPosition, savePosition } from '../../src/lib/offline-positions';
import {
	clearOfflineState,
	flushOfflineArticleMutations,
	getPendingArticleStateMutation,
	hasPendingArticleStateMutation,
	hasSavedText,
	isSignedOutLocally,
	loadOfflineUser,
	persistQueryClient,
	queueArticleStateMutation,
	readingSession,
	readOfflineSnapshot,
	restoreOfflineArticle,
	restoreQueryClient,
	saveOfflineUser,
	setOfflineSessionUser,
	setSignedOutLocally,
} from '../../src/lib/offline-store';

const DATABASE_NAME = 'self-feed-offline';

async function clearDatabase() {
	await new Promise<void>((resolve) => {
		const request = indexedDB.deleteDatabase(DATABASE_NAME);
		request.onsuccess = () => resolve();
		request.onerror = () => resolve();
		request.onblocked = () => resolve();
	});
}

function mutationResponse(
	overrides: Partial<{
		applied: boolean;
		conflict: boolean;
		duplicate: boolean;
		read: boolean;
		saved: boolean;
		revision: number;
	}> = {},
) {
	return new Response(
		JSON.stringify({
			data: {
				success: true,
				applied: true,
				conflict: false,
				duplicate: false,
				revision: 1,
				...overrides,
			},
		}),
		{ status: 200, headers: { 'Content-Type': 'application/json' } },
	);
}

beforeEach(async () => {
	clearTokens();
	setOfflineSessionUser(null);
	await clearDatabase();
});

afterEach(async () => {
	clearTokens();
	setOfflineSessionUser(null);
	vi.restoreAllMocks();
	await clearDatabase();
});

it('resumes the latest offline position and only syncs it for its owner, even with clock skew', async () => {
	const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
	const fetchMock = vi
		.spyOn(globalThis, 'fetch')
		.mockResolvedValueOnce(
			Response.json({ data: { position: { fraction: 0.7, device: 'web', recordedAt: 180 } } }),
		);
	setOfflineSessionUser('reader');
	await savePosition(readingSession(), 'article', {
		fraction: 0.2,
		device: 'web',
		recordedAt: 100,
	});
	const latest = { fraction: 0.7, device: 'web' as const, recordedAt: 200 };
	await savePosition(readingSession(), 'article', latest);
	expect(await loadPosition(readingSession(), 'article', new AbortController().signal)).toEqual(
		latest,
	);
	setOfflineSessionUser('other');
	online.mockReturnValue(true);
	await flushPositions();
	expect(fetchMock).not.toHaveBeenCalled();
	setOfflineSessionUser('reader');
	fetchMock.mockResolvedValueOnce(Response.json({ data: { position: null } }));
	await flushPositions();
	await flushPositions();
	expect(fetchMock).toHaveBeenCalledTimes(2);
	expect(String(fetchMock.mock.calls[1]?.[0])).toContain('/articles/open');
	expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
		method: 'PATCH',
		body: JSON.stringify(latest),
	});
	online.mockReturnValue(false);
	const slowClock = { ...latest, fraction: 0.9, recordedAt: 150 };
	await savePosition(readingSession(), 'article', slowClock);
	expect(await loadPosition(readingSession(), 'article', new AbortController().signal)).toEqual(
		slowClock,
	);
});

it('isolates rejected progress and preserves a 404 from a server without position routes', async () => {
	setOfflineSessionUser('reader');
	const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
	for (const id of ['old-server', 'invalid', 'good'])
		await savePosition(readingSession(), id, { device: 'web', fraction: 0.5 });
	const requests = vi
		.spyOn(globalThis, 'fetch')
		.mockResolvedValueOnce(Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 }))
		.mockResolvedValueOnce(Response.json({ error: { code: 'BAD_REQUEST' } }, { status: 400 }))
		.mockResolvedValue(Response.json({ data: { position: null } }));
	online.mockReturnValue(true);
	await flushPositions();
	expect(requests).toHaveBeenCalledTimes(3);
	await flushPositions();
	expect(requests).toHaveBeenCalledTimes(4);
	expect(String(requests.mock.calls[3]?.[0])).toContain('/old-server/position');
});

describe('offline article mutation outbox', () => {
	it('requests strict IndexedDB durability for critical queued writes', async () => {
		const transactionSpy = vi.spyOn(IDBDatabase.prototype, 'transaction');
		setOfflineSessionUser('user-1');

		await queueArticleStateMutation('read', 'article-1', true, 'manual');

		expect(
			transactionSpy.mock.calls.some(
				([, mode, options]) => mode === 'readwrite' && options?.durability === 'strict',
			),
		).toBe(true);
	});

	it('keeps the durable head when opening IndexedDB for its acknowledgement fails', async () => {
		setOfflineSessionUser('user-1');
		const mutation = await queueArticleStateMutation('saved', 'article-1', true);
		const open = indexedDB.open.bind(indexedDB);
		const fetchMock = vi
			.spyOn(globalThis, 'fetch')
			.mockImplementationOnce(async () => {
				// Opening an existing store with a lower version fails asynchronously.
				vi.spyOn(indexedDB, 'open').mockImplementationOnce((name) => open(name, 1));
				return mutationResponse({ saved: true });
			})
			.mockResolvedValueOnce(mutationResponse({ saved: true, duplicate: true }));

		expect(await flushOfflineArticleMutations()).toMatchObject([{ status: 'queued', mutation }]);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(await flushOfflineArticleMutations()).toMatchObject([{ status: 'applied', mutation }]);
		expect(await hasPendingArticleStateMutation('article-1', 'saved')).toBe(false);
	});

	it('retains the same durable mutation after a transient delivery failure', async () => {
		setOfflineSessionUser('user-1');
		const mutation = await queueArticleStateMutation('read', 'article-1', true, 'manual');
		const fetchMock = vi
			.spyOn(globalThis, 'fetch')
			.mockRejectedValueOnce(new TypeError('offline'))
			.mockResolvedValueOnce(mutationResponse({ read: true, revision: 2 }));

		const offline = await flushOfflineArticleMutations();
		const delivered = await flushOfflineArticleMutations();
		await flushOfflineArticleMutations();

		expect(offline).toMatchObject([{ status: 'queued' }]);
		expect(delivered).toMatchObject([{ status: 'applied', authoritativeState: true }]);
		const firstBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}'));
		const secondBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body ?? '{}'));
		expect(firstBody.mutationId).toBe(mutation.mutationId);
		expect(secondBody.mutationId).toBe(mutation.mutationId);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it.each([false, true])(
		'stops delivery if the outbox write aborts (conflict=%s)',
		async (conflict) => {
			setOfflineSessionUser('user-1');
			const queued = await queueArticleStateMutation('saved', 'article-1', true);
			const fetchMock = vi
				.spyOn(globalThis, 'fetch')
				.mockResolvedValueOnce(mutationResponse({ applied: !conflict, conflict, saved: true }))
				.mockResolvedValueOnce(mutationResponse({ saved: true, duplicate: true }));
			const put = IDBObjectStore.prototype.put;
			const abortOutboxWrite = vi
				.spyOn(IDBObjectStore.prototype, 'put')
				.mockImplementation(function (this: IDBObjectStore, value, key) {
					const request = put.call(this, value, key);
					if (String(key).includes(':outbox:')) this.transaction.abort();
					return request;
				});

			expect(await flushOfflineArticleMutations()).toMatchObject([
				{ status: 'queued', mutation: queued },
			]);
			expect(fetchMock).toHaveBeenCalledTimes(1);
			abortOutboxWrite.mockRestore();
			expect(await flushOfflineArticleMutations()).toMatchObject([
				{ status: 'applied', mutation: queued },
			]);
			expect(await hasPendingArticleStateMutation('article-1', 'saved')).toBe(false);
		},
	);

	it('retains a mutation when token refresh is temporarily unavailable', async () => {
		setOfflineSessionUser('user-1');
		setTokens('expired-access-token');
		await queueArticleStateMutation('read', 'article-1', true, 'manual');
		const fetchMock = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'expired' } }), {
					status: 401,
					headers: { 'Content-Type': 'application/json' },
				}),
			)
			.mockResolvedValueOnce(new Response(null, { status: 503 }));

		const result = await flushOfflineArticleMutations();

		expect(result).toMatchObject([{ status: 'queued' }]);
		expect(await hasPendingArticleStateMutation('article-1', 'read')).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('coalesces rapid toggles to the newest desired state', async () => {
		setOfflineSessionUser('user-1');
		await queueArticleStateMutation('read', 'article-1', true, 'manual');
		const newest = await queueArticleStateMutation('read', 'article-1', false, 'manual');
		expect(await hasPendingArticleStateMutation('article-1', 'read')).toBe(true);
		const fetchMock = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(mutationResponse({ read: false, revision: 1 }));

		await flushOfflineArticleMutations();
		expect(await hasPendingArticleStateMutation('article-1', 'read')).toBe(false);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}'));
		expect(body).toMatchObject({ read: false, mutationId: newest.mutationId });
	});

	it('atomically keeps concurrent mutations when Web Locks are unavailable', async () => {
		setOfflineSessionUser('user-1');
		const [read, saved] = await Promise.all([
			queueArticleStateMutation('read', 'article-1', true, 'manual'),
			queueArticleStateMutation('saved', 'article-2', true),
		]);
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
			Response.json({
				data: [
					{ mutationId: read.mutationId, result: { read: true, conflict: false, revision: 3 } },
					{ mutationId: saved.mutationId, result: { saved: true, conflict: false, revision: 2 } },
				],
			}),
		);

		const results = await flushOfflineArticleMutations();
		expect(results.map((r) => r.status)).toEqual(['applied', 'applied']);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock).toHaveBeenCalledWith(
			'/api/v1/articles/states',
			expect.objectContaining({ method: 'PATCH' }),
		);
		expect((await readOfflineSnapshot('user-1')).pendingCount).toBe(0);
		expect((await queueArticleStateMutation('saved', 'article-2', false)).baseRevision).toBe(2);
	});

	it('falls back once per flush on a server without batch support', async () => {
		setOfflineSessionUser('user-1');
		for (const id of ['first', 'second', 'third'])
			await queueArticleStateMutation('read', id, true);
		const fetchMock = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(Response.json({ error: { message: 'Not found' } }, { status: 404 }))
			.mockResolvedValueOnce(Response.json({ data: { success: true } }))
			.mockImplementation(async () => mutationResponse({ read: true }));
		const receipts = await flushOfflineArticleMutations();
		expect(receipts.map((item) => item.status)).toEqual(['applied', 'applied', 'applied']);
		expect(fetchMock.mock.calls.map(([url]) => String(url).split('/articles/')[1])).toEqual([
			'states',
			'first/read',
			'second/read',
			'third/read',
		]);
	});

	it('retains an incomplete batch and replays only conflicting changes after acknowledgement', async () => {
		setOfflineSessionUser('reader');
		const first = await queueArticleStateMutation('saved', 'older', true);
		const second = await queueArticleStateMutation('read', 'newer', true);
		const missing = { mutationId: first.mutationId, result: null };
		const fetchMock = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(Response.json({ data: [missing] }))
			.mockResolvedValueOnce(
				Response.json({
					data: [
						missing,
						{ mutationId: second.mutationId, result: { read: false, revision: 5, conflict: true } },
					],
				}),
			)
			.mockResolvedValueOnce(mutationResponse({ read: true, revision: 6 }));
		expect((await flushOfflineArticleMutations()).map((r) => r.status)).toEqual([
			'queued',
			'queued',
		]);
		expect((await readOfflineSnapshot('reader')).pendingCount).toBe(2);
		expect((await flushOfflineArticleMutations()).map((r) => r.status)).toEqual([
			'discarded',
			'reconciled',
			'applied',
		]);
		expect(fetchMock.mock.calls[1]?.[1]?.body).toEqual(fetchMock.mock.calls[0]?.[1]?.body);
		const retry = JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body));
		expect(retry.baseRevision).toBe(5);
		expect(retry.mutationId).not.toEqual(second.mutationId);
	});

	it('prunes old revision history without losing edits queued during delivery', async () => {
		setOfflineSessionUser('reader');
		const key = offlineRevisionsKey('reader');
		const history = Object.fromEntries(
			Array.from({ length: REVISION_HISTORY_LIMIT }, (_, i) => [`a${i}`, { saved: 3 }]),
		);
		await putOfflineValue(key, history);
		await queueArticleStateMutation('read', 'fresh', true);
		vi.spyOn(globalThis, 'fetch')
			.mockImplementationOnce(async () => {
				await queueArticleStateMutation('saved', 'a0', true);
				return mutationResponse({ read: true, revision: 4 });
			})
			.mockRejectedValueOnce(new TypeError('offline'));
		await flushOfflineArticleMutations();
		const revisions = await readOfflineValue<typeof history>(key);
		expect(Object.keys(revisions ?? {})).toHaveLength(REVISION_HISTORY_LIMIT);
		expect(revisions).toMatchObject({ a0: { saved: 3 }, fresh: { read: 4 } });
		expect(revisions?.a1).toBeUndefined();
		expect(await getPendingArticleStateMutation('a0', 'saved')).toMatchObject({ baseRevision: 3 });
	});

	it('rebases a conflict with a new idempotency key and retries in order', async () => {
		setOfflineSessionUser('user-1');
		const original = await queueArticleStateMutation('saved', 'article-1', true);
		const fetchMock = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(
				mutationResponse({ applied: false, conflict: true, saved: false, revision: 3 }),
			)
			.mockResolvedValueOnce(mutationResponse({ saved: true, revision: 4 }));

		const results = await flushOfflineArticleMutations();

		expect(results.map((result) => result.status)).toEqual(['reconciled', 'applied']);
		const firstBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}'));
		const secondBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body ?? '{}'));
		expect(firstBody.mutationId).toBe(original.mutationId);
		expect(secondBody.mutationId).not.toBe(original.mutationId);
		expect(secondBody).toMatchObject({ saved: true, baseRevision: 3 });
	});

	it('strictly isolates queued actions by account', async () => {
		setOfflineSessionUser('user-1');
		await queueArticleStateMutation('read', 'article-user-1', true);
		setOfflineSessionUser('user-2');
		await queueArticleStateMutation('read', 'article-user-2', true);
		const fetchMock = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(mutationResponse({ read: true }));

		await flushOfflineArticleMutations();
		setOfflineSessionUser('user-1');
		await flushOfflineArticleMutations();

		expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
			expect.stringContaining('/articles/article-user-2/read'),
			expect.stringContaining('/articles/article-user-1/read'),
		]);
	});

	it.each(['success', 'conflict', 'rejection'])(
		'ignores a late %s after switching away and back',
		async (outcome) => {
			setOfflineSessionUser('reader');
			const mutation = await queueArticleStateMutation('saved', 'article-1', true);
			const response = Promise.withResolvers<Response>();
			const started = Promise.withResolvers<void>();
			const fetchMock = vi
				.spyOn(globalThis, 'fetch')
				.mockImplementationOnce(() => {
					started.resolve();
					return response.promise;
				})
				.mockImplementation(async () => mutationResponse({ saved: true, duplicate: true }));

			const oldFlush = flushOfflineArticleMutations();
			await started.promise;
			setOfflineSessionUser('second-reader');
			setOfflineSessionUser('reader');
			response.resolve(
				outcome === 'rejection'
					? new Response(null, { status: 404 })
					: mutationResponse({ conflict: outcome === 'conflict', saved: true, revision: 7 }),
			);

			expect(await oldFlush).toEqual([]);
			expect(await getPendingArticleStateMutation('article-1', 'saved')).toEqual(mutation);
			expect(await flushOfflineArticleMutations()).toMatchObject([{ status: 'applied', mutation }]);
			expect(fetchMock).toHaveBeenCalledTimes(2);
		},
	);

	it('lets the returning reader replay while the earlier acknowledgement is waiting on IndexedDB', async () => {
		setOfflineSessionUser('reader');
		const mutation = await queueArticleStateMutation('saved', 'article-1', true);
		let retry: ReturnType<typeof flushOfflineArticleMutations> | undefined;
		const fetchMock = vi
			.spyOn(globalThis, 'fetch')
			.mockImplementationOnce(async () => {
				const get = IDBObjectStore.prototype.get;
				const reads = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
					this: IDBObjectStore,
					key,
				) {
					const request = get.call(this, key);
					if (String(key).includes(':outbox:')) {
						reads.mockRestore();
						setOfflineSessionUser(null);
						setOfflineSessionUser('reader');
						retry = flushOfflineArticleMutations();
					}
					return request;
				});
				return mutationResponse({ saved: true });
			})
			.mockResolvedValueOnce(mutationResponse({ saved: true, duplicate: true }));

		expect(await flushOfflineArticleMutations()).toEqual([]);
		expect(await retry).toMatchObject([{ status: 'applied', mutation }]);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('keeps the outbox cleared after logout while an earlier edit waits for the outbox lock', async () => {
		setOfflineSessionUser('reader');
		const release = Promise.withResolvers<void>();
		const request = vi.fn((_name: string, run: () => Promise<unknown>) =>
			release.promise.then(run),
		);
		vi.stubGlobal('navigator', { locks: { request } });
		try {
			const pending = queueArticleStateMutation('saved', 'article-1', true);
			expect(request).toHaveBeenCalledOnce();
			await setSignedOutLocally(true);
			setOfflineSessionUser(null);
			await clearOfflineState('reader');
			await setSignedOutLocally(false);
			setOfflineSessionUser('reader');
			release.resolve();

			await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
			expect(await getPendingArticleStateMutation('article-1', 'saved')).toBeNull();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('does not restore a cleared revision when a PATCH completes after logout', async () => {
		setOfflineSessionUser('reader');
		await queueArticleStateMutation('read', 'article-1', true);
		const response = Promise.withResolvers<Response>();
		const started = Promise.withResolvers<void>();
		vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => {
			started.resolve();
			return response.promise;
		});
		const oldFlush = flushOfflineArticleMutations();
		await started.promise;
		setOfflineSessionUser(null);
		await clearOfflineState('reader');
		response.resolve(mutationResponse({ read: true, revision: 9 }));
		await oldFlush;

		setOfflineSessionUser('reader');
		const next = await queueArticleStateMutation('read', 'article-1', false);
		expect(next.baseRevision).toBeUndefined();
	});

	it('flushes a newly selected account independently of an older in-flight account', async () => {
		setOfflineSessionUser('user-1');
		await queueArticleStateMutation('read', 'article-user-1', true);
		let releaseFirst: ((response: Response) => void) | undefined;
		const firstResponse = new Promise<Response>((resolve) => {
			releaseFirst = resolve;
		});
		const fetchMock = vi
			.spyOn(globalThis, 'fetch')
			.mockImplementation((request) =>
				String(request).includes('article-user-1')
					? firstResponse
					: Promise.resolve(mutationResponse({ read: true })),
			);
		const firstFlush = flushOfflineArticleMutations();
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

		setOfflineSessionUser('user-2');
		await queueArticleStateMutation('read', 'article-user-2', true);
		const secondResult = await flushOfflineArticleMutations();

		expect(secondResult).toMatchObject([{ status: 'applied' }]);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		releaseFirst?.(mutationResponse({ read: true }));
		await firstFlush;
	});
});

describe('offline identity and query cache', () => {
	it('a local sign-out tombstone prevents refresh-cookie resurrection', async () => {
		const user: User = {
			id: 'user-1',
			email: 'reader@example.com',
			role: 'user',
			isActive: true,
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z',
		};
		await saveOfflineUser(user);
		expect(await loadOfflineUser()).toEqual(user);

		await setSignedOutLocally(true);

		expect(await loadOfflineUser()).toBeNull();
	});

	it('retains pending edits and the newly verified offline reader when the old tab loses auth', async () => {
		setOfflineSessionUser('old-reader');
		await queueArticleStateMutation('saved', 'article-1', true);
		const currentUser: User = {
			id: 'current-reader',
			email: 'current@example.com',
			role: 'user',
			isActive: true,
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z',
		};
		await saveOfflineUser(currentUser);
		await clearOfflineState('old-reader', { keepPendingChanges: true });

		expect(await loadOfflineUser()).toEqual(currentUser);
		expect(await hasPendingArticleStateMutation('article-1', 'saved')).toBe(true);
		setOfflineSessionUser(currentUser.id);
		expect(await hasPendingArticleStateMutation('article-1', 'saved')).toBe(false);
	});

	it('reports that local sign-out failed when the durable marker transaction aborts', async () => {
		const put = IDBObjectStore.prototype.put;
		vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (
			this: IDBObjectStore,
			...args
		) {
			const request = put.apply(this, args);
			this.transaction.abort();
			return request;
		});

		expect(await setSignedOutLocally(true)).toBe(false);
		expect(await isSignedOutLocally()).toBe(false);
	});

	it('rejects an offline identity lease created implausibly far in the future', async () => {
		const user: User = {
			id: 'user-1',
			email: 'reader@example.com',
			role: 'user',
			isActive: true,
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z',
		};
		const now = 1_700_000_000_000;
		vi.spyOn(Date, 'now').mockReturnValue(now + 10 * 60 * 1000);
		await saveOfflineUser(user);
		vi.mocked(Date.now).mockReturnValue(now);

		expect(await loadOfflineUser()).toBeNull();
		vi.mocked(Date.now).mockReturnValue(now + 10 * 60 * 1000);
		expect(await loadOfflineUser()).toBeNull();
	});

	it('retains navigation over the body budget and releases a saved body after detail collection', async () => {
		const { applyArticleSavedState } = await import(
			'../../src/hooks/queries/article-saved-cache-updates'
		);
		setOfflineSessionUser('user-1');
		const qc = new QueryClient();
		const item = { id: 'test', isSaved: true, contentVersion: 1 };
		qc.setQueryData(['preferences'], { reading: { cacheLimitMb: 1 } });
		qc.setQueryData(['feeds'], ['feed']);
		qc.setQueryData(['categories'], ['category']);
		qc.setQueryData(['articles'], { data: [item] });
		qc.setQueryData(['article', 'test'], { ...item, contentText: 'x'.repeat(1100000) });
		await persistQueryClient(qc, 'user-1');
		const restored = new QueryClient();
		await restoreQueryClient(restored, 'user-1');
		for (const key of ['feeds', 'categories', 'articles'])
			expect(restored.getQueryData([key])).toBeDefined();
		expect(hasSavedText('user-1', 'test', 1)).toBe(true);
		const writes = vi.spyOn(IDBObjectStore.prototype, 'put');
		qc.setQueryData(['article', 'next'], { ...item, id: 'next', contentText: 'Next story' });
		await persistQueryClient(qc, 'user-1');
		const keys = writes.mock.calls.map(([, key]) => String(key));
		expect(keys.some((key) => key.endsWith(':body:next'))).toBe(true);
		expect(keys.some((key) => key.endsWith(':body:test') || key.endsWith(':index:test'))).toBe(
			false,
		);
		qc.removeQueries({ queryKey: ['article', 'test'] });
		applyArticleSavedState(qc, 'test', false);
		await persistQueryClient(qc, 'user-1');
		expect(hasSavedText('user-1', 'test', 1)).toBe(false);
		await restoreOfflineArticle(restored, 'test');
		expect(restored.getQueryData(['article', 'test'])).toBeUndefined();
		qc.clear();
		restored.clear();
	});
	it('restores saved bodies after the ordinary cache expires and reports only readable downloads', async () => {
		setOfflineSessionUser('user-1');
		const source = new QueryClient();
		const old = { updatedAt: Date.now() - 9 * 86400000 };
		const text = {
			id: 'text',
			isSaved: true,
			contentVersion: 3,
			contentText: 'Plain text',
			contentHtml: null,
		};
		source.setQueryData(['article', 'text'], text, old);
		source.setQueryData(
			['article', 'empty'],
			{ id: 'empty', isSaved: true, contentHtml: '<img src="photo">' },
			old,
		);
		source.setQueryData(
			['article', 'regular'],
			{ id: 'regular', isSaved: false, contentHtml: '<p>Old</p>' },
			old,
		);
		await persistQueryClient(source, 'user-1');
		const restored = new QueryClient();
		expect(await restoreQueryClient(restored, 'user-1')).toBe(true);
		expect(restored.getQueryData(['article', 'text'])).toBeUndefined();
		await restoreOfflineArticle(restored, 'text');
		expect(restored.getQueryData(['article', 'text'])).toEqual(text);
		expect(restored.getQueryData(['article', 'regular'])).toBeUndefined();
		expect([...(await readOfflineSnapshot('user-1')).articleIds]).toEqual(['text']);
		source.clear();
		restored.clear();
		expect(hasSavedText('user-1', 'text', 3)).toBe(true);
		expect(hasSavedText('user-1', 'text', 4)).toBe(false);
		expect(hasSavedText('user-2', 'text', 3)).toBe(false);
	});

	it('discards cache reads and writes that outlive the session', async () => {
		setOfflineSessionUser('user-1');
		const client = new QueryClient();
		client.setQueryData(['feeds'], ['first']);
		await persistQueryClient(client, 'user-1');
		const restored = new QueryClient();
		const restoring = restoreQueryClient(restored, 'user-1');
		client.setQueryData(['feeds'], ['stale write']);
		const writing = persistQueryClient(client, 'user-1');
		setOfflineSessionUser(null);
		setOfflineSessionUser('user-1');
		await writing;
		expect(await restoring).toBe(false);
		expect(restored.getQueryData(['feeds'])).toBeUndefined();
		expect(await restoreQueryClient(restored, 'user-1')).toBe(true);
		expect(restored.getQueryData(['feeds'])).toEqual(['first']);
	});

	it('merges independent tab snapshots without crossing account boundaries', async () => {
		setOfflineSessionUser('user-1');
		const firstTab = new QueryClient();
		firstTab.setQueryData(['articles', 'feed-1'], [{ id: 'article-1' }]);
		await persistQueryClient(firstTab, 'user-1');
		const secondTab = new QueryClient();
		secondTab.setQueryData(['feeds'], [{ id: 'feed-1' }]);
		await persistQueryClient(secondTab, 'user-1');

		const restored = new QueryClient();
		expect(await restoreQueryClient(restored, 'user-1')).toBe(true);
		expect(restored.getQueryData(['articles', 'feed-1'])).toEqual([{ id: 'article-1' }]);
		expect(restored.getQueryData(['feeds'])).toEqual([{ id: 'feed-1' }]);
		const otherAccount = new QueryClient();
		expect(await restoreQueryClient(otherAccount, 'user-2')).toBe(false);
		expect(otherAccount.getQueryCache().getAll()).toHaveLength(0);
	});

	it('keeps offline snapshot article availability aligned with restore bounds for unbounded caches', async () => {
		setOfflineSessionUser('user-1');
		const now = Date.now();
		const queries = Array.from({ length: 601 }, (_, index) => ({
			queryKey: ['article', `article-${index}`],
			queryHash: JSON.stringify(['article', `article-${index}`]),
			state: {
				status: 'success',
				data: { id: `article-${index}`, contentHtml: `<p>Body ${index}</p>` },
				dataUpdatedAt: now - (601 - index) * 1000,
			},
		}));
		// Seed a pre-fix unbounded v2 cache record directly into IndexedDB.
		await new Promise<void>((resolve, reject) => {
			const open = indexedDB.open(DATABASE_NAME, 3);
			open.onupgradeneeded = () => {
				if (!open.result.objectStoreNames.contains('state')) {
					open.result.createObjectStore('state');
				}
			};
			open.onsuccess = () => {
				const db = open.result;
				const tx = db.transaction('state', 'readwrite');
				tx.objectStore('state').put(
					{
						schemaVersion: 2,
						ownerId: 'user-1',
						namespace: window.location.origin,
						persistedAt: now,
						state: { mutations: [], queries },
					},
					`${window.location.origin}:query-cache:user-1:v2`,
				);
				tx.oncomplete = () => {
					db.close();
					resolve();
				};
				tx.onerror = () => {
					db.close();
					reject(tx.error);
				};
			};
			open.onerror = () => reject(open.error);
		});

		const snapshot = await readOfflineSnapshot('user-1');
		expect(snapshot.articleIds.size).toBe(600);
		expect(snapshot.articleIds.has('article-0')).toBe(false);
		expect(snapshot.articleIds.has('article-600')).toBe(true);

		const restored = new QueryClient();
		await restoreOfflineArticle(restored, 'article-0');
		expect(restored.getQueryData(['article', 'article-0'])).toBeUndefined();
		await restoreOfflineArticle(restored, 'article-600');
		expect(restored.getQueryData(['article', 'article-600'])).toBeDefined();
	});
});
