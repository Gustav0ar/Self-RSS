import type { Database as BunDatabase } from 'bun:sqlite';
import type { Database } from '../db/client.js';

interface DrizzleInternalDb {
	$client?: BunDatabase;
	session?: {
		logger?: {
			constructor?: {
				name?: string;
			};
		};
	};
}

/**
 * Returns the underlying `bun:sqlite` handle for cached prepared statements when
 * running against a real Bun SQLite database without a custom Drizzle query logger.
 */
export function getFastSqliteClient(db: Database): BunDatabase | null {
	const internal = db as unknown as DrizzleInternalDb;
	const client = internal.$client;
	if (!client || typeof client.query !== 'function') return null;
	const loggerName = internal.session?.logger?.constructor?.name;
	if (loggerName && loggerName !== 'NoopLogger') return null;
	return client;
}

export function fromUnixSeconds(value: number | null | undefined): Date | null {
	return value == null ? null : new Date(value * 1000);
}

export function fromRequiredUnixSeconds(value: number): Date {
	return new Date(value * 1000);
}

export function toUnixSeconds(value: Date): number {
	return Math.floor(value.getTime() / 1000);
}
