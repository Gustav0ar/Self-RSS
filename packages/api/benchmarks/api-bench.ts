import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import {
	type BenchmarkMetric,
	measureAsync,
	parseArg,
	printMetricTable,
	summarizeSamples,
	writeBenchmarkResult,
} from '../../../benchmarks/lib/stats.js';
import { startTestServices } from '../../../scripts/test-env.js';
import { createApp } from '../src/app.js';
import { createDeps } from '../src/config/deps.js';
import { clearEnvCache } from '../src/config/env.js';
import { closeDb, getDb, getRawDb } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';
import { CacheKeys, closeRedis, getRedis } from '../src/db/redis.js';
import {
	articleMedia,
	articleReads,
	articleSaves,
	articleStateMutations,
	articles,
	articleUserStates,
	categories,
	feedFetchSnapshots,
	feedOrigins,
	feedSources,
	feeds,
	syncRuns,
	userMetricsDaily,
} from '../src/db/schema.js';
import { parseNormalizedFeed } from '../src/services/normalized-feed-parser.js';
import { OpmlImportService } from '../src/services/opml-import.service.js';
import { createTokenUtils } from '../src/utils/tokens.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const migrationsFolder = resolve(rootDir, 'packages/api/drizzle');

const ARTICLE_COUNT_PRIMARY = 8000;
const ARTICLE_COUNT_SECONDARY = 2000;
const PRIMARY_FEED_COUNT = 60;
const SECONDARY_FEED_COUNT = 15;
const SYNC_RUN_COUNT = 4000;
const MUTATION_HISTORY_COUNT = 4000;
const REDIS_BACKGROUND_KEYS = 3000;

function gitSha(): string {
	try {
		return execSync('git rev-parse --short HEAD', { cwd: rootDir, encoding: 'utf8' }).trim();
	} catch {
		return 'unknown';
	}
}

function buildRealisticHtml(index: number): string {
	const topic = ['systems', 'performance', 'database', 'kernel', 'compiler', 'network'][index % 6];
	return `<article>
		<h1>Performance Deep Dive ${index}: ${topic} Architecture</h1>
		<p>In article ${index}, we benchmark ${topic} latency, memory locality, and streaming I/O across distributed RSS ingestion pipelines.</p>
		<figure><img src="/assets/charts/chart-${index % 40}.png" alt="Chart ${index}" width="800" height="450" /><figcaption>Latency distribution ${index}</figcaption></figure>
		<p>Detailed telemetry shows that indexing strategies, WAL checkpoints, and compact serialization dramatically impact tail latency under load. Search token perfbench${index % 250} and perfkeyword highlight common prefix queries.</p>
		<blockquote><p>Measure before optimizing, and verify every invariant after every change.</p></blockquote>
		<p>Additional paragraph with <a href="/posts/${index}/details">relative link</a> and <a href="https://example.com/ref/${index}">external reference</a> plus inline <code>SELECT id FROM articles</code> snippets and structured prose to match realistic 3KB-4KB feed payloads.</p>
		<ul><li>Batch lookups reduce query planner overhead</li><li>Prefix indexes accelerate FTS5 queries</li><li>Compression shrinks wire transfer size</li></ul>
		<p>${'Realistic article body copy discussing engineering trade-offs, cache invalidation, and durable sync workers. '.repeat(14)}</p>
	</article>`;
}

function buildRealisticText(index: number): string {
	const topic = ['systems', 'performance', 'database', 'kernel', 'compiler', 'network'][index % 6];
	return (
		`Performance Deep Dive ${index}: ${topic} Architecture. ` +
		`In article ${index}, we benchmark ${topic} latency, memory locality, and streaming I/O across distributed RSS ingestion pipelines. ` +
		`Search token perfbench${index % 250} and perfkeyword highlight common prefix queries. ` +
		'Realistic article body copy discussing engineering trade-offs, cache invalidation, and durable sync workers. '.repeat(
			14,
		)
	);
}

