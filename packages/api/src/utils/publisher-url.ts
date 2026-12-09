import { JSDOM, VirtualConsole } from 'jsdom';

const virtualConsole = new VirtualConsole();
const publisherDom = new JSDOM('', { virtualConsole });
const publisherDocument = publisherDom.window.document;

const URL_ATTRIBUTE_SET = new Set<string>([
	'href',
	'src',
	'poster',
	'data-src',
	'data-lazy-src',
	'data-original',
	'data-original-src',
	'data-video-url',
	'data-embed-url',
]);

const SRCSET_ATTRIBUTE_SET = new Set<string>(['srcset', 'data-srcset', 'data-lazy-srcset']);
const WHITESPACE_SPLIT = /\s+/;

export function normalizeBaseCandidates(baseCandidates: readonly unknown[]): string[] {
	const bases: string[] = [];
	for (const candidate of baseCandidates) {
		if (typeof candidate === 'string') {
			const trimmed = candidate.trim();
			if (trimmed) bases.push(trimmed);
		}
	}
	return bases;
}

function resolvePublisherUrlWithBases(rawValue: unknown, bases: readonly string[]): string | null {
	if (typeof rawValue !== 'string') return null;
	const raw = rawValue.trim();
	if (!raw) return null;

	// Fast-path already absolute http/https URLs without touching base candidates.
	if (raw.startsWith('http://') || raw.startsWith('https://')) {
		try {
			const parsed = new URL(raw);
			if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
		} catch {
			// Fall through to base resolution.
		}
	}

	for (let i = -1; i < bases.length; i += 1) {
		try {
			const parsed = i === -1 ? new URL(raw) : new URL(raw, bases[i]);
			if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
		} catch {
			// Try the next publisher-provided base URL.
		}
	}
	return null;
}

export function resolvePublisherUrl(
	rawValue: unknown,
	...baseCandidates: unknown[]
): string | null {
	if (typeof rawValue !== 'string') return null;
	const raw = rawValue.trim();
	if (!raw) return null;

	if (raw.startsWith('http://') || raw.startsWith('https://')) {
		try {
			const parsed = new URL(raw);
			if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
		} catch {
			// Fall through to base resolution.
		}
	}

	return resolvePublisherUrlWithBases(raw, normalizeBaseCandidates(baseCandidates));
}

/** Resolves relative publisher URLs on a single DOM element in place. */
export function resolvePublisherUrlsOnElement(element: Element, bases: readonly string[]): void {
	if (!element.hasAttributes()) return;
	// Snapshot names before mutating attributes so removals never skip entries.
	const attrs = element.attributes;
	let toRemove: string[] | null = null;
	for (let i = 0; i < attrs.length; i += 1) {
		const attr = attrs[i]!;
		const name = attr.name;
		if (URL_ATTRIBUTE_SET.has(name)) {
			const raw = attr.value;
			const resolved = resolvePublisherUrlWithBases(raw, bases);
			if (resolved) {
				if (resolved !== raw) attr.value = resolved;
			} else {
				if (!toRemove) toRemove = [];
				toRemove.push(name);
			}
		} else if (SRCSET_ATTRIBUTE_SET.has(name)) {
			const value = attr.value;
			if (!value) continue;
			const resolved = value
				.split(',')
				.map((entry) => {
					const [url, ...descriptor] = entry.trim().split(WHITESPACE_SPLIT);
					const absolute = resolvePublisherUrlWithBases(url, bases);
					return absolute ? [absolute, ...descriptor].join(' ') : null;
				})
				.filter((entry): entry is string => entry != null)
				.join(', ');
			if (resolved) {
				attr.value = resolved;
			} else {
				if (!toRemove) toRemove = [];
				toRemove.push(name);
			}
		}
	}
	if (toRemove) {
		for (const name of toRemove) element.removeAttribute(name);
	}
}

export function resolvePublisherHtmlUrls(html: string, ...baseCandidates: unknown[]): string {
	if (!html.trim() || !html.includes('<')) return html;
	const bases = normalizeBaseCandidates(baseCandidates);
	// Reuse one lightweight parsing document. Constructing a JSDOM for every feed
	// item leaves a large native allocator footprint even after window.close().
	const template = publisherDocument.createElement('template');
	template.innerHTML = html;

	try {
		for (const element of template.content.querySelectorAll('*')) {
			resolvePublisherUrlsOnElement(element, bases);
		}
		return template.innerHTML;
	} finally {
		template.replaceChildren();
	}
}
