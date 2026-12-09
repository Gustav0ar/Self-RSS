import { createHmac, timingSafeEqual } from 'node:crypto';
import type { JWTPayload } from 'jose';

export interface TokenPayload extends JWTPayload {
	sub: string;
	role: string;
	type: 'access' | 'refresh';
	sid?: string;
}

const HS256_HEADER_B64 = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url');
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function parseExpiry(exp: string): number {
	const match = exp.match(/^(\d+)([smhd])$/);
	if (!match) throw new Error(`Invalid expiry format: ${exp}`);
	const value = Number.parseInt(match[1]!, 10);
	const unit = match[2]!;
	const multipliers: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
	return value * (multipliers[unit] ?? 60);
}

/** Sign an HS256 JWT synchronously using native HMAC-SHA256 (avoids async WebCrypto key import). */
function signHs256(payload: Record<string, unknown>, secret: Buffer): string {
	const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
	const signingInput = `${HS256_HEADER_B64}.${encodedPayload}`;
	const signature = createHmac('sha256', secret).update(signingInput).digest('base64url');
	return `${signingInput}.${signature}`;
}

/** Verify an HS256 JWT with constant-time MAC comparison and strict RFC 7519 claim validation. */
function verifyHs256(token: string, secret: Buffer): TokenPayload {
	if (typeof token !== 'string' || token.length === 0) {
		throw new Error('Invalid JWT');
	}
	const dot1 = token.indexOf('.');
	if (dot1 <= 0) throw new Error('Invalid JWT');
	const dot2 = token.indexOf('.', dot1 + 1);
	if (dot2 <= dot1 + 1 || token.indexOf('.', dot2 + 1) !== -1) {
		throw new Error('Invalid JWT');
	}

	const headerB64 = token.slice(0, dot1);
	const payloadB64 = token.slice(dot1 + 1, dot2);
	const signatureB64 = token.slice(dot2 + 1);
	const isStandardHeader = headerB64 === HS256_HEADER_B64;
	if (
		!signatureB64 ||
		(!isStandardHeader && !BASE64URL_RE.test(headerB64)) ||
		!BASE64URL_RE.test(payloadB64) ||
		!BASE64URL_RE.test(signatureB64)
	) {
		throw new Error('Invalid JWT encoding');
	}

	const providedSig = Buffer.from(signatureB64, 'base64url');
	const expectedSig = createHmac('sha256', secret).update(token.slice(0, dot2)).digest();
	if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
		throw new Error('JWT signature verification failed');
	}

	if (!isStandardHeader) {
		const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as {
			alg?: unknown;
			crit?: unknown;
		};
		if (
			!header ||
			typeof header !== 'object' ||
			header.alg !== 'HS256' ||
			header.crit !== undefined
		) {
			throw new Error('Unsupported JWT algorithm');
		}
	}

	const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<
		string,
		unknown
	>;
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
		throw new Error('Invalid JWT payload');
	}

	const nowSeconds = Math.floor(Date.now() / 1000);
	if (
		typeof payload.sub !== 'string' ||
		typeof payload.type !== 'string' ||
		typeof payload.jti !== 'string' ||
		typeof payload.exp !== 'number' ||
		!Number.isFinite(payload.exp)
	) {
		throw new Error('Missing required JWT claims');
	}
	if (payload.exp <= nowSeconds) {
		throw new Error('JWT expired');
	}
	if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || payload.nbf > nowSeconds)) {
		throw new Error('JWT not yet valid');
	}

	return payload as TokenPayload;
}

export function createTokenUtils(
	jwtSecret: string,
	jwtRefreshSecret: string,
	accessExpiry: string,
	refreshExpiry: string,
) {
	const accessSecret = Buffer.from(jwtSecret, 'utf8');
	const refreshSecret = Buffer.from(jwtRefreshSecret, 'utf8');
	const accessSeconds = parseExpiry(accessExpiry);
	const refreshSeconds = parseExpiry(refreshExpiry);

	return {
		async signAccessToken(userId: string, role: string, sessionId?: string): Promise<string> {
			const iat = Math.floor(Date.now() / 1000);
			return signHs256(
				{
					sub: userId,
					role,
					type: 'access',
					...(sessionId ? { sid: sessionId } : {}),
					jti: crypto.randomUUID(),
					iat,
					exp: iat + accessSeconds,
				},
				accessSecret,
			);
		},

		async signRefreshToken(userId: string, role: string): Promise<string> {
			const iat = Math.floor(Date.now() / 1000);
			return signHs256(
				{
					sub: userId,
					role,
					type: 'refresh',
					jti: crypto.randomUUID(),
					iat,
					exp: iat + refreshSeconds,
				},
				refreshSecret,
			);
		},

		async verifyAccessToken(token: string): Promise<TokenPayload> {
			return verifyHs256(token, accessSecret);
		},

		async verifyRefreshToken(token: string): Promise<TokenPayload> {
			return verifyHs256(token, refreshSecret);
		},

		accessExpiresIn: accessSeconds,
		refreshExpiresIn: refreshSeconds,
	};
}

export type TokenUtils = ReturnType<typeof createTokenUtils>;
