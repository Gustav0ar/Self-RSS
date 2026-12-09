import { promoteLinkedArticleImage } from '@self-feed/shared';
import DOMPurify from 'dompurify';

/**
 * Defense-in-depth sanitization for article HTML on the client.
 *
 * The API already runs DOMPurify over every `contentHtml` it stores
 * (see `packages/api/src/utils/sanitizer.ts`), so the markup we render
 * is expected to be safe. This module re-sanitizes on the client so the
 * web app stays safe even if the server is bypassed, downgraded, or
 * fed a payload that bypasses the API sanitizer (e.g. through a future
 * client that writes directly to the DB).
 *
 * The allowlist mirrors the API's allowlist so the two layers agree on
 * what the reader is allowed to display. Update both together if you
 * intentionally change the surface.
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
	// `style` is intentionally excluded even though the API allows it.
	// Inline styles are an exfiltration / layout-drift vector in the
	// reader, and the visual surface is fully covered by the design
	// system. Drop this if you need inline styles for a specific embed.
	'style',
];

const SANITIZE_OPTIONS = {
	ALLOWED_TAGS,
	ALLOWED_ATTR,
	FORBID_TAGS,
	FORBID_ATTR,
	ADD_ATTR: ['target'],
	// Block any URL scheme that isn't http/https/mailto. The API allows
	// the same. `data:` and `javascript:` are the two vectors that
	// matter most for stored XSS.
	ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
};

const FRAGMENT_SANITIZE_OPTIONS = {
	...SANITIZE_OPTIONS,
	RETURN_DOM_FRAGMENT: true as const,
};

let cachedPurify: ReturnType<typeof DOMPurify> | null = null;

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

	if (
		[
			'youtube.com',
			'www.youtube.com',
			'm.youtube.com',
			'youtube-nocookie.com',
			'www.youtube-nocookie.com',
		].includes(hostname)
	) {
		const id =
			segments[0] === 'watch'
				? parsed.searchParams.get('v')
				: segments[0] === 'embed' || segments[0] === 'shorts'
					? segments[1]
					: null;
		if (!isProviderId(id, /^[a-zA-Z0-9_-]+$/)) return null;
		const embedHost = hostname.includes('youtube-nocookie')
			? 'www.youtube-nocookie.com'
			: 'www.youtube.com';
		return `https://${embedHost}/embed/${id}`;
	}

	if (hostname === 'youtu.be') {
		const id = segments[0] ?? null;
		return isProviderId(id, /^[a-zA-Z0-9_-]+$/) ? `https://www.youtube.com/embed/${id}` : null;
	}

	if (hostname === 'player.vimeo.com' && segments[0] === 'video') {
		const id = segments[1] ?? null;
		return isProviderId(id, /^\d+$/) ? `https://player.vimeo.com/video/${id}` : null;
	}

	if (['vimeo.com', 'www.vimeo.com'].includes(hostname)) {
		const id = segments[0] ?? null;
		return isProviderId(id, /^\d+$/) ? `https://player.vimeo.com/video/${id}` : null;
	}

	if (['streamable.com', 'www.streamable.com'].includes(hostname)) {
		const id = segments[0] === 'e' ? segments[1] : segments[0];
		return isProviderId(id, /^[a-zA-Z0-9]+$/) ? `https://streamable.com/e/${id}` : null;
	}

	if (['videopress.com', 'www.videopress.com', 'video.wordpress.com'].includes(hostname)) {
		const id = segments[0] === 'embed' || segments[0] === 'v' ? segments[1] : null;
		return isProviderId(id, /^[a-zA-Z0-9]+$/) ? `https://videopress.com/embed/${id}` : null;
	}

	if (
		['videos.files.wordpress.com', 'videos.wordpress.com'].includes(hostname) &&
		segments.length > 0
	) {
		parsed.protocol = 'https:';
		return parsed.toString();
	}

	if (hostname === 'platform.twitter.com' && parsed.pathname === '/embed/Tweet.html') {
		const id = parsed.searchParams.get('id');
		return isProviderId(id, /^\d+$/)
			? `https://platform.twitter.com/embed/Tweet.html?id=${id}`
			: null;
	}

	return null;
}

function removeIframeAndEmptyParent(iframe: Element) {
	const parent = iframe.parentElement;
	iframe.remove();
	if (
		parent &&
		['P', 'DIV', 'FIGURE', 'SECTION', 'ARTICLE'].includes(parent.tagName) &&
		parent.childElementCount === 0 &&
		!parent.textContent?.trim()
	) {
		parent.remove();
	}
}

function getPurify(): ReturnType<typeof DOMPurify> {
	if (cachedPurify) return cachedPurify;
	// In the browser, DOMPurify uses the global `window`. In a non-DOM
	// test environment it returns a stub that throws — guard with a
	// feature check so tests that don't mount jsdom can still import
	// this module.
	if (typeof window === 'undefined' || typeof document === 'undefined') {
		throw new Error('sanitizeArticleHtml requires a DOM environment');
	}
	cachedPurify = DOMPurify(window);
	return cachedPurify;
}

const MAX_SANITIZE_CACHE_ENTRIES = 64;
const sanitizeCache = new Map<string, string>();
const EXTERNAL_HTTP_REGEX = /^https?:\/\//i;
const WHITESPACE_COLLAPSE_REGEX = /\s+/g;
const EMPTY_CONTAINER_TAGS = new Set(['P', 'DIV', 'FIGURE', 'SECTION', 'ARTICLE']);
const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const MEDIA_KEEP_TAGS = new Set(['IMG', 'VIDEO', 'AUDIO', 'IFRAME', 'PICTURE']);
const LEADING_BLOCK_TAGS = new Set(['IMG', 'PICTURE', 'VIDEO', 'AUDIO', 'IFRAME', 'HR']);

let cachedSerializerDiv: HTMLDivElement | null = null;

function normalizeTitleText(text: string): string {
	return text.replace(WHITESPACE_COLLAPSE_REGEX, ' ').trim().toLowerCase();
}

function removeLeadingDuplicateTitle(root: DocumentFragment, articleTitle: string): void {
	const normalizedTarget = normalizeTitleText(articleTitle);
	if (!normalizedTarget) return;

	// Walk in document order stopping at the first prose/media or matching heading.
	const stack: Node[] = [];
	for (let i = root.childNodes.length - 1; i >= 0; i -= 1) {
		stack.push(root.childNodes[i]!);
	}

	while (stack.length > 0) {
		const node = stack.pop()!;
		if (node.nodeType === 3 /* TEXT_NODE */) {
			if ((node.textContent ?? '').trim().length > 0) return;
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
			if ((el.textContent ?? '').trim().length > 0) return;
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
 * Single-pass bottom-up hardening directly over DOMPurify's DocumentFragment.
 * Avoids a second DOMParser parse, 7 separate querySelectorAll passes, and
 * quadratic empty-container checks. Returns true if the subtree has visible
 * text or kept media.
 */
function hardenNodeSubtree(node: Node): boolean {
	let hasVisibleContent = false;
	let child = node.firstChild;
	while (child) {
		const next = child.nextSibling;
		if (child.nodeType === 3 /* TEXT_NODE */) {
			if ((child.textContent ?? '').trim().length > 0) {
				hasVisibleContent = true;
			}
		} else if (child.nodeType === 1 /* ELEMENT_NODE */) {
			const el = child as Element;
			const tag = el.tagName;

			if (tag === 'IFRAME') {
				if (el.classList.contains('embedded-media')) {
					removeIframeAndEmptyParent(el);
					child = next;
					continue;
				}
				const embedUrl = getApprovedEmbedUrl(el.getAttribute('src') ?? '');
				if (!embedUrl) {
					removeIframeAndEmptyParent(el);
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
				promoteLinkedArticleImage(el);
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
				hardenNodeSubtree(el);
				hasVisibleContent = true;
				child = next;
				continue;
			}

			if (tag === 'SOURCE') {
				el.setAttribute('referrerpolicy', 'no-referrer');
				child = next;
				continue;
			}

			const childHasContent = hardenNodeSubtree(el);

			if (tag === 'A') {
				const href = el.getAttribute('href');
				if (href && EXTERNAL_HTTP_REGEX.test(href)) {
					el.setAttribute('target', '_blank');
					el.setAttribute('rel', 'noopener noreferrer nofollow');
				}
			}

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
	const cacheKey = `${articleTitle}\0${dirty}`;
	const cached = sanitizeCache.get(cacheKey);
	if (cached !== undefined) {
		// Refresh LRU position
		sanitizeCache.delete(cacheKey);
		sanitizeCache.set(cacheKey, cached);
		return cached;
	}

	let fragment: DocumentFragment;
	try {
		const result = getPurify().sanitize(dirty, FRAGMENT_SANITIZE_OPTIONS);
		if (typeof result === 'string') {
			return result;
		}
		fragment = result as DocumentFragment;
	} catch {
		return '';
	}

	if (articleTitle) {
		removeLeadingDuplicateTitle(fragment, articleTitle);
	}
	hardenNodeSubtree(fragment);

	if (!cachedSerializerDiv) {
		cachedSerializerDiv = document.createElement('div');
	}
	cachedSerializerDiv.replaceChildren(fragment);
	const output = cachedSerializerDiv.innerHTML;
	cachedSerializerDiv.replaceChildren();

	if (sanitizeCache.size >= MAX_SANITIZE_CACHE_ENTRIES) {
		const oldestKey = sanitizeCache.keys().next().value;
		if (oldestKey !== undefined) sanitizeCache.delete(oldestKey);
	}
	sanitizeCache.set(cacheKey, output);
	return output;
}
