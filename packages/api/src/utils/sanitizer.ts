import { extractArticleContentFromPageHtml } from './html-article-extractor.js';
import {
	type ExtractedHtmlMedia,
	getProviderFromUrl,
	normalizeMediaUrlCandidate,
	parseDimension,
	sanitizeAndExtractFeedHtml as sanitizeAndExtractFeedHtmlCore,
	sanitizeHtmlFast,
	toEmbedUrl,
	VIDEO_LOADER_PLACEHOLDER_PATH,
} from './html-sanitizer.js';
import { normalizeBaseCandidates } from './publisher-url.js';
import { NAMED_HTML_ENTITIES } from './sanitizer-policy.js';

const MEDIA_EXTRACTION_CANDIDATE_REGEX = /<(?:img|iframe|video|source|a)\b/i;
const AUDIO_TAG_REGEX = /<audio\b[^>]*>/gi;
const LAZY_EMBED_TAG_REGEX =
	/<[^>]+(?:rll-youtube-player|rll-vimeo-player|rll-video-player|data-(?:video-url|embed-url)\s*=)[^>]*>/gi;
const LAZY_EMBED_CLASS_REGEX = /\b(?:rll-youtube-player|rll-vimeo-player|rll-video-player)\b/i;
const LAZY_EMBED_SOURCE_ATTRS = ['data-src', 'data-video-url', 'data-embed-url'];
const VIDEO_LOADER_PLACEHOLDER_TAG_REGEX = new RegExp(
	`<img[^>]+${VIDEO_LOADER_PLACEHOLDER_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^>]*>`,
	'gi',
);
const SCRIPT_STYLE_TAG_REGEX = /<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi;
const TEXT_BOUNDARY_TAG_REGEX =
	/<\/?(?:address|article|aside|blockquote|br|dd|details|div|dl|dt|figcaption|figure|footer|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)\b[^>]*>/gi;
