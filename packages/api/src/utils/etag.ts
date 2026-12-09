import { createHash } from 'node:crypto';
import type { Context } from 'hono';

function hashBody(body: string): string {
	if (typeof Bun !== 'undefined' && typeof Bun.hash?.wyhash === 'function') {
		return Bun.hash.wyhash(body).toString(36);
	}
	return createHash('sha1').update(body).digest('base64url');
}

/** Serialize a JSON response with a weak ETag and return 304 when If-None-Match matches. */
export function jsonWithEtag<T>(c: Context, payload: T) {
	const body = JSON.stringify(payload);
	const etag = `W/"${hashBody(body)}"`;
	if (c.req.header('If-None-Match') === etag) {
		return c.body(null, 304, { ETag: etag, 'Cache-Control': 'private, no-cache' });
	}
	return c.body(body, 200, {
		'Content-Type': 'application/json; charset=UTF-8',
		ETag: etag,
		'Cache-Control': 'private, no-cache',
	});
}
