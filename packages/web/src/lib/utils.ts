import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
	return twMerge(clsx(inputs));
}

/** Return a normalized http(s) URL string, or null for unsafe or malformed values. */
export function toSafeExternalUrl(rawUrl: string | null | undefined): string | null {
	if (!rawUrl) return null;
	try {
		const target = new URL(rawUrl.trim());
		if (target.protocol !== 'https:' && target.protocol !== 'http:') {
			return null;
		}
		return target.href;
	} catch {
		return null;
	}
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MONTH_MS = 30 * DAY_MS;
const YEAR_MS = 365 * DAY_MS;

function formatDistancePhrase(absMs: number): string {
	if (absMs < 30_000) return 'less than a minute';
	const minutes = Math.round(absMs / MINUTE_MS);
	if (minutes < 2) return '1 minute';
	if (minutes < 45) return `${minutes} minutes`;
	if (minutes < 90) return 'about 1 hour';
	if (absMs < 24 * HOUR_MS) {
		const hours = Math.round(absMs / HOUR_MS);
		return hours <= 1 ? 'about 1 hour' : `about ${hours} hours`;
	}
	if (absMs < 42 * HOUR_MS) return '1 day';
	if (absMs < 30 * DAY_MS) return `${Math.round(absMs / DAY_MS)} days`;
	if (absMs < 45 * DAY_MS) return 'about 1 month';
	if (absMs < 60 * DAY_MS) return 'about 2 months';
	if (absMs < YEAR_MS) {
		const months = Math.max(2, Math.round(absMs / MONTH_MS));
		return `${months} months`;
	}
	const years = Math.floor(absMs / YEAR_MS);
	const remMonths = (absMs % YEAR_MS) / MONTH_MS;
	if (remMonths < 3) return years === 1 ? 'about 1 year' : `about ${years} years`;
	if (remMonths < 9) return years === 1 ? 'over 1 year' : `over ${years} years`;
	return `almost ${years + 1} years`;
}

/** Format an ISO timestamp as relative time, returning null for missing or invalid dates. */
export function formatRelativeTime(value: string | null | undefined): string | null {
	if (!value) return null;
	const timestamp = Date.parse(value);
	if (Number.isNaN(timestamp)) return null;
	const diffMs = Date.now() - timestamp;
	const phrase = formatDistancePhrase(Math.abs(diffMs));
	return diffMs >= 0 ? `${phrase} ago` : `in ${phrase}`;
}
