import { and, eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { feedOrigins, feedSources } from '../db/schema.js';

type OriginInsert = typeof feedOrigins.$inferInsert;
type SourceInsert = typeof feedSources.$inferInsert;

/** Atomically ensures an origin and source in one SQLite transaction, skipping origin write on hit. */
export function upsertOriginAndSourceInTx(
	db: Database,
	originData: Pick<OriginInsert, 'id' | 'scheme' | 'host' | 'port'>,
	sourceData: Omit<SourceInsert, 'originId'>,
) {
	const now = new Date();
	return db.transaction((tx) => {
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
				.values({ ...originData, updatedAt: now })
				.onConflictDoUpdate({
					target: [feedOrigins.scheme, feedOrigins.host, feedOrigins.port],
					set: { updatedAt: now },
				})
				.returning()
				.get();
		}
		const minIntervalSeconds = Math.max(900, sourceData.minIntervalSeconds ?? 900);
		const source = tx
			.insert(feedSources)
			.values({ ...sourceData, originId: origin!.id, minIntervalSeconds })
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
	});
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
	const now = new Date();
	return db.transaction((tx) => {
		const originCache = new Map<string, typeof feedOrigins.$inferSelect>();
		const results: Array<{
			origin: typeof feedOrigins.$inferSelect;
			source: typeof feedSources.$inferSelect;
		}> = [];
		for (const entry of entries) {
			const originKey = `${entry.scheme}://${entry.host}:${entry.port}`;
			let origin = originCache.get(originKey);
			if (!origin) {
				origin = tx
					.select()
					.from(feedOrigins)
					.where(
						and(
							eq(feedOrigins.scheme, entry.scheme),
							eq(feedOrigins.host, entry.host),
							eq(feedOrigins.port, entry.port),
						),
					)
					.get();
				if (!origin) {
					origin = tx
						.insert(feedOrigins)
						.values({
							id: crypto.randomUUID(),
							scheme: entry.scheme,
							host: entry.host,
							port: entry.port,
							updatedAt: now,
						})
						.onConflictDoUpdate({
							target: [feedOrigins.scheme, feedOrigins.host, feedOrigins.port],
							set: { updatedAt: now },
						})
						.returning()
						.get();
				}
				originCache.set(originKey, origin!);
			}
			const source = tx
				.insert(feedSources)
				.values({
					id: crypto.randomUUID(),
					normalizedUrl: entry.normalizedUrl,
					requestedUrl: entry.normalizedUrl,
					originId: origin!.id,
					nextFetchAt: now,
					minIntervalSeconds: 900,
				})
				.onConflictDoUpdate({
					target: feedSources.normalizedUrl,
					set: {
						requestedUrl: entry.normalizedUrl,
						originId: origin!.id,
						minIntervalSeconds: 900,
						updatedAt: now,
					},
				})
				.returning()
				.get();
			results.push({ origin: origin!, source: source! });
		}
		return results;
	});
}
