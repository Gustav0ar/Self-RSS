import DOMPurify from 'dompurify';

/**
 * Defense-in-depth sanitization for article HTML on the client.
 *
 * The API already sanitizes every `contentHtml` it stores, so the markup we
 * render is expected to be safe. This module re-sanitizes on the client with
 * DOMPurify so the web app stays protected even if stored content bypasses
 * the API sanitizer.
 */

const ALLOWED_TAGS = [
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'p',
	'br',
	'hr',
	'ul',
	'ol',
	'li',
	'blockquote',
	'pre',
	'code',
	'a',
	'strong',
	'em',
	'b',
	'i',
	'u',
	's',
	'del',
	'ins',
	'mark',
	'img',
	'figure',
	'figcaption',
	'picture',
	'source',
	'video',
	'audio',
	'table',
	'thead',
	'tbody',
	'tr',
	'th',
	'td',
	'div',
	'span',
	'section',
	'article',
	'iframe',
	'sub',
	'sup',
	'small',
	'abbr',
	'details',
	'summary',
];

const ALLOWED_ATTR = [
	'href',
	'src',
	'alt',
	'title',
	'width',
	'height',
	'class',
	'id',
	'target',
	'rel',
	'loading',
	'decoding',
	'srcset',
	'sizes',
	'type',
	'media',
	'controls',
	'preload',
	'poster',
	'frameborder',
	'allowfullscreen',
	'allow',
	'open',
	'scrolling',
];

// Non-URI attributes in ALLOWED_ATTR skip DOMPurify's ALLOWED_URI_REGEXP check.
const URI_SAFE_ATTR = [
	'alt',
	'title',
	'width',
	'height',
	'class',
	'id',
	'target',
	'rel',
	'loading',
	'decoding',
	'sizes',
	'type',
	'media',
	'controls',
	'preload',
	'frameborder',
	'allowfullscreen',
	'allow',
	'open',
	'scrolling',
];

const FORBID_TAGS = [
	'script',
	'style',
	'form',
	'input',
	'textarea',
	'button',
	'select',
	'object',
	'embed',
	'applet',
];

const FORBID_ATTR = [
	'onerror',
	'onclick',
	'onload',
	'onmouseover',
	'onfocus',
	'onblur',
	'onmouseout',
	'onmouseenter',
	'onmouseleave',
	'onkeydown',
	'onkeyup',
	'onkeypress',
	'onsubmit',
	'onchange',
	'oninput',
	'style',
];

const BODY_SANITIZE_OPTIONS = Object.freeze({
	ALLOWED_TAGS,
	ALLOWED_ATTR,
	FORBID_TAGS,
	FORBID_ATTR,
	ADD_ATTR: ['target'],
	ADD_URI_SAFE_ATTR: URI_SAFE_ATTR,
	ALLOW_DATA_ATTR: false,
	ALLOW_ARIA_ATTR: false,
	ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
	RETURN_DOM: true as const,
});

