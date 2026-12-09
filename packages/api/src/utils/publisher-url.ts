import { JSDOM, VirtualConsole } from 'jsdom';

const virtualConsole = new VirtualConsole();
const publisherDom = new JSDOM('', { virtualConsole });
const publisherDocument = publisherDom.window.document;

const URL_ATTRIBUTES = [
	'href',
	'src',
	'poster',
	'data-src',
	'data-lazy-src',
	'data-original',
	'data-original-src',
	'data-video-url',
	'data-embed-url',
] as const;

const SRCSET_ATTRIBUTES = ['srcset', 'data-srcset', 'data-lazy-srcset'] as const;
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

export function resolvePublisherUrl(
	rawValue: unknown,
	...baseCandidates: unknown[]
): string | null {
	if (typeof rawValue !== 'string') return null;
	const raw = rawValue.trim();
	if (!raw) return null;

	// Fast-path already absolute http/https URLs without allocating a bases array.
	if (raw.startsWith('http://') || raw.startsWith('https://')) {
		try {
			const parsed = new URL(raw);
			if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
		} catch {
			// Fall through to base resolution.
		}
	}

	const bases = normalizeBaseCandidates(baseCandidates);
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

/** Resolves relative publisher URLs on a single DOM element in place. */
export function resolvePublisherUrlsOnElement(element: Element, bases: readonly string[]): void {
	if (!element.hasAttributes()) return;
	for (const attribute of URL_ATTRIBUTES) {
		const raw = element.getAttribute(attribute);
		if (raw == null) continue;
		const resolved = resolvePublisherUrl(raw, ...bases);
		if (resolved) {
			if (resolved !== raw) element.setAttribute(attribute, resolved);
		} else {
			element.removeAttribute(attribute);
		}
	}
	for (const attribute of SRCSET_ATTRIBUTES) {
		const value = element.getAttribute(attribute);
		if (!value) continue;
		const resolved = value
			.split(',')
			.map((entry) => {
				const [url, ...descriptor] = entry.trim().split(WHITESPACE_SPLIT);
				const absolute = resolvePublisherUrl(url, ...bases);
				return absolute ? [absolute, ...descriptor].join(' ') : null;
			})
			.filter((entry): entry is string => entry != null)
			.join(', ');
		if (resolved) element.setAttribute(attribute, resolved);
		else element.removeAttribute(attribute);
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
