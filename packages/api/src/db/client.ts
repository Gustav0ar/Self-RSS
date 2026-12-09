import { Database as BunDatabase } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import * as schema from './schema.js';

let dbInstance: ReturnType<typeof drizzle<typeof schema>> | null = null;
let sqliteClient: BunDatabase | null = null;

export function getDb(databaseUrl?: string) {
	if (dbInstance) return dbInstance;

	const path = databaseUrl ?? process.env.DATABASE_URL ?? 'data/rss.db';
	// Normalize path if it starts with sqlite:// or file:
	const normalizedPath = path.replace(/^sqlite:\/\//, '').replace(/^file:/, '');

	try {
		mkdirSync(dirname(normalizedPath), { recursive: true });
	} catch {
		// Ignore if directory exists or in-memory
	}

	sqliteClient = new BunDatabase(normalizedPath);
	sqliteClient.exec('PRAGMA journal_mode = WAL;');
	sqliteClient.exec('PRAGMA synchronous = NORMAL;');
	sqliteClient.exec('PRAGMA foreign_keys = ON;');
	sqliteClient.exec('PRAGMA busy_timeout = 5000;');
	sqliteClient.exec('PRAGMA cache_size = -32000;');
	sqliteClient.exec('PRAGMA temp_store = MEMORY;');
	if (normalizedPath !== ':memory:') {
		sqliteClient.exec('PRAGMA mmap_size = 268435456;');
	}
	// Populate SQLite planner statistics on connect so indexed joins and IN(...) lookups
	// pick primary-key plans immediately instead of scanning full user tables.
	try {
		sqliteClient.exec('PRAGMA optimize = 0x10002;');
	} catch {
		// Ignore on older SQLite builds that reject extended optimize flags.
	}

	dbInstance = drizzle(sqliteClient, { schema });
	return dbInstance;
}

export function getRawDb(): BunDatabase | null {
	return sqliteClient;
}

export async function closeDb() {
	if (sqliteClient) {
		try {
			sqliteClient.exec('PRAGMA optimize;');
		} catch {
			// Ignore if database is already closing or read-only.
		}
		sqliteClient.close();
		sqliteClient = null;
		dbInstance = null;
	}
}

export type Database = ReturnType<typeof getDb>;