function buildRssXml(itemCount: number): string {
	const items: string[] = [];
	const baseMs = Date.UTC(2026, 10, 1, 12, 0, 0);
	for (let i = 0; i < itemCount; i += 1) {
		const pubDate = new Date(baseMs - i * 3600_000).toUTCString();
		const html = buildRealisticHtml(i);
		items.push(`<item>
			<guid isPermaLink="false">bench-rss-item-${i}</guid>
			<title>RSS Benchmark Article #${i}: Scaling Self-Hosted Readers</title>
			<link>https://feeds.example.com/posts/${i}</link>
			<author>bench-author@example.com (Benchmark Author ${i % 5})</author>
			<pubDate>${pubDate}</pubDate>
			<description><![CDATA[${html.slice(0, 500)}]]></description>
			<content:encoded><![CDATA[${html}]]></content:encoded>
			<media:content url="https://cdn.example.com/img/${i}.jpg" medium="image" type="image/jpeg" width="1200" height="630" />
		</item>`);
	}
	return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <title>Self-Feed Benchmark Feed</title>
    <link>https://feeds.example.com</link>
    <description>Realistic multi-item RSS feed for parser and sanitizer benchmarking</description>
    <language>en-us</language>
    ${items.join('\n')}
  </channel>
</rss>`;
}

function buildOpmlXml(feedCount: number, categoryCount: number): string {
	const outlines: string[] = [];
	for (let c = 0; c < categoryCount; c += 1) {
		const children: string[] = [];
		const perCat = Math.ceil(feedCount / categoryCount);
		for (let f = 0; f < perCat; f += 1) {
			const idx = c * perCat + f;
			if (idx >= feedCount) break;
			const host = `127.0.0.1:${8000 + (idx % 12)}`;
			children.push(
				`<outline type="rss" text="OPML Feed ${idx}" title="OPML Feed ${idx}" xmlUrl="https://${host}/feed-${idx}.xml" htmlUrl="https://${host}/" />`,
			);
		}
		outlines.push(
			`<outline text="OPML Category ${c}" title="OPML Category ${c}">${children.join('')}</outline>`,
		);
	}
	return `<?xml version="1.0" encoding="UTF-8"?><opml version="2.0"><head><title>Benchmark OPML</title></head><body>${outlines.join('')}</body></opml>`;
}

async function run() {
	const outPath = parseArg(process.argv, '--out');
	const label = parseArg(process.argv, '--label') ?? 'run';

	console.log(`[api-bench] Starting ephemeral Redis + SQLite environment (label=${label})...`);
	const services = await startTestServices('self-feed-bench');

	process.env.NODE_ENV = 'test';
	process.env.DATABASE_URL = services.databaseUrl;
	process.env.REDIS_URL = services.redisUrl;
	process.env.JWT_SECRET = services.env.JWT_SECRET;
	process.env.JWT_REFRESH_SECRET = services.env.JWT_REFRESH_SECRET;
	process.env.JWT_ACCESS_EXPIRES_IN = '15m';
	process.env.JWT_REFRESH_EXPIRES_IN = '7d';
	process.env.LOG_LEVEL = 'error';
	clearEnvCache();

	const db = getDb(services.databaseUrl);
	const redis = getRedis(services.redisUrl);

	try {
		applyMigrations(db, { migrationsFolder });

		const tokenUtils = createTokenUtils(
			services.env.JWT_SECRET!,
			services.env.JWT_REFRESH_SECRET!,
			'15m',
			'7d',
		);
		const deps = createDeps(db, redis, tokenUtils, {
			timeoutMs: 5000,
			maxContentLength: 5 * 1024 * 1024,
			concurrency: 5,
			allowPrivateHosts: true,
			pipelineMode: 'v2',
		});
		const app = createApp(deps, tokenUtils);

		const authedReq = (path: string, token: string, init: RequestInit = {}) =>
			app.request(path, {
				...init,
				headers: {
					Authorization: `Bearer ${token}`,
					'Content-Type': 'application/json',
					...(init.headers ?? {}),
				},
			});

		const regPrimary = await app.request('/api/v1/auth/register', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ email: 'bench-primary@example.com', password: 'password123' }),
		});
		const primaryAuth = (await regPrimary.json()) as {
			data: { tokens: { accessToken: string }; user: { id: string } };
		};
		const primaryToken = primaryAuth.data.tokens.accessToken;
		const primaryUserId = primaryAuth.data.user.id;

		await deps.repos.settings.update({ registrationLocked: false });
		const secondaryUserIds: string[] = [];
		for (let u = 0; u < 2; u += 1) {
			const res = await app.request('/api/v1/auth/register', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ email: `bench-other-${u}@example.com`, password: 'password123' }),
			});
			const body = (await res.json()) as { data: { user: { id: string } } };
			secondaryUserIds.push(body.data.user.id);
		}

		console.log(
			'[api-bench] Seeding 10,000 realistic articles, 75 feeds, 15 categories, sync runs, snapshots...',
		);
		const seedStart = performance.now();
		const nowMs = Date.now();

		const rootCategoryIds: string[] = [];
		const allPrimaryCategoryIds: string[] = [];
		const primaryFeedIds: string[] = [];
		const secondaryFeedIds: string[] = [];
		const primaryArticleIds: string[] = [];
		const feedOriginIds: string[] = [];
		const feedSourceIds: string[] = [];

		db.transaction((tx) => {
			for (let r = 0; r < 5; r += 1) {
				const rootId = randomUUID();
				rootCategoryIds.push(rootId);
				allPrimaryCategoryIds.push(rootId);
				tx.insert(categories)
					.values({
						id: rootId,
						userId: primaryUserId,
						parentCategoryId: null,
						name: `Root Category ${r}`,
						slug: `root-cat-${r}`,
						sortOrder: r,
					})
					.run();

				const childId = randomUUID();
				allPrimaryCategoryIds.push(childId);
				tx.insert(categories)
					.values({
						id: childId,
						userId: primaryUserId,
						parentCategoryId: rootId,
						name: `Child Category ${r}`,
						slug: `child-cat-${r}`,
						sortOrder: 0,
					})
					.run();

				const grandChildId = randomUUID();
				allPrimaryCategoryIds.push(grandChildId);
				tx.insert(categories)
					.values({
						id: grandChildId,
						userId: primaryUserId,
						parentCategoryId: childId,
						name: `Grandchild Category ${r}`,
						slug: `grandchild-cat-${r}`,
						sortOrder: 0,
					})
					.run();
			}

			for (let i = 0; i < PRIMARY_FEED_COUNT; i += 1) {
				const originId = randomUUID();
				const sourceId = randomUUID();
				feedOriginIds.push(originId);
				feedSourceIds.push(sourceId);
				tx.insert(feedOrigins)
					.values({
						id: originId,
						scheme: 'https',
						host: `feed-${i}.example.com`,
						port: 443,
					})
					.run();
				tx.insert(feedSources)
					.values({
						id: sourceId,
						normalizedUrl: `https://feed-${i}.example.com/rss.xml`,
						requestedUrl: `https://feed-${i}.example.com/rss.xml`,
						originId,
						title: `Primary Feed ${i}`,
						state: 'active',
					})
					.run();
				const feedId = randomUUID();
				primaryFeedIds.push(feedId);
				tx.insert(feeds)
					.values({
						id: feedId,
						userId: primaryUserId,
						categoryId: allPrimaryCategoryIds[i % allPrimaryCategoryIds.length]!,
						sourceId,
						title: `Primary Feed ${i}`,
						feedUrl: `https://feed-${i}.example.com/rss.xml`,
						siteUrl: `https://feed-${i}.example.com`,
						status: 'active',
						lastSyncedAt: new Date(nowMs - i * 60_000),
					})
					.run();
			}

			const secondaryCategoryIds: string[] = [];
			for (let u = 0; u < secondaryUserIds.length; u += 1) {
				const catId = randomUUID();
				secondaryCategoryIds.push(catId);
				tx.insert(categories)
					.values({
						id: catId,
						userId: secondaryUserIds[u]!,
						parentCategoryId: null,
						name: `Other Category ${u}`,
						slug: `other-cat-${u}`,
						sortOrder: 0,
					})
					.run();
			}

			for (let i = 0; i < SECONDARY_FEED_COUNT; i += 1) {
				const userIndex = i % secondaryUserIds.length;
				const userId = secondaryUserIds[userIndex]!;
				const feedId = randomUUID();
				secondaryFeedIds.push(feedId);
				tx.insert(feeds)
					.values({
						id: feedId,
						userId,
						categoryId: secondaryCategoryIds[userIndex]!,
						title: `Secondary Feed ${i}`,
						feedUrl: `https://other-${i}.example.com/rss.xml`,
						siteUrl: `https://other-${i}.example.com`,
						status: 'active',
						lastSyncedAt: new Date(nowMs - i * 60_000),
					})
					.run();
			}

			const articleBatch: (typeof articles.$inferInsert)[] = [];
			const mediaBatch: (typeof articleMedia.$inferInsert)[] = [];
			const readBatch: (typeof articleReads.$inferInsert)[] = [];
			const saveBatch: (typeof articleSaves.$inferInsert)[] = [];
			const stateBatch: (typeof articleUserStates.$inferInsert)[] = [];

			const flushBatches = () => {
				if (articleBatch.length > 0) {
					tx.insert(articles).values(articleBatch).run();
					articleBatch.length = 0;
				}
				if (mediaBatch.length > 0) {
					tx.insert(articleMedia).values(mediaBatch).run();
					mediaBatch.length = 0;
				}
				if (readBatch.length > 0) {
					tx.insert(articleReads).values(readBatch).run();
					readBatch.length = 0;
				}
				if (saveBatch.length > 0) {
					tx.insert(articleSaves).values(saveBatch).run();
					saveBatch.length = 0;
				}
				if (stateBatch.length > 0) {
					tx.insert(articleUserStates).values(stateBatch).run();
					stateBatch.length = 0;
				}
			};

			for (let i = 0; i < ARTICLE_COUNT_PRIMARY; i += 1) {
				const id = randomUUID();
				primaryArticleIds.push(id);
				const feedId = primaryFeedIds[i % primaryFeedIds.length]!;
				const publishedAt = new Date(nowMs - i * 180_000);
				const contentHtml = buildRealisticHtml(i);
				const contentText = buildRealisticText(i);
				articleBatch.push({
					id,
					feedId,
					guid: `guid-p-${i}`,
					url: `https://feed-${i % primaryFeedIds.length}.example.com/articles/${i}`,
					title: `Article ${i}: Engineering Performance & Systems Notes`,
					author: `Author ${i % 12}`,
					excerpt: contentText.slice(0, 220),
					contentHtml,
					contentText,
					heroImageUrl: `https://cdn.example.com/hero-${i % 80}.jpg`,
					publishedAt,
					fetchedAt: publishedAt,
					hash: `hash-p-${i}`,
					contentStatus: 'full_ready',
				});
				mediaBatch.push({
					id: randomUUID(),
					articleId: id,
					type: 'image',
					url: `https://cdn.example.com/hero-${i % 80}.jpg`,
					position: 0,
				});
				const isRead = i % 2 === 0;
				const isSaved = i % 20 === 0;
				if (isRead) {
					readBatch.push({ userId: primaryUserId, articleId: id, readAt: publishedAt });
				}
				if (isSaved) {
					saveBatch.push({ userId: primaryUserId, articleId: id, savedAt: publishedAt });
				}
				if (isRead || isSaved) {
					stateBatch.push({
						userId: primaryUserId,
						articleId: id,
						readRevision: isRead ? 1 : 0,
						savedRevision: isSaved ? 1 : 0,
						updatedAt: publishedAt,
					});
				}
				if (articleBatch.length >= 250) {
					flushBatches();
				}
			}

			for (let i = 0; i < ARTICLE_COUNT_SECONDARY; i += 1) {
				const id = randomUUID();
				const feedId = secondaryFeedIds[i % secondaryFeedIds.length]!;
				const publishedAt = new Date(nowMs - i * 240_000);
				const contentHtml = buildRealisticHtml(i + 10_000);
				const contentText = buildRealisticText(i + 10_000);
				articleBatch.push({
					id,
					feedId,
					guid: `guid-s-${i}`,
					url: `https://other-${i % secondaryFeedIds.length}.example.com/articles/${i}`,
					title: `Other User Article ${i}`,
					excerpt: contentText.slice(0, 200),
					contentHtml,
					contentText,
					publishedAt,
					fetchedAt: publishedAt,
					hash: `hash-s-${i}`,
					contentStatus: 'full_ready',
				});
				if (articleBatch.length >= 250) {
					flushBatches();
				}
			}
			flushBatches();

			const syncBatch: (typeof syncRuns.$inferInsert)[] = [];
			for (let i = 0; i < SYNC_RUN_COUNT; i += 1) {
				const startedAt = new Date(nowMs - i * 300_000);
				syncBatch.push({
					id: randomUUID(),
					feedId: primaryFeedIds[i % primaryFeedIds.length]!,
					startedAt,
					finishedAt: new Date(startedAt.getTime() + 1200),
					status: i % 25 === 0 ? 'failed' : 'success',
					httpStatus: i % 25 === 0 ? 502 : 200,
					itemCount: i % 10,
				});
				if (syncBatch.length >= 500) {
					tx.insert(syncRuns).values(syncBatch).run();
					syncBatch.length = 0;
				}
			}
			if (syncBatch.length > 0) {
				tx.insert(syncRuns).values(syncBatch).run();
			}

			const mutBatch: (typeof articleStateMutations.$inferInsert)[] = [];
			for (let i = 0; i < MUTATION_HISTORY_COUNT; i += 1) {
				mutBatch.push({
					userId: primaryUserId,
					mutationId: `mut-${i}`,
					articleId: primaryArticleIds[i % primaryArticleIds.length]!,
					kind: 'read',
					desiredState: true,
					baseRevision: 0,
					resultingState: true,
					resultingRevision: 1,
					applied: true,
					createdAt: new Date(nowMs - i * 60_000),
				});
				if (mutBatch.length >= 500) {
					tx.insert(articleStateMutations).values(mutBatch).run();
					mutBatch.length = 0;
				}
			}
			if (mutBatch.length > 0) {
				tx.insert(articleStateMutations).values(mutBatch).run();
			}

			const metricBatch: (typeof userMetricsDaily.$inferInsert)[] = [];
			for (let d = 0; d < 90; d += 1) {
				const day = new Date(nowMs - d * 86_400_000).toISOString().slice(0, 10);
				metricBatch.push({
					userId: primaryUserId,
					date: day,
					articlesRead: 15 + (d % 20),
					articlesOpened: 20 + (d % 25),
					readingSeconds: 1800,
				});
			}
			tx.insert(userMetricsDaily).values(metricBatch).run();

			const rawXmlSnippet = buildRssXml(3);
			const snapBatch: (typeof feedFetchSnapshots.$inferInsert)[] = [];
			for (let s = 0; s < 200; s += 1) {
				snapBatch.push({
					id: randomUUID(),
					sourceId: feedSourceIds[s % feedSourceIds.length]!,
					fetchedAt: new Date(nowMs - s * 120_000),
					finalUrl: `https://feed-${s % feedSourceIds.length}.example.com/rss.xml`,
					httpStatus: 200,
					rawBody: s < 50 ? rawXmlSnippet : null,
					rawBodyBytes: s < 50 ? Buffer.byteLength(rawXmlSnippet) : 0,
					parseState: s < 10 ? 'pending' : 'parsed',
					bodyExpiresAt: new Date(nowMs + 3600_000),
				});
			}
			tx.insert(feedFetchSnapshots).values(snapBatch).run();
		});

		const pipeline = redis.pipeline();
		for (let k = 0; k < REDIS_BACKGROUND_KEYS; k += 1) {
			pipeline.set(`analytics:event:bench-${k}`, '1', 'EX', 3600);
		}
		await pipeline.exec();

		const clearRateLimits = async () => {
			let cursor = '0';
			do {
				const [next, keys] = await redis.scan(cursor, 'MATCH', 'rl:*', 'COUNT', 500);
				cursor = next;
				if (keys.length > 0) await redis.del(...keys);
			} while (cursor !== '0');
		};

		console.log(`[api-bench] Seeded dataset in ${Math.round(performance.now() - seedStart)} ms.`);

		const metrics: BenchmarkMetric[] = [];
		const targetFeedId = primaryFeedIds[0]!;
		const targetRootCatId = rootCategoryIds[0]!;
		const targetArticleId = primaryArticleIds[1]!;
		const batch20Ids = primaryArticleIds.slice(0, 20);
		const batch100Ids = primaryArticleIds.slice(0, 100);

		// 1. GET /api/v1/articles?limit=20 (Cache MISS)
		await clearRateLimits();
		metrics.push(
			await measureAsync(
				'http.articles.list.miss',
				async () => {
					await redis.del(CacheKeys.articleListCache(primaryUserId));
					const res = await authedReq('/api/v1/articles?limit=20', primaryToken);
					if (res.status !== 200) throw new Error(`list miss status=${res.status}`);
					await res.text();
				},
				{ warmup: 3, iterations: 25 },
			),
		);

		// 2. GET /api/v1/articles?limit=20 (Cache HIT)
		await clearRateLimits();
		await deps.services.articleCache.populateCache(primaryUserId);
		metrics.push(
			await measureAsync(
				'http.articles.list.hit',
				async () => {
					const res = await authedReq('/api/v1/articles?limit=20', primaryToken);
					if (res.status !== 200) throw new Error(`list hit status=${res.status}`);
					await res.text();
				},
				{ warmup: 5, iterations: 40 },
			),
		);

		// 3. GET /api/v1/articles?limit=20&savedOnly=true
		await clearRateLimits();
		metrics.push(
			await measureAsync(
				'http.articles.list.saved',
				async () => {
					const res = await authedReq('/api/v1/articles?limit=20&savedOnly=true', primaryToken);
					if (res.status !== 200) throw new Error(`list saved status=${res.status}`);
					await res.text();
				},
				{ warmup: 3, iterations: 25 },
			),
		);

		// 4. GET /api/v1/articles?limit=20&categoryId=<root>
		await clearRateLimits();
		metrics.push(
			await measureAsync(
				'http.articles.list.category',
				async () => {
					const res = await authedReq(
						`/api/v1/articles?limit=20&categoryId=${targetRootCatId}`,
						primaryToken,
					);
					if (res.status !== 200) throw new Error(`list category status=${res.status}`);
					await res.text();
				},
				{ warmup: 3, iterations: 25 },
			),
		);

		// 5. GET /api/v1/articles/detail?id=... (304 Not Modified via If-None-Match)
		await clearRateLimits();
		const initialDetail = await authedReq(
			`/api/v1/articles/detail?id=${targetArticleId}`,
			primaryToken,
		);
		const detailEtag = initialDetail.headers.get('etag');
		if (!detailEtag) throw new Error('Expected ETag header on article detail');
		await initialDetail.text();
		metrics.push(
			await measureAsync(
				'http.articles.detail.304',
				async () => {
					const res = await authedReq(
						`/api/v1/articles/detail?id=${targetArticleId}`,
						primaryToken,
						{
							headers: { 'If-None-Match': detailEtag },
						},
					);
					if (res.status !== 304) throw new Error(`detail 304 status=${res.status}`);
				},
				{ warmup: 5, iterations: 40 },
			),
		);

		// 6. POST /api/v1/articles/details (20 IDs) + compressed wire size
		await clearRateLimits();
		let wireBytes = 0;
		let contentEncoding = 'identity';
		metrics.push(
			await measureAsync(
				'http.articles.details.batch20',
				async () => {
					const res = await authedReq('/api/v1/articles/details', primaryToken, {
						method: 'POST',
						headers: { 'Accept-Encoding': 'gzip' },
						body: JSON.stringify({ articleIds: batch20Ids }),
					});
					if (res.status !== 200) throw new Error(`details batch status=${res.status}`);
					const buf = await res.arrayBuffer();
					wireBytes = buf.byteLength;
					contentEncoding = res.headers.get('content-encoding') ?? 'identity';
				},
				{ warmup: 3, iterations: 25 },
			),
		);
		metrics.push(
			summarizeSamples('http.articles.details.wireBytes', [wireBytes], 'bytes', {
				contentEncoding,
			}),
		);

		// 7. POST /api/v1/articles/states (100 IDs)
		await clearRateLimits();
		metrics.push(
			await measureAsync(
				'http.articles.states.batch100',
				async () => {
					const res = await authedReq('/api/v1/articles/states', primaryToken, {
						method: 'POST',
						body: JSON.stringify({ articleIds: batch100Ids }),
					});
					if (res.status !== 200) throw new Error(`states batch status=${res.status}`);
					await res.text();
				},
				{ warmup: 5, iterations: 30 },
			),
		);

		// 8. GET /api/v1/categories
		await clearRateLimits();
		metrics.push(
			await measureAsync(
				'http.categories.list',
				async () => {
					const res = await authedReq('/api/v1/categories', primaryToken);
					if (res.status !== 200) throw new Error(`categories status=${res.status}`);
					await res.text();
				},
				{ warmup: 3, iterations: 30 },
			),
		);

		// 9. GET /api/v1/feeds
		await clearRateLimits();
		metrics.push(
			await measureAsync(
				'http.feeds.list',
				async () => {
					const res = await authedReq('/api/v1/feeds', primaryToken);
					if (res.status !== 200) throw new Error(`feeds status=${res.status}`);
					await res.text();
				},
				{ warmup: 3, iterations: 30 },
			),
		);

		// 10. GET /api/v1/search?q=perf&limit=20
		await clearRateLimits();
		metrics.push(
			await measureAsync(
				'http.search.prefix',
				async () => {
					const res = await authedReq('/api/v1/search?q=perf&limit=20', primaryToken);
					if (res.status !== 200) throw new Error(`search status=${res.status}`);
					await res.text();
				},
				{ warmup: 3, iterations: 25 },
			),
		);

		// 11. PATCH /api/v1/articles/:id/read
		await clearRateLimits();
		let toggleState = true;
		metrics.push(
			await measureAsync(
				'http.articles.markRead',
				async () => {
					toggleState = !toggleState;
					const res = await authedReq(`/api/v1/articles/${targetArticleId}/read`, primaryToken, {
						method: 'PATCH',
						body: JSON.stringify({ read: toggleState }),
					});
					if (res.status !== 200) throw new Error(`markRead status=${res.status}`);
					await res.text();
				},
				{ warmup: 3, iterations: 30 },
			),
		);

		// 12. PATCH /api/v1/articles/mark-all-read
		await clearRateLimits();
		const markAllFeedId = primaryFeedIds[1]!;
		metrics.push(
			await measureAsync(
				'http.articles.markAllRead',
				async () => {
					db.run(
						sql`DELETE FROM article_reads WHERE user_id = ${primaryUserId} AND article_id IN (SELECT id FROM articles WHERE feed_id = ${markAllFeedId} LIMIT 20)`,
					);
					const res = await authedReq('/api/v1/articles/mark-all-read', primaryToken, {
						method: 'PATCH',
						body: JSON.stringify({ feedId: markAllFeedId }),
					});
					if (res.status !== 200) throw new Error(`markAllRead status=${res.status}`);
					await res.text();
				},
				{ warmup: 2, iterations: 15 },
			),
		);

		// 13. GET /api/v1/stats
		await clearRateLimits();
		metrics.push(
			await measureAsync(
				'http.stats',
				async () => {
					const res = await authedReq('/api/v1/stats', primaryToken);
					if (res.status !== 200) throw new Error(`stats status=${res.status}`);
					await res.text();
				},
				{ warmup: 3, iterations: 25 },
			),
		);

		// 14. GET /api/v1/feeds/:id/sync-runs?limit=25
		await clearRateLimits();
		metrics.push(
			await measureAsync(
				'http.feeds.syncRuns',
				async () => {
					const res = await authedReq(
						`/api/v1/feeds/${targetFeedId}/sync-runs?limit=25`,
						primaryToken,
					);
					if (res.status !== 200) throw new Error(`syncRuns status=${res.status}`);
					await res.text();
				},
				{ warmup: 3, iterations: 30 },
			),
		);

		// 15. POST /api/v1/analytics/events (30 events)
		await clearRateLimits();
		const todayDate = new Date().toISOString().slice(0, 10);
		metrics.push(
			await measureAsync(
				'http.analytics.batch30',
				async () => {
					const events = Array.from({ length: 30 }, () => ({
						id: randomUUID(),
						type: 'article_completed' as const,
						occurredOn: todayDate,
					}));
					const res = await authedReq('/api/v1/analytics/events', primaryToken, {
						method: 'POST',
						body: JSON.stringify({ events }),
					});
					if (res.status !== 200 && res.status !== 202) {
						throw new Error(`analytics status=${res.status}`);
					}
					await res.text();
				},
				{ warmup: 2, iterations: 15 },
			),
		);

		// 16. GET /ready
		metrics.push(
			await measureAsync(
				'http.health.ready',
				async () => {
					const res = await app.request('/ready');
					if (res.status !== 200) throw new Error(`ready status=${res.status}`);
					await res.text();
				},
				{ warmup: 3, iterations: 25 },
			),
		);

		// 17. GET /api/v1/preferences
		await clearRateLimits();
		metrics.push(
			await measureAsync(
				'http.preferences.get',
				async () => {
					const res = await authedReq('/api/v1/preferences', primaryToken);
					if (res.status !== 200) throw new Error(`prefs status=${res.status}`);
					await res.text();
				},
				{ warmup: 5, iterations: 50 },
			),
		);

		// 18. Feed parse + sanitize + URL resolve + media extract (50-item RSS XML)
		const rss50 = buildRssXml(50);
		metrics.push(
			await measureAsync(
				'subsystem.feedParseAndSanitize50',
				async () => {
					await parseNormalizedFeed(rss50, {
						finalUrl: 'https://feeds.example.com/rss.xml',
						contentType: 'application/rss+xml',
					});
				},
				{ warmup: 2, iterations: 10 },
			),
		);

		// 19. Redis cache invalidation + active users scan
		await deps.services.articleCache.trackUserActivity(primaryUserId);
		metrics.push(
			await measureAsync(
				'subsystem.cacheInvalidateAndActiveUsers',
				async () => {
					await deps.services.articleCache.invalidateCache(primaryUserId);
					await deps.services.articleCache.getRecentlyActiveUserIds();
				},
				{ warmup: 2, iterations: 15 },
			),
		);

		// 20. OPML import (80 feeds across 16 categories)
		const opmlXml = buildOpmlXml(80, 16);
		const opmlUserIds: string[] = [];
		for (let i = 0; i < 6; i += 1) {
			const res = await app.request('/api/v1/auth/register', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ email: `opml-bench-${i}@example.com`, password: 'password123' }),
			});
			const body = (await res.json()) as { data: { user: { id: string } } };
			opmlUserIds.push(body.data.user.id);
		}
		const opmlService = new OpmlImportService(deps.repos.category, deps.repos.feed, {
			allowPrivateHosts: true,
			registerSource: (url) => deps.services.durableFeed.ensureSource(url),
		});
		let opmlRunIdx = 0;
		metrics.push(
			await measureAsync(
				'subsystem.opmlImport80',
				async () => {
					const uid = opmlUserIds[opmlRunIdx % opmlUserIds.length]!;
					opmlRunIdx += 1;
					db.run(sql`DELETE FROM feeds WHERE user_id = ${uid}`);
					db.run(sql`DELETE FROM categories WHERE user_id = ${uid}`);
					const summary = await opmlService.import(uid, 'feeds.opml', opmlXml);
					if (summary.createdFeeds !== 80) {
						throw new Error(`Expected 80 imported feeds, got ${summary.createdFeeds}`);
					}
				},
				{ warmup: 1, iterations: 5 },
			),
		);

		// 21. FTS5 DELETE trigger cost: deleting a 200-article feed out of 10,000+ articles
		const rawDb = getRawDb()!;
		const deleteSamples: number[] = [];
		for (let iter = 0; iter < 6; iter += 1) {
			const tempFeedId = randomUUID();
			db.transaction((tx) => {
				tx.insert(feeds)
					.values({
						id: tempFeedId,
						userId: primaryUserId,
						categoryId: rootCategoryIds[0]!,
						title: 'Temp Delete Bench Feed',
						feedUrl: `https://delete-bench-${tempFeedId}.example.com/rss.xml`,
						status: 'active',
					})
					.run();
				const rows: (typeof articles.$inferInsert)[] = [];
				for (let i = 0; i < 200; i += 1) {
					rows.push({
						id: randomUUID(),
						feedId: tempFeedId,
						guid: `del-guid-${tempFeedId}-${i}`,
						url: `https://delete-bench.example.com/${i}`,
						title: `Delete Benchmark Article ${i}`,
						excerpt: 'Excerpt for delete benchmark',
						contentHtml: `<p>Delete benchmark content ${i}</p>`,
						contentText: buildRealisticText(i),
						hash: `del-hash-${i}`,
						contentStatus: 'full_ready',
					});
				}
				tx.insert(articles).values(rows).run();
			});
			const delStart = performance.now();
			rawDb.prepare('DELETE FROM feeds WHERE id = ?').run(tempFeedId);
			const elapsed = performance.now() - delStart;
			if (iter >= 1) deleteSamples.push(elapsed);
		}
		metrics.push(summarizeSamples('subsystem.ftsDeleteFeed200', deleteSamples, 'ms'));

		printMetricTable(`Backend API Benchmark (${label})`, metrics);

		const result = {
			suite: 'api' as const,
			label,
			gitSha: gitSha(),
			timestamp: new Date().toISOString(),
			environment: {
				bun: Bun.version,
				articles: ARTICLE_COUNT_PRIMARY + ARTICLE_COUNT_SECONDARY,
				feeds: PRIMARY_FEED_COUNT + SECONDARY_FEED_COUNT,
				syncRuns: SYNC_RUN_COUNT,
				redisBackgroundKeys: REDIS_BACKGROUND_KEYS,
			},
			metrics,
		};

		if (outPath) {
			writeBenchmarkResult(resolve(rootDir, outPath), result);
			console.log(`[api-bench] Wrote results to ${outPath}`);
		}
	} finally {
		await closeRedis();
		await closeDb();
		await services.stop();
	}
}

await run();
