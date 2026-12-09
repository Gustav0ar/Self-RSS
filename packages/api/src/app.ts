import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import type { AppDeps } from './config/deps.js';
import {
	createAuthMiddleware,
	errorHandler,
	fastCompressMiddleware,
	httpMetricsMiddleware,
	requestIdMiddleware,
	requestLogger,
	requireAdmin,
	securityHeaders,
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

	// Global middleware
	app.use('*', fastCompressMiddleware);
	app.use('*', requestIdMiddleware);
	app.use('*', requestLogger);
	app.use('*', httpMetricsMiddleware(deps?.services.metrics));
	app.use('*', securityHeaders);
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
	app.use('*', (c, next) => {
		const method = c.req.method;
		if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || method === 'DELETE') {
			return next();
		}
		return c.req.path === '/api/v1/feeds/import/opml'
			? opmlBodyLimit(c, next)
			: defaultBodyLimit(c, next);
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
			'X-Self-Feed-Device-Name',
			'Idempotency-Key',
		],
		exposeHeaders: ['X-Request-Id'],
		maxAge: 86400,
		credentials: true,
	});
	app.use('*', (c, next) => {
		if (c.req.method !== 'OPTIONS' && !c.req.header('Origin')) {
			return next();
		}
		return corsMiddleware(c, next);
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
