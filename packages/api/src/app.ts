import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import type { AppDeps } from './config/deps.js';
import {
	applySecurityHeaders,
	compressResponseIfEligible,
	createAuthMiddleware,
	errorHandler,
	normalizeMetricsPath,
	requireAdmin,
	shouldCompressRequest,
} from './middleware/index.js';
import { createAdminRoutes } from './routes/admin.js';
import { createArticleRoutes, createSearchRoutes } from './routes/articles.js';
import { createAuthRoutes } from './routes/auth.js';
import { createCategoryRoutes } from './routes/categories.js';
import { createEventRoutes } from './routes/events.js';
import { createFeedRoutes } from './routes/feeds.js';
import { createHealthRoutes, createMetricsRoutes } from './routes/index.js';
import { createPreferencesRoutes } from './routes/preferences.js';
import {
	createProductAnalyticsReportRoutes,
	createProductAnalyticsRoutes,
} from './routes/product-analytics.js';
import { createStatsRoutes } from './routes/stats.js';
import type { FeedPipelineMode } from './services/durable-ingestion-ops.types.js';
import { getMetricsService } from './services/metrics.service.js';
import { createLogger, isLogLevelEnabled } from './utils/logger.js';
import type { TokenUtils } from './utils/tokens.js';

interface AppOptions {
	requireWorkerHeartbeat?: boolean;
	feedPipelineMode?: FeedPipelineMode;
}

function getAllowedOrigins() {
	const configured = (process.env.CORS_ALLOWED_ORIGINS ?? '')
		.split(',')
		.map((origin) => origin.trim())
		.filter(Boolean);
	return new Set(configured);
}

