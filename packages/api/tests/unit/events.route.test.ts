import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEventRoutes } from '../../src/routes/events.js';
import { sseRegistry } from '../../src/utils/sse-registry.js';

describe('event routes', () => {
	afterEach(() => {
		sseRegistry.forceClose();
	});

	it('unregisters the SSE connection when read-state subscription setup fails', async () => {
		const realtimeService = {
			subscribeToEvents: vi.fn(async () => {
				throw new Error('redis subscriber unavailable');
			}),
		};
		const app = new Hono();
		app.route('/events', createEventRoutes(realtimeService as never));

		const response = await app.request('/events/read-state');
		const body = await response.text();

		expect(realtimeService.subscribeToEvents).toHaveBeenCalledTimes(1);
		expect(sseRegistry.count).toBe(0);
		expect(body).toContain('event: read-state.error');
		expect(body).not.toContain('redis subscriber unavailable');
	});

	it('skips subscribing and unregisters immediately when the request signal is already aborted', async () => {
		const realtimeService = {
			subscribeToEvents: vi.fn(async () => vi.fn()),
		};
		const app = new Hono();
		app.route('/events', createEventRoutes(realtimeService as never));

		const controller = new AbortController();
		controller.abort();
		const response = await app.request(
			new Request('http://localhost/events/stream', { signal: controller.signal }),
		);
		await response.text();

		expect(realtimeService.subscribeToEvents).not.toHaveBeenCalled();
		expect(sseRegistry.count).toBe(0);
	});
});
