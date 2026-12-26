import { z } from 'zod';
import { readingDefaults as defaults } from '../domain/reading.js';

export const accentColorSchema = z.enum(['indigo', 'violet', 'rose', 'amber', 'emerald', 'sky']);
export type AccentColorValue = z.infer<typeof accentColorSchema>;

const terms = z.array(z.string().trim().min(1).max(100)).max(100);
export const readingSettingsSchema = z.object({
	olderDays: z.number().int().min(0).max(3650).default(defaults.olderDays),
	muteUntil: z
		.record(z.string().max(110), z.number().int().positive().safe())
		.refine((entries) => Object.keys(entries).length <= 200)
		.default(defaults.muteUntil),
	cacheLimitMb: z.number().int().min(1).max(2000).default(defaults.cacheLimitMb),
	downloadPolicy: z.enum(['any', 'wifi', 'manual']).default(defaults.downloadPolicy),
	groupDuplicates: z.boolean().default(defaults.groupDuplicates),
	readGroupedCopies: z.boolean().default(defaults.readGroupedCopies),
	mutedKeywords: terms.default(defaults.mutedKeywords),
	mutedAuthors: terms.default(defaults.mutedAuthors),
	savedSearches: terms.default(defaults.savedSearches),
	feedModes: z
		.record(z.string().uuid(), z.enum(['full', 'excerpt', 'original']))
		.default(defaults.feedModes),
});
export type ReadingSettings = z.infer<typeof readingSettingsSchema>;

export const updatePreferencesSchema = z.object({
	reading: readingSettingsSchema.optional(),
	readingBase: readingSettingsSchema.optional(),
	theme: z.enum(['light', 'dark', 'amoled', 'system']).optional(),
	fontFamily: z.string().min(1).max(100).optional(),
	textSize: z.number().int().min(12).max(24).optional(),
	density: z.enum(['comfortable', 'compact']).optional(),
	defaultSort: z.enum(['latest', 'oldest']).optional(),
	hideRead: z.boolean().optional(),
	keyboardShortcutsEnabled: z.boolean().optional(),
	autoMarkReadMode: z.enum(['disabled', 'on_navigate', 'on_open']).optional(),
	accentColor: accentColorSchema.optional(),
});

export type UpdatePreferencesInput = z.infer<typeof updatePreferencesSchema>;