export function createApp(deps?: AppDeps, tokenUtils?: TokenUtils, options: AppOptions = {}) {
	const app = new Hono();
	const allowedOrigins = getAllowedOrigins();

	// Global middleware fused into one dispatch hop to eliminate 6 redundant async
	// closures per request while preserving exact header, metric, logging, and gzip order.
	const metrics = deps?.services.metrics ?? getMetricsService();
	const defaultBodyLimit = bodyLimit({
		maxSize: 1 * 1024 * 1024, // 1MB
		onError: (c) => {
			return c.json(
				{
					error: {
						code: 'PAYLOAD_TOO_LARGE',
						message: 'Payload too large. Maximum allowed size is 1MB.',
					},
				},
				413,
			);
		},
	});
	const opmlBodyLimit = bodyLimit({
		maxSize: 6 * 1024 * 1024, // 6MB
		onError: (c) => {
			return c.json(
				{
					error: {
						code: 'PAYLOAD_TOO_LARGE',
						message: 'Payload too large. Maximum allowed size is 6MB.',
					},
				},
				413,
			);
		},
	});
	const corsMiddleware = cors({
		origin: (origin) => {
			if (!origin) {
				return undefined;
			}
			return allowedOrigins.has(origin) ? origin : undefined;
		},
		allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
		allowHeaders: [
			'Content-Type',
			'Authorization',
			'X-Self-Feed-Client-Id',
			'X-Self-Feed-Client-Time',
			'X-Self-Feed-Device-Name',
			'Idempotency-Key',
		],
		exposeHeaders: ['X-Request-Id'],
		maxAge: 86400,
		credentials: true,
	});
	app.use('*', async (c, next) => {
		const shouldCompress = shouldCompressRequest(c);
		const requestId = crypto.randomUUID();
		c.set('requestId', requestId);
		c.header('X-Request-Id', requestId);
		const logEnabled = isLogLevelEnabled('info');
		const startNs = process.hrtime.bigint();
		const method = c.req.method;
		const path = c.req.path;

		const hasBodyLimit =
			method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && method !== 'DELETE';
		const needsCors = method === 'OPTIONS' || Boolean(c.req.header('Origin'));

		let earlyRes: unknown;
		if (hasBodyLimit && needsCors) {
			const limitMiddleware =
				path === '/api/v1/feeds/import/opml' ? opmlBodyLimit : defaultBodyLimit;
			earlyRes = await limitMiddleware(c, async () => {
				const corsRes = await corsMiddleware(c, next);
				if (corsRes instanceof Response) c.res = corsRes;
			});
		} else if (hasBodyLimit) {
			const limitMiddleware =
				path === '/api/v1/feeds/import/opml' ? opmlBodyLimit : defaultBodyLimit;
			earlyRes = await limitMiddleware(c, next);
		} else if (needsCors) {
			earlyRes = await corsMiddleware(c, next);
		} else {
			await next();
		}
		if (earlyRes instanceof Response) {
			c.res = earlyRes;
		}

		applySecurityHeaders(c);
		const elapsedNs = Number(process.hrtime.bigint() - startNs);
		metrics.recordHttpRequest(method, normalizeMetricsPath(path), c.res.status, elapsedNs / 1e9);
		if (logEnabled) {
			createLogger(requestId).info(`${method} ${path}`, {
				status: c.res.status,
				duration: Math.round(elapsedNs / 1e6),
			});
		}
		if (shouldCompress) {
			await compressResponseIfEligible(c);
		}
	});

	// Health routes (no /api/v1 prefix)
	app.route(
		'/',
		createHealthRoutes(deps?.db, deps?.redis, {
			requireWorkerHeartbeat: options.requireWorkerHeartbeat,
			ingestionRepository: deps?.repos.feedIngestion,
			pipelineMode: options.feedPipelineMode,
		}),
	);

	// API v1 routes (only mounted when deps are available)
	if (deps && tokenUtils) {
		const v1 = new Hono();
		const authMiddleware = createAuthMiddleware(tokenUtils, deps.services.auth);
		const rateLimitedAuthMiddleware = createAuthMiddleware(tokenUtils, deps.services.auth, {
			deferRevocationToRateLimit: true,
		});

		v1.route('/auth', createAuthRoutes(deps.services.auth, authMiddleware, deps.rateLimiter));

		// Protected routes (each handler runs enforceRateLimit first, combining revocation + rate limit in 1 Redis RTT)
		v1.use('/categories/*', rateLimitedAuthMiddleware);
		v1.route('/categories', createCategoryRoutes(deps.services.category, deps.rateLimiter));
		v1.use('/feeds/*', rateLimitedAuthMiddleware);
		v1.route(
			'/feeds',
			createFeedRoutes(
				deps.services.feed,
				deps.services.feedSync,
				deps.services.opmlExport,
				deps.services.opmlImport,
				deps.rateLimiter,
				deps.services.durableFeed,
			),
		);

		v1.use('/articles/*', rateLimitedAuthMiddleware);
		v1.route('/articles', createArticleRoutes(deps.services.article, deps.rateLimiter));
		v1.use('/search/*', rateLimitedAuthMiddleware);
		v1.route('/search', createSearchRoutes(deps.services.article, deps.rateLimiter));

		v1.use('/preferences/*', rateLimitedAuthMiddleware);
		v1.route('/preferences', createPreferencesRoutes(deps.services.preferences, deps.rateLimiter));
		v1.use('/stats/*', rateLimitedAuthMiddleware);
		v1.route('/stats', createStatsRoutes(deps.services.stats, deps.rateLimiter));
		v1.use('/analytics/*', rateLimitedAuthMiddleware);
		v1.route(
			'/analytics',
			createProductAnalyticsRoutes(deps.services.productAnalytics, deps.rateLimiter),
		);

		v1.use('/events/*', authMiddleware);
		v1.route('/events', createEventRoutes(deps.services.realtime));

		v1.use('/admin/*', authMiddleware, requireAdmin);
		v1.route(
			'/admin/product-analytics',
			createProductAnalyticsReportRoutes(deps.services.productAnalytics, deps.rateLimiter),
		);
		v1.route(
			'/admin',
			createAdminRoutes(
				deps.services.auth,
				deps.repos.settings,
				deps.repos.auditLog,
				deps.rateLimiter,
			),
		);

		// Metrics endpoint (requires authentication and admin role)
		v1.use('/metrics/*', authMiddleware, requireAdmin);
		v1.route(
			'/metrics',
			createMetricsRoutes({
				db: deps.db,
				metricsService: deps.services.metrics,
				redis: deps.redis,
				ingestionRepository: deps.repos.feedIngestion,
				pipelineMode: options.feedPipelineMode,
			}),
		);

		app.route('/api/v1', v1);
	}

	// Error handler
	app.onError(errorHandler);

	// 404 fallback
	app.notFound((c) => {
		return c.json({ error: { code: 'NOT_FOUND', message: 'Route not found' } }, 404);
	});

	return app;
}
