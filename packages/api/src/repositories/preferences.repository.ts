import type { Database as BunDatabase } from 'bun:sqlite';
import {
	defaultReadingSettings,
	type ReadingSettings,
	readingSettingsSchema,
} from '@self-feed/shared';
import { eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { userPreferences } from '../db/schema.js';
import { AppError } from '../middleware/errors.js';

const PREFERENCES_BY_USER_SQL = `
	SELECT user_id AS userId,
		theme,
		reading,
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
	reading: string | null;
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
				reading: row.reading ? (JSON.parse(row.reading) as ReadingSettings) : null,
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
		input: Partial<
			Omit<typeof userPreferences.$inferInsert, 'userId' | 'createdAt' | 'updatedAt'>
		> & { readingBase?: ReadingSettings },
	) {
		const { readingBase, ...patch } = input;
		return this.db.transaction(
			(tx) => {
				if (readingBase && patch.reading) {
					const current =
						tx
							.select({ reading: userPreferences.reading })
							.from(userPreferences)
							.where(eq(userPreferences.userId, userId))
							.get()?.reading ?? defaultReadingSettings;
					patch.reading = mergeReadingSettings(
						readingSettingsSchema.parse(current),
						readingBase,
						patch.reading,
					);
				}
				return tx
					.insert(userPreferences)
					.values({ userId, ...patch, updatedAt: new Date() })
					.onConflictDoUpdate({
						target: userPreferences.userId,
						set: { ...patch, updatedAt: new Date() },
					})
					.returning()
					.get();
			},
			{ behavior: 'immediate' },
		);
	}
}

// Apply only the edits made to the device's snapshot. Concurrent explicit
// choices of the same setting are ordered by commit time.
function mergeReadingSettings(
	current: ReadingSettings,
	base: ReadingSettings,
	next: ReadingSettings,
) {
	function terms(key: 'mutedAuthors' | 'mutedKeywords' | 'savedSearches') {
		const before = new Set(base[key]);
		const after = new Set(next[key]);
		const result = new Set(current[key]);
		for (const term of before) if (!after.has(term)) result.delete(term);
		for (const term of after) if (!before.has(term)) result.add(term);
		return [...result];
	}
	const feedModes = { ...current.feedModes };
	for (const id of new Set([...Object.keys(base.feedModes), ...Object.keys(next.feedModes)])) {
		const value = next.feedModes[id];
		if (base.feedModes[id] === value) continue;
		if (value) feedModes[id] = value;
		else delete feedModes[id];
	}
	const muteUntil = { ...current.muteUntil };
	for (const key of new Set([...Object.keys(base.muteUntil), ...Object.keys(next.muteUntil)])) {
		const at = next.muteUntil[key];
		if (base.muteUntil[key] === at) continue;
		if (at) muteUntil[key] = at;
		else delete muteUntil[key];
	}
	const mutedAuthors = terms('mutedAuthors'),
		mutedKeywords = terms('mutedKeywords');
	const keys = new Set([
		...mutedAuthors.map((s) => `author:${s}`),
		...mutedKeywords.map((s) => `keyword:${s}`),
	]);
	for (const key of Object.keys(muteUntil)) if (!keys.has(key)) delete muteUntil[key];
	const merged = readingSettingsSchema.safeParse({
		cacheLimitMb:
			base.cacheLimitMb === next.cacheLimitMb ? current.cacheLimitMb : next.cacheLimitMb,
		downloadPolicy:
			base.downloadPolicy === next.downloadPolicy ? current.downloadPolicy : next.downloadPolicy,
		muteUntil,
		olderDays: base.olderDays === next.olderDays ? current.olderDays : next.olderDays,
		readGroupedCopies:
			base.readGroupedCopies === next.readGroupedCopies
				? current.readGroupedCopies
				: next.readGroupedCopies,
		groupDuplicates:
			base.groupDuplicates === next.groupDuplicates
				? current.groupDuplicates
				: next.groupDuplicates,
		mutedAuthors,
		mutedKeywords,
		savedSearches: terms('savedSearches'),
		feedModes,
	});
	if (!merged.success)
		throw AppError.conflict('The merged reading list exceeds its limit. Refresh preferences.');
	return merged.data;
}
