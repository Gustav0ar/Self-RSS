import { gzipSync } from 'node:zlib';
import type { Context, Next } from 'hono';

const MIN_COMPRESS_BYTES = 1024;
const COMPRESSIBLE_CONTENT_TYPE =
	/^(?:text\/|application\/(?:json|javascript|xml|xhtml\+xml|rss\+xml|atom\+xml)|image\/svg\+xml)/i;

function compressGzip(data: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
	if (typeof Bun !== 'undefined' && typeof Bun.gzipSync === 'function') {
		return Bun.gzipSync(data, { level: 2 });
	}
	const buf = gzipSync(data, { level: 2 });
	const out = new Uint8Array(buf.byteLength);
	out.set(buf);
	return out;
}

export function shouldCompressRequest(c: Context): boolean {
	if (c.req.path.startsWith('/api/v1/events/')) {
		return false;
	}
	return Boolean(c.req.header('Accept-Encoding')?.includes('gzip'));
}

export async function compressResponseIfEligible(c: Context): Promise<void> {
	const res = c.res;
	if (
		!res.body ||
		res.status < 200 ||
		res.status === 204 ||
		res.status === 304 ||
		res.headers.has('Content-Encoding')
	) {
		return;
	}
	const contentType = res.headers.get('Content-Type');
	if (!contentType || !COMPRESSIBLE_CONTENT_TYPE.test(contentType)) {
		return;
	}
	const contentLength = res.headers.get('Content-Length');
	if (contentLength && Number.parseInt(contentLength, 10) < MIN_COMPRESS_BYTES) {
		return;
	}

	const rawBuffer = await res.arrayBuffer();
	if (rawBuffer.byteLength < MIN_COMPRESS_BYTES) {
		c.res = new Response(rawBuffer, {
			status: res.status,
			statusText: res.statusText,
			headers: res.headers,
		});
		return;
	}

	const compressed = compressGzip(new Uint8Array(rawBuffer));
	const headers = new Headers(res.headers);
	headers.set('Content-Encoding', 'gzip');
	headers.set('Content-Length', String(compressed.byteLength));
	const existingVary = headers.get('Vary');
	if (!existingVary) {
		headers.set('Vary', 'Accept-Encoding');
	} else if (!existingVary.toLowerCase().includes('accept-encoding')) {
		headers.set('Vary', `${existingVary}, Accept-Encoding`);
	}

	c.res = new Response(compressed, {
		status: res.status,
		statusText: res.statusText,
		headers,
	});
}

/**
 * Synchronous gzip response compression backed by Bun's native zlib binding
 * (falling back to node:zlib). Skips SSE streams, small payloads, and requests
 * that do not advertise gzip support without allocating a Web CompressionStream.
 */
export async function fastCompressMiddleware(c: Context, next: Next): Promise<void> {
	if (!shouldCompressRequest(c)) {
		await next();
		return;
	}

	await next();
	await compressResponseIfEligible(c);
}
