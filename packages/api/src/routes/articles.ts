import {
	articleDetailBatchSchema,
	articleDetailQuerySchema,
	articleQuerySchema,
	articleStateLookupSchema,
	markAllReadSchema,
	markReadSchema,
	saveArticleSchema,
	searchQuerySchema,
} from '@self-feed/shared';
import { type Context, Hono } from 'hono';
import type { ArticleService } from '../services/article.service.js';
import { enforceRateLimit, RATE_LIMITS, type RateLimiter } from '../utils/index.js';
import { parseBody, parseQuery, parseUuidParam } from '../utils/validation.js';

export function createArticleRoutes(articleService: ArticleService, rateLimiter: RateLimiter) {
	const routes = new Hono();
	const formatArticleEtag = (meta: {
		id: string;
		hash: string | null;
		contentVersion: number;
		isRead: boolean;
		isSaved: boolean;
		readRevision: number;
		savedRevision: number;
	}) =>
		`"${meta.hash ?? meta.id}-v${meta.contentVersion}-${meta.isRead ? 'r' : 'u'}-${meta.isSaved ? 's' : 'n'}-r${meta.readRevision}-s${meta.savedRevision}"`;

	const getArticleDetail = async (c: Context, articleId: string) => {
		const userId = c.get('userId');
		const ifNoneMatch = c.req.header('If-None-Match');
		if (ifNoneMatch && typeof articleService.getArticleEtagMeta === 'function') {
			const meta = await articleService.getArticleEtagMeta(userId, articleId);
			if (meta) {
				const fastEtag = formatArticleEtag(meta);
				if (ifNoneMatch === fastEtag) {
					return c.body(null, 304, { ETag: fastEtag });
				}
			}
		}

		const article = await articleService.getArticle(userId, articleId);

		// Include revisions even when a flag toggles back to its previous value.
		// Otherwise a 304 would hide state metadata needed for offline reconciliation.
		const etag = formatArticleEtag(article);
		if (ifNoneMatch === etag) {
			return c.body(null, 304, { ETag: etag });
		}
		return c.json({ data: article }, 200, { ETag: etag });
	};

	routes.get('/', async (c) => {
		await enforceRateLimit(c, rateLimiter, 'articles-read', RATE_LIMITS.articlesRead);
		const userId = c.get('userId');
		const query = parseQuery(c, articleQuerySchema);
		const result = await articleService.getArticles(userId, query);
		return c.json(result);
	});

	routes.post('/states', async (c) => {
		await enforceRateLimit(c, rateLimiter, 'articles-read', RATE_LIMITS.articlesRead);
		const { articleIds } = await parseBody(c, articleStateLookupSchema);
		const result = await articleService.getArticleStates(c.get('userId'), articleIds);
		return c.json({ data: result }, 200, { 'Cache-Control': 'no-store' });
	});

	routes.post('/details', async (c) => {
		await enforceRateLimit(c, rateLimiter, 'articles-read', RATE_LIMITS.articlesRead);
		const { articleIds } = await parseBody(c, articleDetailBatchSchema);
		const result = await articleService.getArticlesByIds(c.get('userId'), articleIds);
		return c.json({ data: result }, 200, { 'Cache-Control': 'no-store' });
	});

	// Keep the UUID out of the path used by first-party clients. CrowdSec's
	// generic crawler scenario counts distinct path segments but ignores query
	// parameters, so rapid, legitimate reader navigation now remains one path.
	routes.get('/detail', async (c) => {
		await enforceRateLimit(c, rateLimiter, 'articles-read', RATE_LIMITS.articlesRead);
		const { id } = parseQuery(c, articleDetailQuerySchema);
		return getArticleDetail(c, id);
	});

	// Backward compatibility for older clients and existing integrations.
	routes.get('/:articleId', async (c) => {
		await enforceRateLimit(c, rateLimiter, 'articles-read', RATE_LIMITS.articlesRead);
		return getArticleDetail(c, parseUuidParam(c, 'articleId'));
	});

	routes.post('/:articleId/enrich', async (c) => {
		await enforceRateLimit(c, rateLimiter, 'article-enrich', RATE_LIMITS.articleEnrich);
		const userId = c.get('userId');
		const articleId = parseUuidParam(c, 'articleId');
		const result = await articleService.enrichArticle(userId, articleId);
		return c.json({ data: result });
	});

	routes.patch('/:articleId/read', async (c) => {
		await enforceRateLimit(c, rateLimiter, 'articles-mutate', RATE_LIMITS.articlesMutate);
		const userId = c.get('userId');
		const articleId = parseUuidParam(c, 'articleId');
		const body = await parseBody(c, markReadSchema);
		const clientId = c.req.header('X-Self-Feed-Client-Id') ?? null;
		const result = await articleService.markRead(
			userId,
			articleId,
			body.read,
			body.source ?? 'manual',
			clientId,
			{ mutationId: body.mutationId, baseRevision: body.baseRevision },
		);
		return c.json({ data: result });
	});

	routes.patch('/:articleId/saved', async (c) => {
		await enforceRateLimit(c, rateLimiter, 'articles-mutate', RATE_LIMITS.articlesMutate);
		const userId = c.get('userId');
		const articleId = parseUuidParam(c, 'articleId');
		const body = await parseBody(c, saveArticleSchema);
		const clientId = c.req.header('X-Self-Feed-Client-Id') ?? null;
		const result = await articleService.setSaved(userId, articleId, body.saved, clientId, {
			mutationId: body.mutationId,
			baseRevision: body.baseRevision,
		});
		return c.json({ data: result });
	});

	routes.patch('/mark-all-read', async (c) => {
		await enforceRateLimit(c, rateLimiter, 'articles-mutate', RATE_LIMITS.articlesMutate);
		const userId = c.get('userId');
		const body = await parseBody(c, markAllReadSchema);
		const clientId = c.req.header('X-Self-Feed-Client-Id') ?? null;
		const result = await articleService.markAllRead(userId, body, clientId);
		return c.json({ data: result });
	});

	return routes;
}

export function createSearchRoutes(articleService: ArticleService, rateLimiter: RateLimiter) {
	const routes = new Hono();

	routes.get('/', async (c) => {
		await enforceRateLimit(c, rateLimiter, 'search', RATE_LIMITS.search);
		const userId = c.get('userId');
		const query = parseQuery(c, searchQuerySchema);
		const result = await articleService.search(
			userId,
			query.q,
			query.categoryId,
			query.limit,
			query.cursor,
		);
		return c.json(result);
	});

	return routes;
}