let cachedPurify: ReturnType<typeof DOMPurify> | null = null;
let purifyConfigured = false;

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
const YOUTUBE_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const NUMERIC_ID_REGEX = /^\d+$/;
const ALPHANUMERIC_ID_REGEX = /^[a-zA-Z0-9]+$/;
const DIRECT_IMAGE_EXT_REGEX = /\.(?:jpe?g|png|gif|webp|avif|bmp|tiff?)(?:[?#]|$)/i;

function parseHttpUrl(rawUrl: string): URL | null {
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

function isProviderId(value: string | null | undefined, pattern: RegExp): value is string {
	return Boolean(value && value.length <= 128 && pattern.test(value));
}

/** Validate and canonicalize an iframe embed URL against approved providers. */
export function getApprovedEmbedUrl(rawUrl: string): string | null {
	const parsed = parseHttpUrl(rawUrl);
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
		if (!isProviderId(id, YOUTUBE_ID_REGEX)) return null;
		const embedHost = hostname.includes('youtube-nocookie')
			? 'www.youtube-nocookie.com'
			: 'www.youtube.com';
		return `https://${embedHost}/embed/${id}`;
	}

	if (hostname === 'youtu.be') {
		const id = segments[0] ?? null;
		return isProviderId(id, YOUTUBE_ID_REGEX) ? `https://www.youtube.com/embed/${id}` : null;
	}

	if (hostname === 'player.vimeo.com' && segments[0] === 'video') {
		const id = segments[1] ?? null;
		return isProviderId(id, NUMERIC_ID_REGEX) ? `https://player.vimeo.com/video/${id}` : null;
	}

	if (VIMEO_HOSTS.has(hostname)) {
		const id = segments[0] ?? null;
		return isProviderId(id, NUMERIC_ID_REGEX) ? `https://player.vimeo.com/video/${id}` : null;
	}

	if (STREAMABLE_HOSTS.has(hostname)) {
		const id = segments[0] === 'e' ? segments[1] : segments[0];
		return isProviderId(id, ALPHANUMERIC_ID_REGEX) ? `https://streamable.com/e/${id}` : null;
	}

	if (VIDEOPRESS_HOSTS.has(hostname)) {
		const id = segments[0] === 'embed' || segments[0] === 'v' ? segments[1] : null;
		return isProviderId(id, ALPHANUMERIC_ID_REGEX) ? `https://videopress.com/embed/${id}` : null;
	}

	if (WP_VIDEO_FILE_HOSTS.has(hostname) && segments.length > 0) {
		parsed.protocol = 'https:';
		return parsed.toString();
	}

	if (hostname === 'platform.twitter.com' && parsed.pathname === '/embed/Tweet.html') {
		const id = parsed.searchParams.get('id');
		return isProviderId(id, NUMERIC_ID_REGEX)
			? `https://platform.twitter.com/embed/Tweet.html?id=${id}`
			: null;
	}

	return null;
}

const MAX_SANITIZE_CACHE_ENTRIES = 64;
const sanitizeCache = new Map<string, { title: string; output: string }>();
const EXTERNAL_HTTP_REGEX = /^https?:\/\//i;
const WHITESPACE_COLLAPSE_REGEX = /\s+/g;
const EMPTY_CONTAINER_TAGS = new Set(['P', 'DIV', 'FIGURE', 'SECTION', 'ARTICLE']);
const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const MEDIA_KEEP_TAGS = new Set(['IMG', 'VIDEO', 'AUDIO', 'IFRAME', 'PICTURE']);
const LEADING_BLOCK_TAGS = new Set(['IMG', 'PICTURE', 'VIDEO', 'AUDIO', 'IFRAME', 'HR']);

function getPurify(): ReturnType<typeof DOMPurify> {
	if (cachedPurify) return cachedPurify;
	if (typeof window === 'undefined' || typeof document === 'undefined') {
		throw new Error('sanitizeArticleHtml requires a DOM environment');
	}
	cachedPurify = DOMPurify(window);
	if (typeof cachedPurify.setConfig === 'function') {
		cachedPurify.setConfig(BODY_SANITIZE_OPTIONS);
		purifyConfigured = true;
	}
	return cachedPurify;
}

function normalizeTitleText(text: string): string {
	return text.replace(WHITESPACE_COLLAPSE_REGEX, ' ').trim().toLowerCase();
}

function isWhitespaceOnly(text: string): boolean {
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code > 32 && code !== 160) return false;
	}
	return true;
}

function isDirectSafeImageHref(href: string): boolean {
	if (!DIRECT_IMAGE_EXT_REGEX.test(href)) return false;
	if (
		href.startsWith('https://') ||
		href.startsWith('http://') ||
		href.startsWith('/') ||
		href.startsWith('./') ||
		href.startsWith('../')
	) {
		return true;
	}
	try {
		const url = new URL(href, 'https://placeholder.invalid');
		return url.protocol === 'http:' || url.protocol === 'https:';
	} catch {
		return false;
	}
}

function promoteLinkedImageFast(img: Element, ancestorHref: string | null, inPicture: boolean) {
	if (!ancestorHref || inPicture) return;
	if (!isDirectSafeImageHref(ancestorHref)) return;
	if (ancestorHref === img.getAttribute('src')) return;
	img.setAttribute('src', ancestorHref);
	img.removeAttribute('srcset');
	img.removeAttribute('sizes');
	img.removeAttribute('width');
	img.removeAttribute('height');
}

function removeLeadingDuplicateTitle(root: Node, articleTitle: string): void {
	const normalizedTarget = normalizeTitleText(articleTitle);
	if (!normalizedTarget) return;

	const stack: Node[] = [];
	for (let i = root.childNodes.length - 1; i >= 0; i -= 1) {
		stack.push(root.childNodes[i]!);
	}

	while (stack.length > 0) {
		const node = stack.pop()!;
		if (node.nodeType === 3 /* TEXT_NODE */) {
			if (!isWhitespaceOnly((node as CharacterData).data)) return;
			continue;
		}
		if (node.nodeType !== 1 /* ELEMENT_NODE */) continue;
		const el = node as Element;
		const tag = el.tagName;
		if (LEADING_BLOCK_TAGS.has(tag)) return;
		if (
			tag === 'BLOCKQUOTE' ||
			tag === 'PRE' ||
			tag === 'TABLE' ||
			tag === 'UL' ||
			tag === 'OL' ||
			tag === 'DETAILS'
		) {
			if (!isWhitespaceOnly(el.textContent ?? '')) return;
			continue;
		}
		if (HEADING_TAGS.has(tag)) {
			if (normalizeTitleText(el.textContent ?? '') === normalizedTarget) {
				el.remove();
			}
			return;
		}
		for (let i = el.childNodes.length - 1; i >= 0; i -= 1) {
			stack.push(el.childNodes[i]!);
		}
	}
}

