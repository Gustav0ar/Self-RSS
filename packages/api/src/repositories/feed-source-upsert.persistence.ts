import { and, eq, inArray } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { feedOrigins, feedSources } from '../db/schema.js';
import { getFastSqliteClient } from '../db/sqlite-fast.js';

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
type OriginRow = typeof feedOrigins.$inferSelect;
type SourceRow = typeof feedSources.$inferSelect;
type OriginInsert = typeof feedOrigins.$inferInsert;
type SourceInsert = typeof feedSources.$inferInsert;

const EXISTING_SOURCE_WITH_ORIGIN_SQL = `
	SELECT
		s.id AS s_id, s.normalized_url AS s_normalizedUrl, s.requested_url AS s_requestedUrl,
		s.resolved_url AS s_resolvedUrl, s.origin_id AS s_originId, s.title AS s_title,
		s.site_url AS s_siteUrl, s.description AS s_description, s.language AS s_language,
		s.image_url AS s_imageUrl, s.etag AS s_etag, s.last_modified AS s_lastModified,
		s.last_http_status AS s_lastHttpStatus, s.last_fetch_at AS s_lastFetchAt,
		s.last_unconditional_fetch_at AS s_lastUnconditionalFetchAt,
		s.last_success_at AS s_lastSuccessAt, s.last_change_at AS s_lastChangeAt,
		s.next_fetch_at AS s_nextFetchAt, s.min_interval_seconds AS s_minIntervalSeconds,
		s.consecutive_failure_count AS s_consecutiveFailureCount,
		s.consecutive_unchanged_count AS s_consecutiveUnchangedCount,
		s.backoff_until AS s_backoffUntil, s.circuit_state AS s_circuitState,
		s.circuit_opened_at AS s_circuitOpenedAt, s.parser_version AS s_parserVersion,
		s.raw_body_hash AS s_rawBodyHash, s.normalized_payload_hash AS s_normalizedPayloadHash,
		s.publisher_hints AS s_publisherHints, s.state AS s_state,
		s.last_error_code AS s_lastErrorCode, s.last_error_details AS s_lastErrorDetails,
		s.created_at AS s_createdAt, s.updated_at AS s_updatedAt,
		o.id AS o_id, o.scheme AS o_scheme, o.host AS o_host, o.port AS o_port,
		o.last_request_at AS o_lastRequestAt, o.next_allowed_request_at AS o_nextAllowedRequestAt,
		o.retry_after_until AS o_retryAfterUntil, o.blocked_until AS o_blockedUntil,
		o.block_reason AS o_blockReason, o.circuit_state AS o_circuitState,
		o.circuit_opened_at AS o_circuitOpenedAt,
		o.consecutive_failure_count AS o_consecutiveFailureCount,
		o.last_failure_at AS o_lastFailureAt, o.last_success_at AS o_lastSuccessAt,
		o.created_at AS o_createdAt, o.updated_at AS o_updatedAt
	FROM feed_sources s
	INNER JOIN feed_origins o ON o.id = s.origin_id
	WHERE s.normalized_url = ?
	LIMIT 1
`;

const EXISTING_SOURCES_BATCH_SQL = `
	SELECT
		s.id AS s_id, s.normalized_url AS s_normalizedUrl, s.requested_url AS s_requestedUrl,
		s.resolved_url AS s_resolvedUrl, s.origin_id AS s_originId, s.title AS s_title,
		s.site_url AS s_siteUrl, s.description AS s_description, s.language AS s_language,
		s.image_url AS s_imageUrl, s.etag AS s_etag, s.last_modified AS s_lastModified,
		s.last_http_status AS s_lastHttpStatus, s.last_fetch_at AS s_lastFetchAt,
		s.last_unconditional_fetch_at AS s_lastUnconditionalFetchAt,
		s.last_success_at AS s_lastSuccessAt, s.last_change_at AS s_lastChangeAt,
		s.next_fetch_at AS s_nextFetchAt, s.min_interval_seconds AS s_minIntervalSeconds,
		s.consecutive_failure_count AS s_consecutiveFailureCount,
		s.consecutive_unchanged_count AS s_consecutiveUnchangedCount,
		s.backoff_until AS s_backoffUntil, s.circuit_state AS s_circuitState,
		s.circuit_opened_at AS s_circuitOpenedAt, s.parser_version AS s_parserVersion,
		s.raw_body_hash AS s_rawBodyHash, s.normalized_payload_hash AS s_normalizedPayloadHash,
		s.publisher_hints AS s_publisherHints, s.state AS s_state,
		s.last_error_code AS s_lastErrorCode, s.last_error_details AS s_lastErrorDetails,
		s.created_at AS s_createdAt, s.updated_at AS s_updatedAt,
		o.id AS o_id, o.scheme AS o_scheme, o.host AS o_host, o.port AS o_port,
		o.last_request_at AS o_lastRequestAt, o.next_allowed_request_at AS o_nextAllowedRequestAt,
		o.retry_after_until AS o_retryAfterUntil, o.blocked_until AS o_blockedUntil,
		o.block_reason AS o_blockReason, o.circuit_state AS o_circuitState,
		o.circuit_opened_at AS o_circuitOpenedAt,
		o.consecutive_failure_count AS o_consecutiveFailureCount,
		o.last_failure_at AS o_lastFailureAt, o.last_success_at AS o_lastSuccessAt,
		o.created_at AS o_createdAt, o.updated_at AS o_updatedAt
	FROM feed_sources s
	INNER JOIN feed_origins o ON o.id = s.origin_id
	WHERE s.normalized_url IN (SELECT value FROM json_each(?))
`;

