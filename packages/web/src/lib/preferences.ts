export const FONT_FAMILY_OPTIONS = [
	{ label: 'Inter', value: 'Inter' },
	{ label: 'System UI', value: 'system-ui' },
	{ label: 'Arial', value: 'Arial' },
	{ label: 'Verdana', value: 'Verdana' },
	{ label: 'Georgia', value: 'Georgia' },
	{ label: 'Times New Roman', value: 'Times New Roman' },
	{ label: 'Courier New', value: 'Courier New' },
] as const;

const GENERIC_FONT_FAMILIES = new Set([
	'serif',
	'sans-serif',
	'monospace',
	'cursive',
	'fantasy',
	'system-ui',
]);

export type DisplayDensityPreference = 'comfortable' | 'compact';
export type SortPreference = 'latest' | 'oldest';
export type AutoMarkReadPreference = 'disabled' | 'on_open';

export const ACCENT_COLOR_OPTIONS = [
	{ value: 'indigo', light: '#4f46e5', dark: '#8b5cf6' },
	{ value: 'violet', light: '#7c3aed', dark: '#a78bfa' },
	{ value: 'rose', light: '#e11d48', dark: '#fb7185' },
	{ value: 'amber', light: '#d97706', dark: '#fbbf24' },
	{ value: 'emerald', light: '#059669', dark: '#34d399' },
	{ value: 'sky', light: '#0284c7', dark: '#38bdf8' },
] as const;

export type AccentColor = (typeof ACCENT_COLOR_OPTIONS)[number]['value'];

export function isAccentColor(value: unknown): value is AccentColor {
	return typeof value === 'string' && ACCENT_COLOR_OPTIONS.some((option) => option.value === value);
}

export function normalizeAccentColor(value?: string | null): AccentColor {
	return isAccentColor(value) ? value : 'indigo';
}

export function normalizeDensityPreference(value?: string | null): DisplayDensityPreference {
	return value === 'compact' ? 'compact' : 'comfortable';
}

export function normalizeSortPreference(value?: string | null): SortPreference {
	return value === 'oldest' ? 'oldest' : 'latest';
}

export function normalizeAutoMarkReadPreference(value?: string | null): AutoMarkReadPreference {
	// Both legacy automatic modes now wait for completion. Keep the existing wire value.
	return value === 'disabled' ? 'disabled' : 'on_open';
}

export function fontFamilyCss(value?: string | null) {
	const family = value?.trim() || 'Inter';
	if (family.includes(',')) {
		return family;
	}
	if (GENERIC_FONT_FAMILIES.has(family)) {
		return `${family}, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
	}
	const escaped = family.replaceAll('"', '\\"');
	return `"${escaped}", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
}

const ARTICLE_LIST_PREF_HINT_KEY = 'self-feed-article-list-pref-hint-v1';

export interface ArticleListPrefHint {
	hideRead: boolean;
	defaultSort: SortPreference;
}

/** Synchronous local hint so cold boot can fetch `/articles` in parallel with `/preferences`. */
export function readArticleListPrefHint(): ArticleListPrefHint {
	try {
		const raw = localStorage.getItem(ARTICLE_LIST_PREF_HINT_KEY);
		if (raw) {
			const parsed = JSON.parse(raw) as { hideRead?: unknown; defaultSort?: unknown };
			return {
				hideRead: parsed.hideRead === true,
				defaultSort: normalizeSortPreference(
					typeof parsed.defaultSort === 'string' ? parsed.defaultSort : null,
				),
			};
		}
	} catch {
		// Ignore unavailable storage and fall back to server defaults.
	}
	return { hideRead: false, defaultSort: 'latest' };
}

export function writeArticleListPrefHint(prefs: {
	hideRead?: boolean;
	defaultSort?: string | null;
}): void {
	try {
		const current = readArticleListPrefHint();
		const next: ArticleListPrefHint = {
			hideRead: prefs.hideRead ?? current.hideRead,
			defaultSort:
				prefs.defaultSort !== undefined
					? normalizeSortPreference(prefs.defaultSort)
					: current.defaultSort,
		};
		localStorage.setItem(ARTICLE_LIST_PREF_HINT_KEY, JSON.stringify(next));
	} catch {
		// Best-effort hint.
	}
}
