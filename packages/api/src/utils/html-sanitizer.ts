import { type DefaultTreeAdapterTypes, html as parse5Html, parseFragment, serialize } from 'parse5';
import { resolvePublisherSrcsetWithBases, resolvePublisherUrlWithBases } from './publisher-url.js';
import {
	ALLOWED_HTML_ATTRS,
	ALLOWED_HTML_TAGS,
	FORBID_HTML_TAGS,
	TEXT_BOUNDARY_TAGS,
	VIDEO_LOADER_PLACEHOLDER_PATH,
	VOID_HTML_TAGS,
} from './sanitizer-policy.js';

export { VIDEO_LOADER_PLACEHOLDER_PATH };

type Parse5ChildNode = DefaultTreeAdapterTypes.ChildNode;
type Parse5Element = DefaultTreeAdapterTypes.Element;
type Parse5TextNode = DefaultTreeAdapterTypes.TextNode;

export interface ExtractedHtmlMedia {
	type: string;
	provider: string;
	url: string;
	embedUrl: string | null;
	width: number | null;
	height: number | null;
	position: number;
}

export interface SanitizedFeedHtmlResult {
	html: string;
	text: string;
	media: ExtractedHtmlMedia[];
}

const HTML_NS = parse5Html.NS.HTML;

const IMAGE_EXTENSION_REGEX = /\.(?:jpe?g|png|gif|webp|avif|bmp|tiff?)$/i;
const YOUTUBE_HOSTS = new Set([
	'youtube.com',
	'www.youtube.com',
	'm.youtube.com',
	'youtube-nocookie.com',
	'www.youtube-nocookie.com',
]);
const VIMEO_HOSTS = new Set(['vimeo.com', 'www.vimeo.com']);
const STREAMABLE_HOSTS = new Set(['streamable.com', 'www.streamable.com']);
const VIDEOPRESS_HOSTS = new Set(['videopress.com', 'www.videopress.com', 'video.wordpress.com']);
const WP_VIDEO_FILE_HOSTS = new Set(['videos.files.wordpress.com', 'videos.wordpress.com']);
const X_HOSTS = new Set([
	'twitter.com',
	'www.twitter.com',
	'platform.twitter.com',
	'x.com',
	'www.x.com',
]);
const YOUTUBE_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const NUMERIC_ID_REGEX = /^\d+$/;
const ALPHANUMERIC_ID_REGEX = /^[a-zA-Z0-9]+$/;
const SCHEME_PREFIX_REGEX = /^([a-z][a-z0-9+.-]*):/i;
function stripControlChars(value: string): string {
	let hasControl = false;
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) {
			hasControl = true;
			break;
		}
	}
	if (!hasControl) return value;
	let out = '';
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code > 0x1f && code !== 0x7f) out += value[i];
	}
	return out;
}
const DANGEROUS_STYLE_REGEX =
	/(?:expression\s*\(|javascript\s*:|vbscript\s*:|data\s*:|url\s*\(|-moz-binding|@import|behavior\s*:)/i;
const CSS_COMMENT_REGEX = /\/\*[\s\S]*?\*\//g;
const WHITESPACE_SPLIT = /\s+/;
const WHITESPACE_COLLAPSE = /\s+/g;
const DIMENSION_REGEX = /\d+(?:\.\d+)?/;

function isElementNode(node: Parse5ChildNode): node is Parse5Element {
	return 'tagName' in node && 'attrs' in node;
}

function isTextNode(node: Parse5ChildNode): node is Parse5TextNode {
	return node.nodeName === '#text';
}

function isProviderId(value: string | null | undefined, pattern: RegExp): value is string {
	return Boolean(value && value.length <= 128 && pattern.test(value));
}

export function parseHttpUrl(rawUrl: string): URL | null {
	try {
		const parsed = new URL(rawUrl.trim(), 'https://placeholder.invalid');
		if (parsed.hostname === 'placeholder.invalid') {
			return null;
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return null;
		}
		return parsed;
	} catch {
		return null;
	}
}

export function getProviderFromUrl(url: string): string {
	try {
		const hostname = new URL(url, 'https://placeholder.invalid').hostname
			.toLowerCase()
			.replace(/\.$/, '');
		if (YOUTUBE_HOSTS.has(hostname) || hostname === 'youtu.be') return 'youtube';
		if (VIMEO_HOSTS.has(hostname) || hostname === 'player.vimeo.com') return 'vimeo';
		if (STREAMABLE_HOSTS.has(hostname)) return 'streamable';
		if (VIDEOPRESS_HOSTS.has(hostname) || WP_VIDEO_FILE_HOSTS.has(hostname)) return 'videopress';
		if (X_HOSTS.has(hostname)) return 'x';
		return hostname.replace(/^www\./, '') || 'embed';
	} catch {
		return 'embed';
	}
}

export function toEmbedUrl(url: string): { provider: string; embedUrl: string } | null {
	const parsed = parseHttpUrl(url);
	if (!parsed) {
		return null;
	}

	const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
	const segments = parsed.pathname.split('/').filter(Boolean);

	if (YOUTUBE_HOSTS.has(hostname)) {
		const id =
			segments[0] === 'watch'
				? parsed.searchParams.get('v')
				: segments[0] === 'embed' || segments[0] === 'shorts'
					? segments[1]
					: null;
		if (isProviderId(id, YOUTUBE_ID_REGEX)) {
			const embedHost = hostname.includes('youtube-nocookie')
				? 'www.youtube-nocookie.com'
				: 'www.youtube.com';
			return { provider: 'youtube', embedUrl: `https://${embedHost}/embed/${id}` };
		}
	}

	if (hostname === 'youtu.be') {
		const id = segments[0] ?? null;
		if (isProviderId(id, YOUTUBE_ID_REGEX)) {
			return { provider: 'youtube', embedUrl: `https://www.youtube.com/embed/${id}` };
		}
	}

	if (hostname === 'player.vimeo.com' && segments[0] === 'video') {
		const id = segments[1] ?? null;
		if (isProviderId(id, NUMERIC_ID_REGEX)) {
			return { provider: 'vimeo', embedUrl: `https://player.vimeo.com/video/${id}` };
		}
	}

	if (VIMEO_HOSTS.has(hostname)) {
		const id = segments[0] ?? null;
		if (isProviderId(id, NUMERIC_ID_REGEX)) {
			return { provider: 'vimeo', embedUrl: `https://player.vimeo.com/video/${id}` };
		}
	}

	if (STREAMABLE_HOSTS.has(hostname)) {
		const id = segments[0] === 'e' ? segments[1] : segments[0];
		if (isProviderId(id, ALPHANUMERIC_ID_REGEX)) {
			return { provider: 'streamable', embedUrl: `https://streamable.com/e/${id}` };
		}
	}

	if (VIDEOPRESS_HOSTS.has(hostname)) {
		const id = segments[0] === 'embed' || segments[0] === 'v' ? segments[1] : null;
		if (isProviderId(id, ALPHANUMERIC_ID_REGEX)) {
			return { provider: 'videopress', embedUrl: `https://videopress.com/embed/${id}` };
		}
	}

	if (WP_VIDEO_FILE_HOSTS.has(hostname) && segments.length > 0) {
		return { provider: 'videopress', embedUrl: parsed.toString() };
	}

	if (hostname === 'platform.twitter.com' && parsed.pathname === '/embed/Tweet.html') {
		const id = parsed.searchParams.get('id');
		if (isProviderId(id, NUMERIC_ID_REGEX)) {
			return { provider: 'x', embedUrl: `https://platform.twitter.com/embed/Tweet.html?id=${id}` };
		}
	}
	return null;
}

export function parseDimension(value: string | null | undefined): number | null {
	if (!value) return null;
	const match = DIMENSION_REGEX.exec(value);
	if (!match) return null;
	const parsed = Number.parseFloat(match[0]);
	return Number.isFinite(parsed) ? Math.round(parsed) : null;
}

export function normalizeMediaUrlCandidate(value: string | null): string | null {
	if (!value) return null;
	const candidate = value.trim();
	if (!candidate || candidate.includes(VIDEO_LOADER_PLACEHOLDER_PATH)) {
		return null;
	}
	if (candidate.length >= 5 && candidate.slice(0, 5).toLowerCase() === 'data:') {
		return null;
	}
	try {
		const parsed = new URL(candidate, 'https://placeholder.invalid');
		if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
			return candidate.startsWith('//') ? parsed.toString() : candidate;
		}
	} catch {
		// Fall through to relative URL handling below.
	}
	if (SCHEME_PREFIX_REGEX.test(candidate)) {
		return null;
	}
	return candidate;
}

function sanitizeRawUrl(raw: string, allowContactSchemes: boolean): string | null {
	const cleaned = stripControlChars(raw).trim();
	if (!cleaned) return null;

	// Fast-path safe relative / fragment / query URLs without scheme syntax.
	const firstChar = cleaned.charCodeAt(0);
	if (firstChar === 47 /* / */ || firstChar === 35 /* # */ || firstChar === 63 /* ? */) {
		if (cleaned.startsWith('//')) {
			return parseHttpUrl(cleaned) ? cleaned : null;
		}
		return cleaned;
	}

	const colonIdx = cleaned.indexOf(':');
	if (colonIdx === -1) return cleaned;

	// If '/', '?', or '#' appears before ':', it's a relative path containing a colon.
	const slashIdx = cleaned.indexOf('/');
	const queryIdx = cleaned.indexOf('?');
	const hashIdx = cleaned.indexOf('#');
	if (
		(slashIdx !== -1 && slashIdx < colonIdx) ||
		(queryIdx !== -1 && queryIdx < colonIdx) ||
		(hashIdx !== -1 && hashIdx < colonIdx)
	) {
		return cleaned;
	}

	const scheme = cleaned.slice(0, colonIdx).toLowerCase();
	if (scheme === 'http' || scheme === 'https') {
		return cleaned;
	}
	if (allowContactSchemes && (scheme === 'mailto' || scheme === 'tel')) {
		return cleaned;
	}
	return null;
}

function sanitizeSrcsetWithoutBases(value: string): string | null {
	if (!value) return null;
	const entries = value.split(',');
	const out: string[] = [];
	for (let i = 0; i < entries.length; i += 1) {
		const trimmed = entries[i]!.trim();
		if (!trimmed) continue;
		const parts = trimmed.split(WHITESPACE_SPLIT);
		const safeUrl = sanitizeRawUrl(parts[0]!, false);
		if (!safeUrl) continue;
		if (parts.length > 1) {
			parts[0] = safeUrl;
			out.push(parts.join(' '));
		} else {
			out.push(safeUrl);
		}
	}
	return out.length > 0 ? out.join(', ') : null;
}

function isSafeStyleValue(value: string): boolean {
	const stripped = value.replace(CSS_COMMENT_REGEX, '');
	return !DANGEROUS_STYLE_REGEX.test(stripped);
}

function isPromotableImageUrl(href: string): boolean {
	try {
		const url = new URL(href, 'https://placeholder.invalid');
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
		return IMAGE_EXTENSION_REGEX.test(url.pathname);
	} catch {
		return false;
	}
}

function hasValidHttpOrRelativeMediaSrc(src: string): boolean {
	try {
		const url = new URL(src, 'https://placeholder.invalid');
		return url.protocol === 'http:' || url.protocol === 'https:';
	} catch {
		return false;
	}
}

function upsertAttr(attrs: Parse5Element['attrs'], name: string, value: string): void {
	for (let i = 0; i < attrs.length; i += 1) {
		if (attrs[i]!.name === name) {
			attrs[i]!.value = value;
			return;
		}
	}
	attrs.push({ name, value });
}

function getAttr(attrs: Parse5Element['attrs'], name: string): string | null {
	for (let i = 0; i < attrs.length; i += 1) {
		if (attrs[i]!.name === name) return attrs[i]!.value;
	}
	return null;
}

function removeAttrs(attrs: Parse5Element['attrs'], names: ReadonlySet<string>): void {
	let writeIdx = 0;
	for (let i = 0; i < attrs.length; i += 1) {
		if (!names.has(attrs[i]!.name)) {
			attrs[writeIdx++] = attrs[i]!;
		}
	}
	attrs.length = writeIdx;
}

const PROMOTED_IMAGE_REMOVED_ATTRS = new Set(['srcset', 'sizes', 'width', 'height']);

interface ExtractionCollector {
	textParts: string[];
	images: ExtractedHtmlMedia[];
	iframes: ExtractedHtmlMedia[];
	videos: ExtractedHtmlMedia[];
	anchors: ExtractedHtmlMedia[];
}

function sanitizeNodeList(
	nodes: Parse5ChildNode[],
	bases: readonly string[],
	nearestAnchorHref: string | null,
	inPicture: boolean,
	collector: ExtractionCollector | null,
): Parse5ChildNode[] {
	const out: Parse5ChildNode[] = [];

	for (let i = 0; i < nodes.length; i += 1) {
		const node = nodes[i]!;
		if (isTextNode(node)) {
			out.push(node);
			if (collector && node.value) {
				collector.textParts.push(node.value);
			}
			continue;
		}

		if (!isElementNode(node)) {
			// Drop comments, doctypes, and any unknown non-text nodes.
			continue;
		}

		// Reject foreign namespaces (SVG, MathML) completely to prevent mXSS differentials.
		if (node.namespaceURI !== HTML_NS) {
			continue;
		}

		const tagName = node.tagName;
		if (FORBID_HTML_TAGS.has(tagName)) {
			continue;
		}

		const isBoundary = collector !== null && TEXT_BOUNDARY_TAGS.has(tagName);
		if (!ALLOWED_HTML_TAGS.has(tagName)) {
			// Unwrap disallowed non-forbidden HTML containers while preserving sanitized children.
			if (isBoundary) collector.textParts.push(' ');
			if (node.childNodes.length > 0) {
				const children = sanitizeNodeList(
					node.childNodes,
					bases,
					nearestAnchorHref,
					inPicture,
					collector,
				);
				for (let c = 0; c < children.length; c += 1) {
					out.push(children[c]!);
				}
			}
			if (isBoundary) collector.textParts.push(' ');
			continue;
		}

		// Capture raw src on media tags before attribute filtering so unsafe protocols
		// remove the element rather than leaving an empty tag behind.
		let rawMediaSrc: string | null = null;
		const isMediaTag = tagName === 'video' || tagName === 'audio' || tagName === 'source';

		const sanitizedAttrs: Parse5Element['attrs'] = [];
		for (let a = 0; a < node.attrs.length; a += 1) {
			const attr = node.attrs[a]!;
			const name = attr.name;
			if (isMediaTag && name === 'src') {
				rawMediaSrc = attr.value;
			}
			if (!ALLOWED_HTML_ATTRS.has(name) || name.startsWith('on')) continue;

			if (name === 'href' || name === 'src' || name === 'poster') {
				const cleaned = stripControlChars(attr.value).trim();
				if (!cleaned) continue;
				const resolved =
					bases.length > 0
						? resolvePublisherUrlWithBases(cleaned, bases)
						: sanitizeRawUrl(cleaned, name === 'href');
				if (!resolved) continue;
				sanitizedAttrs.push({ name, value: resolved });
			} else if (name === 'srcset') {
				const resolved =
					bases.length > 0
						? resolvePublisherSrcsetWithBases(attr.value, bases)
						: sanitizeSrcsetWithoutBases(attr.value);
				if (!resolved) continue;
				sanitizedAttrs.push({ name, value: resolved });
			} else if (name === 'style') {
				if (!isSafeStyleValue(attr.value)) continue;
				sanitizedAttrs.push({ name, value: attr.value });
			} else {
				sanitizedAttrs.push({ name, value: attr.value });
			}
		}

		if (tagName === 'iframe') {
			const src = getAttr(sanitizedAttrs, 'src') ?? '';
			const embedded = src ? toEmbedUrl(src) : null;
			if (!embedded) continue;

			const existingClass = getAttr(sanitizedAttrs, 'class')?.trim() ?? '';
			const classTokens = existingClass ? existingClass.split(WHITESPACE_SPLIT) : [];
			const providerClass = `embedded-media--${embedded.provider}`;
			if (!classTokens.includes('embedded-media')) classTokens.push('embedded-media');
			if (!classTokens.includes(providerClass)) classTokens.push(providerClass);
			upsertAttr(sanitizedAttrs, 'class', classTokens.join(' '));
			if (embedded.provider === 'x') {
				upsertAttr(sanitizedAttrs, 'scrolling', 'no');
				upsertAttr(sanitizedAttrs, 'style', 'overflow: hidden;');
			}
			upsertAttr(sanitizedAttrs, 'loading', 'lazy');

			node.attrs = sanitizedAttrs;
			// Never keep rawtext fallback children inside allowed iframes.
			node.childNodes = [];
			out.push(node);

			if (collector) {
				collector.iframes.push({
					type: 'embed',
					provider: embedded.provider,
					url: src,
					embedUrl: embedded.embedUrl,
					width: parseDimension(getAttr(sanitizedAttrs, 'width')),
					height: parseDimension(getAttr(sanitizedAttrs, 'height')),
					position: 0,
				});
			}
			continue;
		}

		if (isMediaTag) {
			const rawTrimmed = rawMediaSrc ? stripControlChars(rawMediaSrc).trim() : '';
			if (rawTrimmed) {
				const survivingSrc = getAttr(sanitizedAttrs, 'src');
				if (!survivingSrc || !hasValidHttpOrRelativeMediaSrc(survivingSrc)) {
					continue;
				}
			}
		}

		if (tagName === 'img') {
			if (!inPicture && nearestAnchorHref && isPromotableImageUrl(nearestAnchorHref)) {
				const currentSrc = getAttr(sanitizedAttrs, 'src');
				if (nearestAnchorHref !== currentSrc) {
					upsertAttr(sanitizedAttrs, 'src', nearestAnchorHref);
					removeAttrs(sanitizedAttrs, PROMOTED_IMAGE_REMOVED_ATTRS);
				}
			}
			if (collector) {
				const src = normalizeMediaUrlCandidate(getAttr(sanitizedAttrs, 'src'));
				if (src) {
					collector.images.push({
						type: 'image',
						provider: 'unknown',
						url: src,
						embedUrl: null,
						width: parseDimension(getAttr(sanitizedAttrs, 'width')),
						height: parseDimension(getAttr(sanitizedAttrs, 'height')),
						position: 0,
					});
				}
			}
		} else if (collector && (tagName === 'video' || tagName === 'source')) {
			const src = normalizeMediaUrlCandidate(getAttr(sanitizedAttrs, 'src'));
			if (src) {
				const embedded = toEmbedUrl(src);
				collector.videos.push({
					type: tagName === 'video' ? 'video' : embedded ? 'embed' : 'video',
					provider: embedded?.provider ?? getProviderFromUrl(src),
					url: src,
					embedUrl: embedded?.embedUrl ?? null,
					width: parseDimension(getAttr(sanitizedAttrs, 'width')),
					height: parseDimension(getAttr(sanitizedAttrs, 'height')),
					position: 0,
				});
			}
		} else if (collector && tagName === 'a') {
			const href = getAttr(sanitizedAttrs, 'href');
			if (href) {
				const embedded = toEmbedUrl(href);
				if (embedded) {
					collector.anchors.push({
						type: 'embed',
						provider: embedded.provider,
						url: href,
						embedUrl: embedded.embedUrl,
						width: null,
						height: null,
						position: 0,
					});
				}
			}
		}

		node.attrs = sanitizedAttrs;
		if (isBoundary) collector.textParts.push(' ');

		if (!VOID_HTML_TAGS.has(tagName) && node.childNodes.length > 0) {
			const nextAnchorHref =
				tagName === 'a'
					? (getAttr(sanitizedAttrs, 'href') ?? nearestAnchorHref)
					: nearestAnchorHref;
			const nextInPicture = inPicture || tagName === 'picture';
			node.childNodes = sanitizeNodeList(
				node.childNodes,
				bases,
				nextAnchorHref,
				nextInPicture,
				collector,
			);
		} else if (VOID_HTML_TAGS.has(tagName)) {
			node.childNodes = [];
		}

		if (isBoundary) collector.textParts.push(' ');
		out.push(node);
	}

	return out;
}

/** Sanitizes HTML with WHATWG parse5 and optionally resolves relative publisher URLs. */
export function sanitizeHtmlFast(dirtyHtml: string, bases: readonly string[] = []): string {
	if (!dirtyHtml.includes('<')) return dirtyHtml;
	const fragment = parseFragment(dirtyHtml);
	fragment.childNodes = sanitizeNodeList(fragment.childNodes, bases, null, false, null);
	return serialize(fragment);
}

/**
 * Sanitizes HTML, resolves relative publisher URLs, extracts plain text, and collects
 * embedded media in a single WHATWG parse5 AST traversal.
 */
export function sanitizeAndExtractFeedHtml(
	dirtyHtml: string,
	bases: readonly string[] = [],
): SanitizedFeedHtmlResult {
	if (!dirtyHtml.includes('<')) {
		return {
			html: dirtyHtml,
			text: dirtyHtml.replace(WHITESPACE_COLLAPSE, ' ').trim(),
			media: [],
		};
	}

	const collector: ExtractionCollector = {
		textParts: [],
		images: [],
		iframes: [],
		videos: [],
		anchors: [],
	};
	const fragment = parseFragment(dirtyHtml);
	fragment.childNodes = sanitizeNodeList(fragment.childNodes, bases, null, false, collector);
	const serializedHtml = serialize(fragment);

	const media: ExtractedHtmlMedia[] = [];
	let position = 0;
	for (const bucket of [collector.images, collector.iframes, collector.videos, collector.anchors]) {
		for (let i = 0; i < bucket.length; i += 1) {
			const entry = bucket[i]!;
			entry.position = position++;
			media.push(entry);
		}
	}

	const text = collector.textParts.join('').replace(WHITESPACE_COLLAPSE, ' ').trim();
	return { html: serializedHtml, text, media };
}