const HTML_TAG_REGEX = /<\/?[a-zA-Z][^>]*>/g;
const WHITESPACE_REGEX = /\s+/g;
const HTML_ENTITY_REGEX = /&(#\d+|#x[\da-f]+|[a-z][a-z0-9]+);/gi;
const IMG_TAG_REGEX = /<img\b[^>]*>/gi;
const HERO_IMAGE_ATTRS = ['src', 'data-src', 'data-lazy-src', 'data-original', 'data-original-src'];
const HERO_IMAGE_SRCSET_ATTRS = ['srcset', 'data-srcset', 'data-lazy-srcset'];

const TAG_ATTRIBUTE_REGEX_CACHE = new Map<string, RegExp>();
const IFRAME_SRC_REGEX = /<iframe[^>]+src=["']([^"']+)["'][^>]*>/gi;
const VIDEO_SRC_REGEX = /<(video|source)[^>]+src=["']([^"']+)["'][^>]*>/gi;
const ANCHOR_HREF_REGEX = /<a[^>]+href=["']([^"']+)["'][^>]*>/gi;
const WIDTH_ATTR_REGEX = /width=["']?(\d+)/i;
const HEIGHT_ATTR_REGEX = /height=["']?(\d+)/i;

function normalizeHtmlInput(value: unknown, seen = new Set<unknown>()): string {
	if (typeof value === 'string') {
		return value;
	}

	if (value == null) {
		return '';
	}

	if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
		return String(value);
	}

	if (Array.isArray(value)) {
		return value
			.map((item) => normalizeHtmlInput(item, seen))
			.filter(Boolean)
			.join(' ');
	}

	if (typeof value === 'object') {
		if (seen.has(value)) {
			return '';
		}

		seen.add(value);
		const normalized = Object.values(value as Record<string, unknown>)
			.map((item) => normalizeHtmlInput(item, seen))
			.filter(Boolean)
			.join(' ');
		seen.delete(value);
		return normalized;
	}

	return '';
}

export function sanitizeHtml(dirty: unknown): string {
	const normalizedHtml = normalizeHtmlInput(dirty);
	if (!normalizedHtml.includes('<')) return normalizedHtml;
	return sanitizeHtmlFast(normalizedHtml);
}

/** Sanitizes HTML and resolves relative publisher URLs in a single WHATWG parse5 pass. */
export function sanitizeAndResolveHtml(dirty: unknown, ...baseCandidates: unknown[]): string {
	const normalizedHtml = normalizeHtmlInput(dirty);
	if (!normalizedHtml.includes('<')) return normalizedHtml;
	return sanitizeHtmlFast(normalizedHtml, normalizeBaseCandidates(baseCandidates));
}

/** Sanitizes HTML, resolves relative publisher URLs, extracts text, and collects media in one pass. */
export function sanitizeAndExtractFeedHtml(
	dirty: unknown,
	bases: readonly string[],
): { html: string; text: string; media: ExtractedHtmlMedia[] } {
	const normalizedHtml = normalizeHtmlInput(dirty);
	return sanitizeAndExtractFeedHtmlCore(normalizedHtml, bases);
}

export function hasRichMedia(html: unknown): boolean {
	const normalizedHtml = normalizeHtmlInput(html);
	if (!normalizedHtml.trim()) return false;
	const cleanedHtml = normalizedHtml.replace(VIDEO_LOADER_PLACEHOLDER_TAG_REGEX, '');
	if (extractMediaFromHtml(cleanedHtml).length > 0) {
		return true;
	}
	for (const match of cleanedHtml.matchAll(AUDIO_TAG_REGEX)) {
		if (normalizeMediaUrlCandidate(getTagAttribute(match[0]!, 'src'))) {
			return true;
		}
	}
	return hasLazyEmbedPlaceholder(cleanedHtml);
}

export function stripHtml(html: unknown): string {
	return decodeHtmlEntities(
		normalizeHtmlInput(html)
			.replace(SCRIPT_STYLE_TAG_REGEX, ' ')
			.replace(TEXT_BOUNDARY_TAG_REGEX, ' ')
			.replace(HTML_TAG_REGEX, ' '),
	)
		.replace(WHITESPACE_REGEX, ' ')
		.trim();
}

function decodeHtmlEntities(text: string): string {
	return text.replace(HTML_ENTITY_REGEX, (entity, code: string) => {
		const normalized = code.toLowerCase();
		const named = NAMED_HTML_ENTITIES[normalized];
		if (named) {
			return named;
		}

		const codePoint = normalized.startsWith('#x')
			? Number.parseInt(normalized.slice(2), 16)
			: normalized.startsWith('#')
				? Number.parseInt(normalized.slice(1), 10)
				: NaN;
		if (!Number.isFinite(codePoint)) {
			return entity;
		}

		try {
			return String.fromCodePoint(codePoint);
		} catch {
			return entity;
		}
	});
}

export function extractExcerpt(text: string, maxLength = 300): string {
	if (text.length <= maxLength) return text;
	const truncated = text.substring(0, maxLength);
	const lastSpace = truncated.lastIndexOf(' ');
	return `${lastSpace > 0 ? truncated.substring(0, lastSpace) : truncated}...`;
}

function getTagAttribute(tag: string, attribute: string): string | null {
	let regex = TAG_ATTRIBUTE_REGEX_CACHE.get(attribute);
	if (!regex) {
		regex = new RegExp(`\\b${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'<>]+))`, 'i');
		TAG_ATTRIBUTE_REGEX_CACHE.set(attribute, regex);
	}
	const match = tag.match(regex);
	const value = match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
	return value ? decodeHtmlEntities(value).trim() : null;
}

function firstHeroImageFromSrcset(srcset: string | null): string | null {
	if (!srcset) return null;
	for (const entry of srcset.split(',')) {
		const candidate = entry.trim().split(/\s+/)[0] ?? null;
		const normalized = normalizeMediaUrlCandidate(candidate);
		if (normalized) return normalized;
	}
	return null;
}

function hasLazyEmbedPlaceholder(html: string): boolean {
	for (const match of html.matchAll(LAZY_EMBED_TAG_REGEX)) {
		const tag = match[0]!;
		const hasLazyClass =
			LAZY_EMBED_CLASS_REGEX.test(getTagAttribute(tag, 'class') ?? '') ||
			LAZY_EMBED_CLASS_REGEX.test(tag);
		const hasExplicitEmbedAttribute = Boolean(
			getTagAttribute(tag, 'data-video-url') || getTagAttribute(tag, 'data-embed-url'),
		);
		if (!hasLazyClass && !hasExplicitEmbedAttribute) {
			continue;
		}
		for (const attribute of LAZY_EMBED_SOURCE_ATTRS) {
			const source = getTagAttribute(tag, attribute);
			if (source && toEmbedUrl(source)) {
				return true;
			}
		}
	}
	return false;
}

export function extractHeroImage(html: unknown): string | null {
	const normalizedHtml = normalizeHtmlInput(html);
	for (const match of normalizedHtml.matchAll(IMG_TAG_REGEX)) {
		const tag = match[0]!;
		for (const attribute of HERO_IMAGE_ATTRS) {
			const candidate = normalizeMediaUrlCandidate(getTagAttribute(tag, attribute));
			if (candidate) return candidate;
		}
		for (const attribute of HERO_IMAGE_SRCSET_ATTRS) {
			const candidate = firstHeroImageFromSrcset(getTagAttribute(tag, attribute));
			if (candidate) return candidate;
		}
	}
	return null;
}

export function extractArticleContentFromPage(pageHtml: unknown): string | null {
	return extractArticleContentFromPageHtml(normalizeHtmlInput(pageHtml));
}

export function extractMediaFromHtml(html: unknown) {
	const normalizedHtml = normalizeHtmlInput(html);
	if (!normalizedHtml.trim() || !MEDIA_EXTRACTION_CANDIDATE_REGEX.test(normalizedHtml)) {
		return [];
	}
	const media: ExtractedHtmlMedia[] = [];
	let position = 0;

	for (const imgMatch of normalizedHtml.matchAll(IMG_TAG_REGEX)) {
		const tag = imgMatch[0]!;
		const src = normalizeMediaUrlCandidate(getTagAttribute(tag, 'src'));
		if (!src) continue;
		media.push({
			type: 'image',
			provider: 'unknown',
			url: src,
			embedUrl: null,
			width: parseDimension(getTagAttribute(tag, 'width')),
			height: parseDimension(getTagAttribute(tag, 'height')),
			position: position++,
		});
	}

	for (const iframeMatch of normalizedHtml.matchAll(IFRAME_SRC_REGEX)) {
		const src = iframeMatch[1]!;
		const embedded = toEmbedUrl(src);
		if (embedded) {
			const widthMatch = iframeMatch[0]!.match(WIDTH_ATTR_REGEX);
			const heightMatch = iframeMatch[0]!.match(HEIGHT_ATTR_REGEX);
			media.push({
				type: 'embed',
				provider: embedded.provider,
				url: src,
				embedUrl: embedded.embedUrl,
				width: widthMatch ? Number.parseInt(widthMatch[1]!, 10) : null,
				height: heightMatch ? Number.parseInt(heightMatch[1]!, 10) : null,
				position: position++,
			});
		}
	}

	for (const videoMatch of normalizedHtml.matchAll(VIDEO_SRC_REGEX)) {
		const tag = videoMatch[0]!;
		const src = normalizeMediaUrlCandidate(getTagAttribute(tag, 'src'));
		if (!src) continue;
		const embedded = toEmbedUrl(src);
		media.push({
			type: videoMatch[1] === 'video' ? 'video' : embedded ? 'embed' : 'video',
			provider: embedded?.provider ?? getProviderFromUrl(src),
			url: src,
			embedUrl: embedded?.embedUrl ?? null,
			width: parseDimension(getTagAttribute(tag, 'width')),
			height: parseDimension(getTagAttribute(tag, 'height')),
			position: position++,
		});
	}

	for (const anchorMatch of normalizedHtml.matchAll(ANCHOR_HREF_REGEX)) {
		const href = anchorMatch[1]!;
		const embedded = toEmbedUrl(href);
		if (embedded) {
			media.push({
				type: 'embed',
				provider: embedded.provider,
				url: href,
				embedUrl: embedded.embedUrl,
				width: null,
				height: null,
				position: position++,
			});
		}
	}

	return media;
}
