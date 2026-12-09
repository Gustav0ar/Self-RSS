import type { Database as BunDatabase } from 'bun:sqlite';
import { eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { userPreferences } from '../db/schema.js';

const PREFERENCES_BY_USER_SQL = `
	SELECT user_id AS userId,
		theme,
		font_family AS fontFamily,
		text_size AS textSize,
		density,
		default_sort AS defaultSort,
		hide_read AS hideRead,
		keyboard_shortcuts_enabled AS keyboardShortcutsEnabled,
		auto_mark_read_mode AS autoMarkReadMode,
		accent_color AS accentColor,
		created_at AS createdAt,
		updated_at AS updatedAt
	FROM user_preferences
	WHERE user_id = ?
	LIMIT 1
`;

interface RawPreferencesRow {
	userId: string;
	theme: string;
	fontFamily: string;
	textSize: number;
	density: string;
	defaultSort: string;
	hideRead: number;
	keyboardShortcutsEnabled: number;
	autoMarkReadMode: string;
	accentColor: string;
	createdAt: number;
	updatedAt: number;
}

export class PreferencesRepository {
	constructor(private db: Database) {}

	async findByUserId(userId: string) {
		const sqlite = (this.db as { $client?: BunDatabase }).$client;
		if (sqlite && typeof sqlite.query === 'function') {
			const row = sqlite.query(PREFERENCES_BY_USER_SQL).get(userId) as RawPreferencesRow | null;
			if (!row) return undefined;
			return {
				...row,
				hideRead: Boolean(row.hideRead),
				keyboardShortcutsEnabled: Boolean(row.keyboardShortcutsEnabled),
				createdAt: new Date(row.createdAt * 1000),
				updatedAt: new Date(row.updatedAt * 1000),
			};
		}
		return this.db.query.userPreferences.findFirst({
			where: eq(userPreferences.userId, userId),
		});
	}

	async upsert(
		userId: string,
		data: Partial<{
			theme: string;
			fontFamily: string;
			textSize: number;
			density: string;
			defaultSort: string;
			hideRead: boolean;
			keyboardShortcutsEnabled: boolean;
			autoMarkReadMode: string;
			accentColor: string;
		}>,
	) {
		const [prefs] = await this.db
			.insert(userPreferences)
			.values({ userId, ...data, updatedAt: new Date() })
			.onConflictDoUpdate({
				target: userPreferences.userId,
				set: { ...data, updatedAt: new Date() },
			})
			.returning();
		return prefs!;
	}
}
