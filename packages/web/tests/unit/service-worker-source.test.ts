import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { SERVICE_WORKER_URL } from '../../src/lib/service-worker';
import { createServiceWorkerSource } from '../../vite.config';

describe('production service worker source', () => {
	it('versions the registration URL when its response policy changes', () => {
		expect(SERVICE_WORKER_URL).toBe('/sw.js?policy=external-media-connect-v1');
	});

	it('keeps a complete shell online and offline while a newer release is installing', async () => {
		const source = createServiceWorkerSource('one', {
			'/index.html': 'sha256-index',
			'/assets/one.js': 'sha256-one',
		});
		const fetch = vi.fn().mockResolvedValue('two');
		const match = vi.fn(async (key: string | Request) =>
			key === '/index.html' ? '<script src="/assets/one.js">' : 'first release script',
		);
		const addAll = vi.fn<(requests: Request[]) => Promise<void>>().mockResolvedValue(undefined);
		const open = vi.fn(async () => ({ match, addAll }));
		type InstallHandler = (event: { waitUntil: (operation: Promise<void>) => void }) => void;
		let handleInstall!: InstallHandler;
		let handleFetch: (event: {
			request: object;
			respondWith: (response: Promise<string>) => void;
		}) => void;
		const origin = 'https://reader.test';
		runInNewContext(source, {
			URL,
			Request,
			fetch,
			caches: { open },
			self: {
				location: { origin },
				addEventListener(...args: ['fetch', typeof handleFetch] | ['install', InstallHandler]) {
					if (args[0] === 'fetch') handleFetch = args[1];
					if (args[0] === 'install') handleInstall = args[1];
				},
			},
		});
		await new Promise<void>((waitUntil) => handleInstall({ waitUntil }));
		expect(addAll).toHaveBeenCalledWith([
			expect.objectContaining({
				url: `${origin}/index.html`,
				integrity: 'sha256-index',
				cache: 'reload',
			}),
			expect.objectContaining({
				url: `${origin}/assets/one.js`,
				integrity: 'sha256-one',
				cache: 'default',
			}),
		]);
		function load(path: string, mode: RequestMode) {
			return new Promise<string>((respondWith) =>
				handleFetch({ request: { url: origin + path, method: 'GET', mode }, respondWith }),
			);
		}
		expect(await load('/', 'navigate')).toContain('one.js');
		fetch.mockRejectedValue(new Error('offline'));
		expect(await load('/articles/abc', 'navigate')).toContain('one.js');
		expect(await load('/assets/one.js', 'cors')).toBe('first release script');
		expect(open).toHaveBeenCalledWith('self-feed-shell-v2-one');
		expect(fetch).not.toHaveBeenCalled();
	});

	it('activates a waiting release only for the sole ready window', async () => {
		type Event = { data: string; source: { id: string }; waitUntil: (work: Promise<void>) => void };
		let message!: (event: Event) => void;
		const skipWaiting = vi.fn();
		const windows = [{ id: 'first' }, { id: 'second' }];
		runInNewContext(createServiceWorkerSource('new', {}), {
			self: {
				skipWaiting,
				clients: { matchAll: async () => windows },
				addEventListener: (name: string, handler: typeof message) => {
					if (name === 'message') message = handler;
				},
			},
		});
		const ready = () =>
			new Promise<void>((resolve, reject) =>
				message({
					data: 'activate-ready',
					source: { id: 'first' },
					waitUntil: (work) => work.then(resolve, reject),
				}),
			);
		await ready();
		expect(skipWaiting).not.toHaveBeenCalled();
		windows.pop();
		await ready();
		expect(skipWaiting).toHaveBeenCalledTimes(1);
	});

	it('caps opaque media entries separately, guards response byte size, and refreshes LRU order', () => {
		const source = createServiceWorkerSource('test-version', { '/index.html': 'sha256-index' });

		expect(source).toContain('MAX_OPAQUE_MEDIA_ENTRIES = 30');
		expect(source).toContain('MAX_MEDIA_BYTES = 2 * 1024 * 1024');
		expect(source).toContain('touchMediaCache(');
		expect(source).toContain('pruneCache(opaqueCache, MAX_OPAQUE_MEDIA_ENTRIES)');
	});

	it('keeps E2E feed fixtures outside public/ so they are excluded from production builds', () => {
		expect(existsSync(resolve(import.meta.dirname, '../../public/test-feeds'))).toBe(false);
	});
});
