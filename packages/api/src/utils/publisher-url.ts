import { type DefaultTreeAdapterTypes, parseFragment, serialize } from 'parse5';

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

/** Resolves a publisher URL against pre-normalized base URLs, allowing only http/https. */
export function resolvePublisherUrlWithBases(
	rawValue: unknown,
	bases: readonly string[],
): string | null {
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

/** Resolves all valid candidates in a srcset attribute against pre-normalized base URLs. */
export function resolvePublisherSrcsetWithBases(
	value: string,
	bases: readonly string[],
): string | null {
	if (!value) return null;
	const entries = value.split(',');
	const resolved: string[] = [];
	for (let i = 0; i < entries.length; i += 1) {
		const trimmed = entries[i]!.trim();
		if (!trimmed) continue;
		const parts = trimmed.split(WHITESPACE_SPLIT);
		const url = parts[0];
		const absolute = resolvePublisherUrlWithBases(url, bases);
		if (!absolute) continue;
		if (parts.length > 1) {
			parts[0] = absolute;
			resolved.push(parts.join(' '));
		} else {
			resolved.push(absolute);
		}
	}
	return resolved.length > 0 ? resolved.join(', ') : null;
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

function isParse5Element(
	node: DefaultTreeAdapterTypes.ChildNode,
): node is DefaultTreeAdapterTypes.Element {
	return 'tagName' in node && 'attrs' in node;
}

function resolveParse5Subtree(
	nodes: DefaultTreeAdapterTypes.ChildNode[],
	bases: readonly string[],
): void {
	for (let i = 0; i < nodes.length; i += 1) {
		const node = nodes[i]!;
		if (!isParse5Element(node)) continue;

		if (node.attrs.length > 0) {
			let writeIdx = 0;
			for (let a = 0; a < node.attrs.length; a += 1) {
				const attr = node.attrs[a]!;
				const name = attr.name;
				if (URL_ATTRIBUTE_SET.has(name)) {
					const resolved = resolvePublisherUrlWithBases(attr.value, bases);
					if (resolved) {
						attr.value = resolved;
						node.attrs[writeIdx++] = attr;
					}
				} else if (SRCSET_ATTRIBUTE_SET.has(name)) {
					const resolved = resolvePublisherSrcsetWithBases(attr.value, bases);
					if (resolved) {
						attr.value = resolved;
						node.attrs[writeIdx++] = attr;
					}
				} else {
					node.attrs[writeIdx++] = attr;
				}
			}
			node.attrs.length = writeIdx;
		}

		if (node.childNodes && node.childNodes.length > 0) {
			resolveParse5Subtree(node.childNodes, bases);
		}
	}
}

export function resolvePublisherHtmlUrls(html: string, ...baseCandidates: unknown[]): string {
	if (!html.trim() || !html.includes('<')) return html;
	const bases = normalizeBaseCandidates(baseCandidates);
	const fragment = parseFragment(html);
	resolveParse5Subtree(fragment.childNodes, bases);
	return serialize(fragment);
}
