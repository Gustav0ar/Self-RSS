import { isIP } from 'node:net';
import { changePasswordSchema, loginSchema, registerSchema } from '@self-feed/shared';
import type { Context, MiddlewareHandler } from 'hono';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { getEnv } from '../config/index.js';
import { AppError } from '../middleware/errors.js';
import type { AuthService } from '../services/auth.service.js';
import { enforceRateLimit, RATE_LIMITS, type RateLimiter } from '../utils/index.js';
import { parseBody } from '../utils/validation.js';

const COOKIE_NAME = 'rss_refresh_token';
function getCookieOptions() {
	const env = getEnv();
	return {
		httpOnly: true,
		secure: env.NODE_ENV === 'production',
		sameSite: 'strict' as const,
		path: '/api/v1/auth',
		maxAge: env.AUTH_SESSION_ABSOLUTE_TTL_DAYS * 24 * 60 * 60,
	};
}

function deriveDeviceName(userAgent?: string | null) {
	const ua = userAgent ?? '';
	if (/SelfFeed Android/i.test(ua)) return 'Android app';
	if (/Android/i.test(ua)) return 'Android device';
	if (/iPhone|iPad|Mobile/i.test(ua)) return 'Mobile browser';
	if (/Firefox/i.test(ua)) return 'Firefox';
	if (/Edg/i.test(ua)) return 'Microsoft Edge';
	if (/Chrome/i.test(ua)) return 'Chrome';
	if (/Safari/i.test(ua)) return 'Safari';
	return 'Web browser';
}

function sanitizeHeaderValue(value: string | undefined | null, maxLength: number) {
	const trimmed = value?.trim();
	return trimmed ? trimmed.slice(0, maxLength) : null;
}

function normalizeTrustedIp(value: string | undefined | null) {
	const trimmed = sanitizeHeaderValue(value, 128);
	return trimmed && isIP(trimmed) ? trimmed : null;
}

function getClientIp(c: Context) {
	if (!getEnv().TRUST_PROXY) {
		return null;
	}

	const forwarded = normalizeTrustedIp(c.req.header('x-forwarded-for')?.split(',')[0]);
	if (forwarded) return forwarded;
	const realIp = normalizeTrustedIp(c.req.header('x-real-ip'));
	if (realIp) return realIp;
	return normalizeTrustedIp(c.req.header('cf-connecting-ip'));
}

function getSessionMetadata(c: Context) {
	const userAgent = sanitizeHeaderValue(c.req.header('user-agent'), 512);
	const explicitName = sanitizeHeaderValue(c.req.header('x-self-feed-device-name'), 120);
	return {
		clientId: sanitizeHeaderValue(c.req.header('x-self-feed-client-id'), 160),
		deviceName: explicitName || deriveDeviceName(userAgent),
		userAgent,
		ipAddress: getClientIp(c),
	};
}

export function createAuthRoutes(
	authService: AuthService,
	authMiddleware: MiddlewareHandler,
	rateLimiter: RateLimiter,
) {
	const auth = new Hono();

	auth.get('/registration-status', async (c) => {
		const status = await authService.getRegistrationStatus();
		return c.json({ data: status });
	});

	auth.post('/register', async (c) => {
		await enforceRateLimit(c, rateLimiter, 'auth', RATE_LIMITS.auth);
		if (!getEnv().ALLOW_REGISTRATION) {
			throw AppError.forbidden('Registration is disabled.');
		}
		const body = await parseBody(c, registerSchema);
		const result = await authService.register(body.email, body.password, getSessionMetadata(c));

		setCookie(c, COOKIE_NAME, result.tokens.refreshToken, getCookieOptions());

		return c.json(
			{ data: { user: result.user, tokens: { accessToken: result.tokens.accessToken } } },
			201,
		);
	});

	auth.post('/login', async (c) => {
		await enforceRateLimit(c, rateLimiter, 'auth', RATE_LIMITS.auth);
		const body = await parseBody(c, loginSchema);
		const result = await authService.login(body.email, body.password, getSessionMetadata(c));

		setCookie(c, COOKIE_NAME, result.tokens.refreshToken, getCookieOptions());

		return c.json({
			data: { user: result.user, tokens: { accessToken: result.tokens.accessToken } },
		});
	});

	auth.post('/logout', async (c) => {
		await enforceRateLimit(c, rateLimiter, 'auth', RATE_LIMITS.auth);
		const refreshToken = getCookie(c, COOKIE_NAME);
		if (refreshToken) {
			await authService.logout(refreshToken);
		}
		deleteCookie(c, COOKIE_NAME, { path: '/api/v1/auth' });
		return c.json({ data: { success: true } });
	});

	auth.post('/refresh', async (c) => {
		await enforceRateLimit(c, rateLimiter, 'auth', RATE_LIMITS.auth);
		const refreshToken = getCookie(c, COOKIE_NAME);
		if (!refreshToken) {
			throw AppError.unauthorized('No refresh token provided');
		}

		// A failed request may have used a cookie another tab already rotated.
		// Only a successful refresh should replace the browser's current cookie.
		const result = await authService.refresh(refreshToken, getSessionMetadata(c));
		setCookie(c, COOKIE_NAME, result.tokens.refreshToken, getCookieOptions());
		return c.json({
			data: { user: result.user, tokens: { accessToken: result.tokens.accessToken } },
		});
	});

	auth.get('/me', authMiddleware, async (c) => {
		const userId = c.get('userId');
		const user = await authService.getCurrentUser(userId);
		return c.json({ data: user });
	});

	auth.post('/change-password', authMiddleware, async (c) => {
		await enforceRateLimit(c, rateLimiter, 'auth', RATE_LIMITS.auth);
		const userId = c.get('userId');
		const body = await parseBody(c, changePasswordSchema);
		const result = await authService.changePassword(
			userId,
			body.currentPassword,
			body.newPassword,
			getSessionMetadata(c),
		);
		setCookie(c, COOKIE_NAME, result.tokens.refreshToken, getCookieOptions());
		return c.json({
			data: { user: result.user, tokens: { accessToken: result.tokens.accessToken } },
		});
	});

	auth.get('/sessions', authMiddleware, async (c) => {
		const userId = c.get('userId');
		const currentSessionId = c.get('sessionId');
		const sessions = await authService.listSessions(userId, currentSessionId);
		return c.json({ data: { sessions } });
	});

	auth.delete('/sessions/:sessionId', authMiddleware, async (c) => {
		const userId = c.get('userId');
		const currentSessionId = c.get('sessionId');
		const sessionId = c.req.param('sessionId');
		const result = await authService.revokeSession(userId, sessionId);
		if (sessionId === currentSessionId) {
			deleteCookie(c, COOKIE_NAME, { path: '/api/v1/auth' });
		}
		return c.json({ data: result });
	});

	return auth;
}
