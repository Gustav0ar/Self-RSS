import type { DehydratedState } from '@tanstack/react-query';

const MAX_CACHE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PERSISTED_QUERIES = 600;
const MAX_PERSISTED_BYTES = 10 * 1024 * 1024;
const textEncoder = new TextEncoder();

const NON_TEXT_BLOCK_REGEX = /<(script|style|iframe|video|audio|object)\b[^>]*>[\s\S]*?<\/\1>/gi;
const HTML_COMMENT_REGEX = /<!--[\s\S]*?-->/g;
const HTML_TAG_REGEX = /<[^>]*>/g;
const NBSP_ENTITY_REGEX = /&nbsp;|&#160;|&#xa0;/gi;
const NON_WHITESPACE_REGEX = /\S/;

const readableHtmlCache = new Map<string, boolean>();
const MAX_READABLE_CACHE_ENTRIES = 1_000;
const queryByteSizeCache = new WeakMap<object, { updatedAt: number; bytes: number }>();

export const PERSISTED_QUERY_ROOTS = new Set([
	'article',
	'articles',
	'categories',
	'feeds',
	'preferences',
	'search',
	'stats',
]);

export interface PersistedQueryCache {
	schemaVersion: number;
	ownerId: string;
	namespace: string;
	persistedAt: number;
	/** Set when the stored snapshot has already passed count and byte bounds. */
	bounded?: boolean;
	state: DehydratedState;
}

export function shouldPersistQuery(queryKey: readonly unknown[]) {
	return typeof queryKey[0] === 'string' && PERSISTED_QUERY_ROOTS.has(queryKey[0]);
}

function byteSize(query: DehydratedState['queries'][number]): number {
	const data = query.state.data;
	if (data && typeof data === 'object') {
		const cached = queryByteSizeCache.get(data);
		if (cached && cached.updatedAt === query.state.dataUpdatedAt) {
			return cached.bytes;
		}
		const bytes = textEncoder.encode(JSON.stringify(query)).byteLength;
		queryByteSizeCache.set(data, { updatedAt: query.state.dataUpdatedAt, bytes });
		return bytes;
	}
	return textEncoder.encode(JSON.stringify(query)).byteLength;
}

/** Return non-expired persisted queries without re-serializing payloads to measure bytes. */
export function freshQueries(state: DehydratedState): DehydratedState['queries'] {
	const cutoff = Date.now() - MAX_CACHE_AGE_MS;
	return state.queries.filter((query) => query.state.dataUpdatedAt >= cutoff);
}

/**
 * Select the exact restorable query set for both status reporting and hydration.
 * Records marked `bounded` already passed count and byte caps at write time, so
 * they only need the cheap age filter. Older/unbounded records run `boundedState`.
 */
export function selectableQueries(cache: PersistedQueryCache): DehydratedState['queries'] {
	return cache.bounded === true ? freshQueries(cache.state) : boundedState(cache.state).queries;
}

export function boundedState(state: DehydratedState): DehydratedState {
	const cutoff = Date.now() - MAX_CACHE_AGE_MS;
	const candidates = state.queries
		.filter((query) => query.state.dataUpdatedAt >= cutoff)
		.sort((left, right) => right.state.dataUpdatedAt - left.state.dataUpdatedAt)
		.slice(0, MAX_PERSISTED_QUERIES);
	const queries: DehydratedState['queries'] = [];
	let bytes = 0;
	for (const query of candidates) {
		const queryBytes = byteSize(query);
		if (queryBytes > MAX_PERSISTED_BYTES || bytes + queryBytes > MAX_PERSISTED_BYTES) continue;
		queries.push(query);
		bytes += queryBytes;
	}
	return { mutations: [], queries };
}

export function mergeQuerySnapshots(
	previous: PersistedQueryCache | null,
	current: DehydratedState,
) {
	const newestByHash = new Map(previous?.state.queries.map((query) => [query.queryHash, query]));
	for (const query of current.queries) {
		const existing = newestByHash.get(query.queryHash);
		if (!existing || query.state.dataUpdatedAt >= existing.state.dataUpdatedAt) {
			newestByHash.set(query.queryHash, query);
		}
	}
	return boundedState({ mutations: [], queries: [...newestByHash.values()] });
}

export function cachedArticleIds(queries: DehydratedState['queries']) {
	const ids = new Set<string>();
	for (const query of queries) {
		const [root, id] = query.queryKey;
		const data: unknown = query.state.data;
		if (
			root === 'article' &&
			typeof id === 'string' &&
			data &&
			typeof data === 'object' &&
			'id' in data &&
			data.id === id &&
			'contentHtml' in data &&
			typeof data.contentHtml === 'string' &&
			hasReadableHtml(data.contentHtml)
		)
			ids.add(id);
	}
	return ids;
}

/**
 * Inert, zero-DOM check for whether an HTML string contains non-whitespace prose
 * outside `<script>`, `<style>`, `<iframe>`, `<video>`, `<audio>`, and `<object>`.
 */
function hasReadableHtml(html: string): boolean {
	if (!html) return false;
	const cached = readableHtmlCache.get(html);
	if (cached !== undefined) return cached;

	let readable: boolean;
	if (!html.includes('<')) {
		readable = NON_WHITESPACE_REGEX.test(html.replace(NBSP_ENTITY_REGEX, ' '));
	} else {
		const stripped = html
			.replace(HTML_COMMENT_REGEX, ' ')
			.replace(NON_TEXT_BLOCK_REGEX, ' ')
			.replace(HTML_TAG_REGEX, ' ')
			.replace(NBSP_ENTITY_REGEX, ' ');
		readable = NON_WHITESPACE_REGEX.test(stripped);
	}

	if (readableHtmlCache.size >= MAX_READABLE_CACHE_ENTRIES) {
		readableHtmlCache.clear();
	}
	readableHtmlCache.set(html, readable);
	return readable;
}

export function isPersistedQueryCache(
	value: unknown,
	ownerId: string,
	origin: string,
	schemaVersion: number,
): value is PersistedQueryCache {
	if (!value || typeof value !== 'object') return false;
	const candidate = value as Partial<PersistedQueryCache>;
	return (
		candidate.schemaVersion === schemaVersion &&
		candidate.ownerId === ownerId &&
		candidate.namespace === origin &&
		typeof candidate.persistedAt === 'number' &&
		!!candidate.state &&
		Array.isArray(candidate.state.queries)
	);
}
