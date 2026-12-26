import type { ReadingSettings } from '../validation/preferences.js';

// The browser needs these before preferences load, without running the API validators.
export const readingDefaults = {
	olderDays: 0,
	muteUntil: {},
	cacheLimitMb: 500,
	downloadPolicy: 'any' as const,
	groupDuplicates: true,
	readGroupedCopies: false,
	mutedKeywords: [],
	mutedAuthors: [],
	savedSearches: [],
	feedModes: {},
};

export const defaultReadingSettings: ReadingSettings = readingDefaults;
