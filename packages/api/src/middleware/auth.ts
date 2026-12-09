import type { Context, Next } from 'hono';
import type { AuthService } from '../services/auth.service.js';
import type { TokenUtils } from '../utils/tokens.js';
import { AppError } from './errors.js';

export interface PendingSessionRevocationCheck {
	userId: string;
	sessionId: string;
	authService: AuthService;
}

export function createAuthMiddleware(
	tokenUtils: TokenUtils,
	authService?: AuthService,
	options: { deferRevocationToRateLimit?: boolean } = {},
) {
	return async function authMiddleware(c: Context, next: Next) {
		const header = c.req.header('Authorization');
		if (!header?.startsWith('Bearer ')) {
			throw AppError.unauthorized('Missing or invalid authorization header');
		}

		const token = header.slice(7);
		try {
			const payload = await tokenUtils.verifyAccessToken(token);
			if (payload.type !== 'access') {
				throw AppError.unauthorized('Invalid token type');
			}
			if (authService) {
				if (
					options.deferRevocationToRateLimit &&
					payload.sid &&
					typeof authService.isSessionActiveInDb === 'function'
				) {
					if (!(await authService.isSessionActiveInDb(payload.sub, payload.sid))) {
						throw AppError.unauthorized('Authentication was lost. Please sign in again.');
					}
					c.set('pendingSessionRevocation', {
						userId: payload.sub,
						sessionId: payload.sid,
						authService,
					} satisfies PendingSessionRevocationCheck);
				} else if (!(await authService.isAccessSessionActive(payload.sub, payload.sid))) {
					throw AppError.unauthorized('Authentication was lost. Please sign in again.');
				}
			}
			c.set('userId', payload.sub);
			c.set('userRole', payload.role);
			c.set('sessionId', payload.sid ?? null);
		} catch (err) {
			if (err instanceof AppError) throw err;
			throw AppError.unauthorized('Invalid or expired token');
		}

		await next();
	};
}

export function requireAdmin(c: Context, next: Next) {
	const role = c.get('userRole') as string;
	if (role !== 'admin') {
		throw AppError.forbidden('Admin access required');
	}
	return next();
}