/**
 * Single-pass hardening directly over DOMPurify's returned body element.
 * Carries ancestor link href and `<picture>` context top-down so `<img>`
 * promotion avoids `closest()` selector walks and `new URL()` allocations.
 */
function hardenNodeSubtree(node: Node, ancestorHref: string | null, inPicture: boolean): boolean {
	let hasVisibleContent = false;
	let child = node.firstChild;
	while (child) {
		const next = child.nextSibling;
		if (child.nodeType === 3 /* TEXT_NODE */) {
			if (!isWhitespaceOnly((child as CharacterData).data)) {
				hasVisibleContent = true;
			}
		} else if (child.nodeType === 1 /* ELEMENT_NODE */) {
			const el = child as Element;
			const tag = el.tagName;

			if (tag === 'IFRAME') {
				if (el.classList.contains('embedded-media')) {
					el.remove();
					child = next;
					continue;
				}
				const embedUrl = getApprovedEmbedUrl(el.getAttribute('src') ?? '');
				if (!embedUrl) {
					el.remove();
					child = next;
					continue;
				}
				el.setAttribute('src', embedUrl);
				el.setAttribute('loading', 'lazy');
				el.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
				el.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation');
				hasVisibleContent = true;
				child = next;
				continue;
			}

			if (tag === 'IMG') {
				promoteLinkedImageFast(el, ancestorHref, inPicture);
				el.setAttribute('loading', 'lazy');
				el.setAttribute('decoding', 'async');
				el.setAttribute('referrerpolicy', 'no-referrer');
				hasVisibleContent = true;
				child = next;
				continue;
			}

			if (tag === 'VIDEO') {
				el.setAttribute('preload', 'metadata');
				el.setAttribute('referrerpolicy', 'no-referrer');
				hardenNodeSubtree(el, ancestorHref, inPicture);
				hasVisibleContent = true;
				child = next;
				continue;
			}

			if (tag === 'SOURCE') {
				el.setAttribute('referrerpolicy', 'no-referrer');
				child = next;
				continue;
			}

			let nextHref = ancestorHref;
			if (tag === 'A') {
				const href = el.getAttribute('href');
				if (href) {
					const trimmed = href.trim();
					if (trimmed) nextHref = trimmed;
					if (EXTERNAL_HTTP_REGEX.test(href)) {
						el.setAttribute('target', '_blank');
						el.setAttribute('rel', 'noopener noreferrer nofollow');
					}
				}
			}

			const childHasContent = hardenNodeSubtree(el, nextHref, inPicture || tag === 'PICTURE');

			if (MEDIA_KEEP_TAGS.has(tag)) {
				hasVisibleContent = true;
			} else if (EMPTY_CONTAINER_TAGS.has(tag) && !childHasContent) {
				el.remove();
			} else if (childHasContent) {
				hasVisibleContent = true;
			}
		}
		child = next;
	}
	return hasVisibleContent;
}

/**
 * Sanitize and harden article HTML for safe rendering. The input is
 * expected to already be sanitized by the API; this is a defense-in-
 * depth pass that re-validates the markup against the same allowlist
 * and adds client-side presentation attributes. When given the reader title,
 * omit a matching leading heading from the body.
 */
export function sanitizeArticleHtml(dirty: string | null | undefined, articleTitle = ''): string {
	if (!dirty) return '';
	const cached = sanitizeCache.get(dirty);
	if (cached !== undefined && cached.title === articleTitle) {
		sanitizeCache.delete(dirty);
		sanitizeCache.set(dirty, cached);
		return cached.output;
	}

	let root: HTMLElement;
	try {
		const purify = getPurify();
		const result = purifyConfigured
			? purify.sanitize(dirty)
			: purify.sanitize(dirty, BODY_SANITIZE_OPTIONS);
		if (typeof result === 'string') {
			return result;
		}
		root = result as HTMLElement;
	} catch {
		return '';
	}

	if (articleTitle) {
		removeLeadingDuplicateTitle(root, articleTitle);
	}
	hardenNodeSubtree(root, null, false);

	const output = root.innerHTML;

	if (sanitizeCache.size >= MAX_SANITIZE_CACHE_ENTRIES) {
		const oldestKey = sanitizeCache.keys().next().value;
		if (oldestKey !== undefined) sanitizeCache.delete(oldestKey);
	}
	sanitizeCache.set(dirty, { title: articleTitle, output });
	return output;
}