const toDate = (v: number | null): Date | null => (v == null ? null : new Date(v * 1000));

function hydrateJoinedOriginAndSource(row: Record<string, unknown>): {
	origin: OriginRow;
	source: SourceRow;
} {
	const origin: OriginRow = {
		id: row.o_id as string,
		scheme: row.o_scheme as string,
		host: row.o_host as string,
		port: row.o_port as number,
		lastRequestAt: toDate(row.o_lastRequestAt as number | null),
		nextAllowedRequestAt: toDate(row.o_nextAllowedRequestAt as number | null),
		retryAfterUntil: toDate(row.o_retryAfterUntil as number | null),
		blockedUntil: toDate(row.o_blockedUntil as number | null),
		blockReason: row.o_blockReason as string | null,
		circuitState: row.o_circuitState as string,
		circuitOpenedAt: toDate(row.o_circuitOpenedAt as number | null),
		consecutiveFailureCount: row.o_consecutiveFailureCount as number,
		lastFailureAt: toDate(row.o_lastFailureAt as number | null),
		lastSuccessAt: toDate(row.o_lastSuccessAt as number | null),
		createdAt: new Date((row.o_createdAt as number) * 1000),
		updatedAt: new Date((row.o_updatedAt as number) * 1000),
	};
	const source: SourceRow = {
		id: row.s_id as string,
		normalizedUrl: row.s_normalizedUrl as string,
		requestedUrl: row.s_requestedUrl as string,
		resolvedUrl: row.s_resolvedUrl as string | null,
		originId: row.s_originId as string,
		title: row.s_title as string | null,
		siteUrl: row.s_siteUrl as string | null,
		description: row.s_description as string | null,
		language: row.s_language as string | null,
		imageUrl: row.s_imageUrl as string | null,
		etag: row.s_etag as string | null,
		lastModified: row.s_lastModified as string | null,
		lastHttpStatus: row.s_lastHttpStatus as number | null,
		lastFetchAt: toDate(row.s_lastFetchAt as number | null),
		lastUnconditionalFetchAt: toDate(row.s_lastUnconditionalFetchAt as number | null),
		lastSuccessAt: toDate(row.s_lastSuccessAt as number | null),
		lastChangeAt: toDate(row.s_lastChangeAt as number | null),
		nextFetchAt: new Date((row.s_nextFetchAt as number) * 1000),
		minIntervalSeconds: row.s_minIntervalSeconds as number,
		consecutiveFailureCount: row.s_consecutiveFailureCount as number,
		consecutiveUnchangedCount: row.s_consecutiveUnchangedCount as number,
		backoffUntil: toDate(row.s_backoffUntil as number | null),
		circuitState: row.s_circuitState as string,
		circuitOpenedAt: toDate(row.s_circuitOpenedAt as number | null),
		parserVersion: row.s_parserVersion as string | null,
		rawBodyHash: row.s_rawBodyHash as string | null,
		normalizedPayloadHash: row.s_normalizedPayloadHash as string | null,
		publisherHints:
			typeof row.s_publisherHints === 'string'
				? (JSON.parse(row.s_publisherHints) as Record<string, unknown>)
				: null,
		state: row.s_state as string,
		lastErrorCode: row.s_lastErrorCode as string | null,
		lastErrorDetails: row.s_lastErrorDetails as string | null,
		createdAt: new Date((row.s_createdAt as number) * 1000),
		updatedAt: new Date((row.s_updatedAt as number) * 1000),
	};
	return { origin, source };
}

