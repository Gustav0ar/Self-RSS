import { JSDOM, VirtualConsole } from 'jsdom';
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
import { ARTICLE_CHROME_SELECTORS, NAMED_HTML_ENTITIES } from './sanitizer-policy.js';

let lazyJsdomDocument: Document | null = null;
function getJsdomDocument(): Document {
	if (!lazyJsdomDocument) {
		const virtualConsole = new VirtualConsole();
		lazyJsdomDocument = new JSDOM('', { virtualConsole }).window.document;
	}
	return lazyJsdomDocument;
}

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
const TWITTER_STATUS_URL_REGEX =
	/https?:\/\/(?:www\.)?(?:twitter\.com|x\.com)\/[^\s"']+\/status\/(\d+)/i;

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

function promoteLazyAttribute(element: Element, attribute: 'src' | 'srcset' | 'poster') {
	if (element.getAttribute(attribute)) return;

	const lazyValue =
		element.getAttribute(`data-${attribute}`) ?? element.getAttribute(`data-lazy-${attribute}`);
	if (lazyValue) {
		element.setAttribute(attribute, lazyValue);
	}
}

function extractEmbedUrlFromInlineScript(scriptContent: string): string | null {
	const embedPatterns = [
		/\.src\s*=\s*["']([^"']+)["']/i,
		/src\s*:\s*["']([^"']+)["']/i,
		/["'](https?:\/\/(?:www\.)?(?:youtube\.com|youtu\.be|player\.vimeo\.com|vimeo\.com|streamable\.com|videopress\.com|videos\.(?:files\.)?wordpress\.com)[^"'\s<]+)["']/i,
	];
	for (const pattern of embedPatterns) {
		const match = scriptContent.match(pattern);
		const candidate = match?.[1];
		if (!candidate) continue;
		const embedded = toEmbedUrl(candidate);
		if (embedded) {
			return embedded.embedUrl;
		}
	}
	return null;
}

function applyEmbedPresentationAttributes(element: Element, source: string) {
	const embedded = toEmbedUrl(source);
	const provider = embedded?.provider ?? getProviderFromUrl(source);
	const existingClass = element.getAttribute('class')?.trim();
	element.setAttribute(
		'class',
		[existingClass, 'embedded-media', `embedded-media--${provider}`].filter(Boolean).join(' '),
	);
	if (provider === 'x') {
		element.setAttribute('scrolling', 'no');
		element.setAttribute('style', 'overflow: hidden;');
	}
}

function createEmbeddedIframe(
	root: Element,
	source: string,
	title: string,
	width?: string | null,
	height?: string | null,
) {
	const iframe = root.ownerDocument.createElement('iframe');
	iframe.setAttribute('src', source);
	iframe.setAttribute('title', title);
	iframe.setAttribute('frameborder', '0');
	iframe.setAttribute('allowfullscreen', 'allowfullscreen');
	const parsedWidth = parseDimension(width);
	if (parsedWidth) {
		iframe.setAttribute('width', String(parsedWidth));
	}
	const parsedHeight = parseDimension(height);
	if (parsedHeight) {
		iframe.setAttribute('height', String(parsedHeight));
	}
	applyEmbedPresentationAttributes(iframe, source);
	return iframe;
}

function removeVideoLoaderPlaceholders(root: Element) {
	for (const image of root.querySelectorAll('img')) {
		const src = image.getAttribute('src')?.trim() ?? '';
		if (!src.includes(VIDEO_LOADER_PLACEHOLDER_PATH)) {
			continue;
		}

		const container = image.closest('p, div, figure') ?? image.parentElement;
		const nearbyEmbed = container?.querySelector('iframe, video, source') ?? null;
		const nearbyLink =
			container?.querySelector(
				'a[href*="streamable.com"], a[href*="videopress.com"], a[href*="wordpress.com"]',
			) ?? null;
		if (!nearbyEmbed && !nearbyLink) {
			container?.remove();
		}
	}
}

function normalizeLazyMedia(root: Element) {
	for (const element of root.querySelectorAll('img, iframe, video, audio, source')) {
		promoteLazyAttribute(element, 'src');
		promoteLazyAttribute(element, 'srcset');
		promoteLazyAttribute(element, 'poster');
	}

	for (const element of root.querySelectorAll(
		'.rll-youtube-player[data-src], .rll-vimeo-player[data-src], .rll-video-player[data-src], [data-video-url], [data-embed-url], [data-src]',
	)) {
		const source =
			element.getAttribute('data-src')?.trim() ??
			element.getAttribute('data-video-url')?.trim() ??
			element.getAttribute('data-embed-url')?.trim();
		if (!source) continue;

		element.replaceWith(
			createEmbeddedIframe(
				root,
				source,
				element.getAttribute('data-alt') ?? element.getAttribute('title') ?? 'Embedded video',
			),
		);
	}

	for (const element of root.querySelectorAll(
		'div[class*="videopress"], figure[class*="videopress"], div[data-block-name="core/video"], div[class*="video_widget"], div[id$="-iframe"]',
	)) {
		const candidate =
			element.getAttribute('data-src')?.trim() ??
			element.getAttribute('data-url')?.trim() ??
			element.getAttribute('data-video-url')?.trim() ??
			element.querySelector('iframe')?.getAttribute('src')?.trim() ??
			element.querySelector('video source')?.getAttribute('src')?.trim() ??
			element.querySelector('video')?.getAttribute('src')?.trim() ??
			extractEmbedUrlFromInlineScript(element.innerHTML);
		if (!candidate) continue;

		const embedded = toEmbedUrl(candidate);
		if (embedded) {
			element.replaceWith(
				createEmbeddedIframe(
					root,
					embedded.embedUrl,
					element.getAttribute('title') ?? 'Embedded video',
				),
			);
		}
	}

	for (const link of root.querySelectorAll('a[href]')) {
		const href = link.getAttribute('href')?.trim();
		if (!href) continue;

		const parent = link.parentElement;
		const embedded = toEmbedUrl(href);
		if (
			embedded &&
			parent &&
			parent.childElementCount <= 2 &&
			(parent.textContent?.trim()?.length ?? 0) <= 140
		) {
			const iframe = root.ownerDocument.createElement('iframe');
			iframe.setAttribute('src', embedded.embedUrl);
			iframe.setAttribute('title', link.getAttribute('title') ?? 'Embedded video');
			iframe.setAttribute('frameborder', '0');
			iframe.setAttribute('allowfullscreen', 'allowfullscreen');
			applyEmbedPresentationAttributes(iframe, embedded.embedUrl);
			parent.replaceWith(iframe);
			continue;
		}

		const twitterMatch = href.match(TWITTER_STATUS_URL_REGEX);
		if (twitterMatch && parent && parent.childElementCount <= 2) {
			const blockquote = root.ownerDocument.createElement('blockquote');
			blockquote.setAttribute('class', 'twitter-tweet');
			const anchor = root.ownerDocument.createElement('a');
			anchor.setAttribute('href', href);
			anchor.textContent = href;
			blockquote.appendChild(anchor);
			parent.replaceWith(blockquote);
		}
	}
}

export function extractArticleContentFromPage(pageHtml: unknown): string | null {
	const normalizedHtml = normalizeHtmlInput(pageHtml);
	if (!normalizedHtml.trim()) return null;
	// Use the lazily created shared parsing document so hot feed sync never allocates JSDOM.
	const template = getJsdomDocument().createElement('template');
	template.innerHTML = normalizedHtml;
	try {
		const content = template.content.querySelector(
			'article .entry-content, article .post-content, .entry-content, .post-content',
		);

		if (!content) return null;

		const clone = content.cloneNode(true) as Element;
		normalizeLazyMedia(clone);
		removeVideoLoaderPlaceholders(clone);
		for (const iframe of clone.querySelectorAll('iframe')) {
			const src = iframe.getAttribute('src')?.trim() ?? '';
			if (!toEmbedUrl(src)) {
				iframe.remove();
			}
		}
		clone.querySelectorAll(ARTICLE_CHROME_SELECTORS).forEach((element) => {
			element.remove();
		});

		for (const element of clone.querySelectorAll('p, div, section, article')) {
			if (element.childElementCount > 0) continue;
			if (element.textContent?.trim()) continue;
			element.remove();
		}

		const html = clone.innerHTML.trim();
		return html || null;
	} finally {
		template.replaceChildren();
	}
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