function readExistingMatchingSourceAndOrigin(
	db: Database,
	originData: Pick<OriginInsert, 'scheme' | 'host' | 'port'>,
	sourceData: Omit<SourceInsert, 'originId'>,
	minIntervalSeconds: number,
): { origin: OriginRow; source: SourceRow } | null {
	const sqlite = getFastSqliteClient(db);
	if (!sqlite) return null;
	const row = sqlite.query(EXISTING_SOURCE_WITH_ORIGIN_SQL).get(sourceData.normalizedUrl) as Record<
		string,
		unknown
	> | null;
	if (!row) return null;
	if (
		row.o_scheme !== originData.scheme ||
		row.o_host !== originData.host ||
		row.o_port !== originData.port ||
		row.s_requestedUrl !== sourceData.requestedUrl ||
		row.s_minIntervalSeconds !== minIntervalSeconds ||
		(sourceData.resolvedUrl !== undefined && row.s_resolvedUrl !== sourceData.resolvedUrl)
	) {
		return null;
	}
	return hydrateJoinedOriginAndSource(row);
}

/**
 * Atomically ensures an origin and source in one SQLite transaction.
 * Fast-paths existing unchanged sources via a single indexed join read so
 * repeated registrations (e.g. OPML imports) avoid write locks and WAL commits.
 * Both write paths reserve the writer before reading origins. A concurrent worker
 * commit would otherwise prevent SQLite from upgrading the read snapshot.
 */
export function upsertOriginAndSourceInTx(
	db: Database,
	originData: Pick<OriginInsert, 'id' | 'scheme' | 'host' | 'port'>,
	sourceData: Omit<SourceInsert, 'originId'>,
) {
	const minIntervalSeconds = Math.max(900, sourceData.minIntervalSeconds ?? 900);
	const cached = readExistingMatchingSourceAndOrigin(
		db,
		originData,
		sourceData,
		minIntervalSeconds,
	);
	if (cached) return cached;

	const now = new Date();
	const originId = originData.id ?? crypto.randomUUID();
	const sourceId = sourceData.id ?? crypto.randomUUID();
	const upsert = (tx: Transaction) => {
		let origin = tx
			.select()
			.from(feedOrigins)
			.where(
				and(
					eq(feedOrigins.scheme, originData.scheme),
					eq(feedOrigins.host, originData.host),
					eq(feedOrigins.port, originData.port),
				),
			)
			.get();
		if (!origin) {
			origin = tx
				.insert(feedOrigins)
				.values({ ...originData, id: originId, updatedAt: now })
				.onConflictDoUpdate({
					target: [feedOrigins.scheme, feedOrigins.host, feedOrigins.port],
					set: { updatedAt: now },
				})
				.returning()
				.get();
		}
		const source = tx
			.insert(feedSources)
			.values({ ...sourceData, id: sourceId, originId: origin!.id, minIntervalSeconds })
			.onConflictDoUpdate({
				target: feedSources.normalizedUrl,
				set: {
					requestedUrl: sourceData.requestedUrl,
					resolvedUrl: sourceData.resolvedUrl,
					originId: origin!.id,
					minIntervalSeconds,
					updatedAt: now,
				},
			})
			.returning()
			.get();
		return { origin: origin!, source: source! };
	};
	return db.transaction(upsert, { behavior: 'immediate' });
}

/** Batch ensures many origins and sources inside one SQLite transaction (e.g. OPML import). */
export function upsertOriginsAndSourcesBatchInTx(
	db: Database,
	entries: Array<{
		scheme: string;
		host: string;
		port: number;
		normalizedUrl: string;
	}>,
) {
	if (entries.length === 0) return [];
	// Read-only fast path: if all requested URLs already exist with matching origins, skip write locks.
	const sqlite = getFastSqliteClient(db);
	if (sqlite) {
		const uniqueUrls = [...new Set(entries.map((entry) => entry.normalizedUrl))];
		const rows = sqlite.query(EXISTING_SOURCES_BATCH_SQL).all(JSON.stringify(uniqueUrls)) as Record<
			string,
			unknown
		>[];
		if (rows.length === uniqueUrls.length) {
			const byUrl = new Map<string, Record<string, unknown>>();
			for (let i = 0; i < rows.length; i += 1) {
				const r = rows[i]!;
				byUrl.set(r.s_normalizedUrl as string, r);
			}
			let allMatch = true;
			for (let i = 0; i < entries.length; i += 1) {
				const entry = entries[i]!;
				const r = byUrl.get(entry.normalizedUrl);
				if (
					!r ||
					r.o_scheme !== entry.scheme ||
					r.o_host !== entry.host ||
					r.o_port !== entry.port ||
					r.s_requestedUrl !== entry.normalizedUrl ||
					r.s_minIntervalSeconds !== 900
				) {
					allMatch = false;
					break;
				}
			}
			if (allMatch) {
				const hydratedByUrl = new Map<string, { origin: OriginRow; source: SourceRow }>();
				return entries.map((entry) => {
					let pair = hydratedByUrl.get(entry.normalizedUrl);
					if (!pair) {
						pair = hydrateJoinedOriginAndSource(byUrl.get(entry.normalizedUrl)!);
						hydratedByUrl.set(entry.normalizedUrl, pair);
					}
					return pair;
				});
			}
		}
	}
	const now = new Date();
	const upsert = (tx: Transaction) => {
		const originCache = new Map<string, typeof feedOrigins.$inferSelect>();
		const uniqueHosts = [...new Set(entries.map((entry) => entry.host))];
		const existingOrigins = tx
			.select()
			.from(feedOrigins)
			.where(inArray(feedOrigins.host, uniqueHosts))
			.all();
		for (const origin of existingOrigins) {
			originCache.set(`${origin.scheme}://${origin.host}:${origin.port}`, origin);
		}

		const missingOrigins: Array<typeof feedOrigins.$inferInsert> = [];
		for (const entry of entries) {
			const originKey = `${entry.scheme}://${entry.host}:${entry.port}`;
			if (!originCache.has(originKey)) {
				const placeholder = {
					id: crypto.randomUUID(),
					scheme: entry.scheme,
					host: entry.host,
					port: entry.port,
					updatedAt: now,
				};
				missingOrigins.push(placeholder);
				originCache.set(originKey, placeholder as typeof feedOrigins.$inferSelect);
			}
		}
		if (missingOrigins.length > 0) {
			const insertedOrigins = tx
				.insert(feedOrigins)
				.values(missingOrigins)
				.onConflictDoNothing()
				.returning()
				.all();
			for (const origin of insertedOrigins) {
				originCache.set(`${origin.scheme}://${origin.host}:${origin.port}`, origin);
			}
		}

		const uniqueUrls = [...new Set(entries.map((entry) => entry.normalizedUrl))];
		const existingSources = tx
			.select()
			.from(feedSources)
			.where(inArray(feedSources.normalizedUrl, uniqueUrls))
			.all();
		const sourceByUrl = new Map<string, typeof feedSources.$inferSelect>();
		for (const source of existingSources) {
			sourceByUrl.set(source.normalizedUrl, source);
		}

		const missingSources: Array<typeof feedSources.$inferInsert> = [];
		const queuedUrls = new Set<string>();
		for (const entry of entries) {
			if (sourceByUrl.has(entry.normalizedUrl) || queuedUrls.has(entry.normalizedUrl)) continue;
			queuedUrls.add(entry.normalizedUrl);
			const origin = originCache.get(`${entry.scheme}://${entry.host}:${entry.port}`)!;
			missingSources.push({
				id: crypto.randomUUID(),
				normalizedUrl: entry.normalizedUrl,
				requestedUrl: entry.normalizedUrl,
				originId: origin.id,
				nextFetchAt: now,
				minIntervalSeconds: 900,
			});
		}
		if (missingSources.length > 0) {
			const insertedSources = tx
				.insert(feedSources)
				.values(missingSources)
				.onConflictDoNothing()
				.returning()
				.all();
			for (const source of insertedSources) {
				sourceByUrl.set(source.normalizedUrl, source);
			}
		}

		const results: Array<{
			origin: typeof feedOrigins.$inferSelect;
			source: typeof feedSources.$inferSelect;
		}> = [];
		for (const entry of entries) {
			const origin = originCache.get(`${entry.scheme}://${entry.host}:${entry.port}`)!;
			let source = sourceByUrl.get(entry.normalizedUrl);
			if (
				!source ||
				source.originId !== origin.id ||
				source.requestedUrl !== entry.normalizedUrl ||
				source.minIntervalSeconds !== 900
			) {
				source = tx
					.insert(feedSources)
					.values({
						id: crypto.randomUUID(),
						normalizedUrl: entry.normalizedUrl,
						requestedUrl: entry.normalizedUrl,
						originId: origin.id,
						nextFetchAt: now,
						minIntervalSeconds: 900,
					})
					.onConflictDoUpdate({
						target: feedSources.normalizedUrl,
						set: {
							requestedUrl: entry.normalizedUrl,
							originId: origin.id,
							minIntervalSeconds: 900,
							updatedAt: now,
						},
					})
					.returning()
					.get()!;
				sourceByUrl.set(entry.normalizedUrl, source);
			}
			results.push({ origin, source });
		}
		return results;
	};
	return db.transaction(upsert, { behavior: 'immediate' });
}
