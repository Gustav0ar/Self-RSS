import { type DefaultTreeAdapterTypes, parse, serialize } from 'parse5';
import {
	getProviderFromUrl,
	parseDimension,
	toEmbedUrl,
	VIDEO_LOADER_PLACEHOLDER_PATH,
} from './html-sanitizer.js';
import {
	ARTICLE_CHROME_CLASS_SUBSTRINGS,
	ARTICLE_CHROME_EXACT_CLASSES,
	ARTICLE_CHROME_TAGS,
} from './sanitizer-policy.js';

type Parse5Element = DefaultTreeAdapterTypes.Element;
type Parse5ChildNode = DefaultTreeAdapterTypes.ChildNode;
type Parse5ParentNode = DefaultTreeAdapterTypes.ParentNode;
type Parse5TextNode = DefaultTreeAdapterTypes.TextNode;

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml' as Parse5Element['namespaceURI'];
const MEDIA_TAG_NAMES = new Set(['img', 'iframe', 'video', 'audio', 'source']);
const LAZY_PLAYER_CLASSES = new Set(['rll-youtube-player', 'rll-vimeo-player', 'rll-video-player']);
const PLACEHOLDER_CONTAINER_TAGS = new Set(['p', 'div', 'figure']);
const EMPTY_WRAPPER_TAGS = new Set(['p', 'div', 'section', 'article']);
const WHITESPACE_SPLIT = /\s+/;
const TWITTER_STATUS_URL_REGEX =
	/https?:\/\/(?:www\.)?(?:twitter\.com|x\.com)\/[^\s"']+\/status\/(\d+)/i;
const INLINE_EMBED_PATTERNS = [
	/\.src\s*=\s*["']([^"']+)["']/i,
	/src\s*:\s*["']([^"']+)["']/i,
	/["'](https?:\/\/(?:www\.)?(?:youtube\.com|youtu\.be|player\.vimeo\.com|vimeo\.com|streamable\.com|videopress\.com|videos\.(?:files\.)?wordpress\.com)[^"'\s<]+)["']/i,
];

function isElement(node: Parse5ChildNode): node is Parse5Element {
	return 'tagName' in node && 'attrs' in node;
}

function isText(node: Parse5ChildNode): node is Parse5TextNode {
	return node.nodeName === '#text';
}

function getAttr(el: Parse5Element, name: string): string | null {
	for (const attr of el.attrs) {
		if (attr.name === name) return attr.value;
	}
	return null;
}

function setAttr(el: Parse5Element, name: string, value: string): void {
	for (const attr of el.attrs) {
		if (attr.name === name) {
			attr.value = value;
			return;
		}
	}
	el.attrs.push({ name, value });
}

function hasClassToken(el: Parse5Element, token: string): boolean {
	const raw = getAttr(el, 'class');
	if (!raw) return false;
	for (const part of raw.trim().split(WHITESPACE_SPLIT)) {
		if (part === token) return true;
	}
	return false;
}

function createElement(
	tagName: string,
	attrs: Array<{ name: string; value: string }>,
): Parse5Element {
	return {
		nodeName: tagName,
		tagName,
		attrs,
		namespaceURI: HTML_NAMESPACE,
		childNodes: [],
		parentNode: null,
	};
}

function appendChild(parent: Parse5Element, child: Parse5ChildNode): void {
	child.parentNode = parent;
	parent.childNodes.push(child);
}

function removeNode(node: Parse5ChildNode): void {
	const parent = node.parentNode as Parse5ParentNode | null;
	if (!parent?.childNodes) return;
	const index = parent.childNodes.indexOf(node);
	if (index !== -1) {
		parent.childNodes.splice(index, 1);
		node.parentNode = null;
	}
}

function replaceNode(target: Parse5ChildNode, replacement: Parse5ChildNode): void {
	const parent = target.parentNode as Parse5ParentNode | null;
	if (!parent?.childNodes) return;
	const index = parent.childNodes.indexOf(target);
	if (index !== -1) {
		replacement.parentNode = parent;
		parent.childNodes[index] = replacement;
		target.parentNode = null;
	}
}

function countChildElements(el: Parse5Element): number {
	let count = 0;
	for (const child of el.childNodes) {
		if (isElement(child)) count += 1;
	}
	return count;
}

function getTextContent(node: Parse5ChildNode): string {
	if (isText(node)) return node.value;
	if (!isElement(node)) return '';
	let out = '';
	for (const child of node.childNodes) {
		out += getTextContent(child);
	}
	return out;
}

function collectElements(root: Parse5ParentNode): Parse5Element[] {
	const result: Parse5Element[] = [];
	const visit = (parent: Parse5ParentNode) => {
		for (const child of parent.childNodes) {
			if (isElement(child)) {
				result.push(child);
				visit(child);
			}
		}
	};
	visit(root);
	return result;
}

function findFirstContentElement(root: Parse5ParentNode): Parse5Element | null {
	const visit = (parent: Parse5ParentNode): Parse5Element | null => {
		for (const child of parent.childNodes) {
			if (!isElement(child)) continue;
			if (hasClassToken(child, 'entry-content') || hasClassToken(child, 'post-content')) {
				return child;
			}
			const found = visit(child);
			if (found) return found;
		}
		return null;
	};
	return visit(root);
}

function findFirstDescendant(
	root: Parse5Element,
	predicate: (el: Parse5Element) => boolean,
): Parse5Element | null {
	for (const child of root.childNodes) {
		if (!isElement(child)) continue;
		if (predicate(child)) return child;
		const nested = findFirstDescendant(child, predicate);
		if (nested) return nested;
	}
	return null;
}

function isAttachedUnder(node: Parse5ChildNode, root: Parse5Element): boolean {
	let current = node.parentNode as Parse5ChildNode | null;
	while (current) {
		if (current === root) return true;
		current = current.parentNode as Parse5ChildNode | null;
	}
	return false;
}

function promoteLazyAttribute(el: Parse5Element, attribute: 'src' | 'srcset' | 'poster'): void {
	if (getAttr(el, attribute)) return;
	const lazyValue = getAttr(el, `data-${attribute}`) ?? getAttr(el, `data-lazy-${attribute}`);
	if (lazyValue) setAttr(el, attribute, lazyValue);
}

function extractEmbedUrlFromInlineScript(markup: string): string | null {
	for (const pattern of INLINE_EMBED_PATTERNS) {
		const match = markup.match(pattern);
		const candidate = match?.[1];
		if (!candidate) continue;
		const embedded = toEmbedUrl(candidate);
		if (embedded) return embedded.embedUrl;
	}
	return null;
}

function createEmbeddedIframe(
	source: string,
	title: string,
	width?: string | null,
	height?: string | null,
): Parse5Element {
	const embedded = toEmbedUrl(source);
	const provider = embedded?.provider ?? getProviderFromUrl(source);
	const attrs: Array<{ name: string; value: string }> = [
		{ name: 'src', value: source },
		{ name: 'title', value: title },
		{ name: 'frameborder', value: '0' },
		{ name: 'allowfullscreen', value: 'allowfullscreen' },
	];
	const parsedWidth = parseDimension(width);
	if (parsedWidth) attrs.push({ name: 'width', value: String(parsedWidth) });
	const parsedHeight = parseDimension(height);
	if (parsedHeight) attrs.push({ name: 'height', value: String(parsedHeight) });
	attrs.push({ name: 'class', value: `embedded-media embedded-media--${provider}` });
	if (provider === 'x') {
		attrs.push({ name: 'scrolling', value: 'no' });
		attrs.push({ name: 'style', value: 'overflow: hidden;' });
	}
	return createElement('iframe', attrs);
}

function matchesLazyEmbedContainer(el: Parse5Element): boolean {
	if (getAttr(el, 'data-video-url') || getAttr(el, 'data-embed-url')) return true;
	if (!getAttr(el, 'data-src')) return false;
	if (MEDIA_TAG_NAMES.has(el.tagName)) return false;
	const rawClass = getAttr(el, 'class');
	if (rawClass) {
		for (const token of rawClass.trim().split(WHITESPACE_SPLIT)) {
			if (LAZY_PLAYER_CLASSES.has(token)) return true;
		}
	}
	return true;
}

function matchesVideoWidgetContainer(el: Parse5Element): boolean {
	const tag = el.tagName;
	if (tag !== 'div' && tag !== 'figure') return false;
	const rawClass = getAttr(el, 'class') ?? '';
	if (rawClass.includes('videopress')) return true;
	if (tag === 'div') {
		if (getAttr(el, 'data-block-name') === 'core/video') return true;
		if (rawClass.includes('video_widget')) return true;
		const id = getAttr(el, 'id') ?? '';
		if (id.endsWith('-iframe')) return true;
	}
	return false;
}

function normalizeLazyMedia(root: Parse5Element): void {
	for (const el of collectElements(root)) {
		if (!MEDIA_TAG_NAMES.has(el.tagName)) continue;
		promoteLazyAttribute(el, 'src');
		promoteLazyAttribute(el, 'srcset');
		promoteLazyAttribute(el, 'poster');
	}

	for (const el of collectElements(root)) {
		if (!isAttachedUnder(el, root) || !matchesLazyEmbedContainer(el)) continue;
		const source =
			getAttr(el, 'data-src')?.trim() ??
			getAttr(el, 'data-video-url')?.trim() ??
			getAttr(el, 'data-embed-url')?.trim();
		if (!source) continue;
		replaceNode(
			el,
			createEmbeddedIframe(
				source,
				getAttr(el, 'data-alt') ?? getAttr(el, 'title') ?? 'Embedded video',
			),
		);
	}

	for (const el of collectElements(root)) {
		if (!isAttachedUnder(el, root) || !matchesVideoWidgetContainer(el)) continue;
		const candidate =
			getAttr(el, 'data-src')?.trim() ??
			getAttr(el, 'data-url')?.trim() ??
			getAttr(el, 'data-video-url')?.trim() ??
			getAttr(
				findFirstDescendant(el, (child) => child.tagName === 'iframe') ?? createElement('span', []),
				'src',
			)?.trim() ??
			getAttr(
				findFirstDescendant(
					el,
					(child) =>
						child.tagName === 'source' &&
						child.parentNode !== null &&
						isElement(child.parentNode as Parse5ChildNode) &&
						(child.parentNode as Parse5Element).tagName === 'video',
				) ?? createElement('span', []),
				'src',
			)?.trim() ??
			getAttr(
				findFirstDescendant(el, (child) => child.tagName === 'video') ?? createElement('span', []),
				'src',
			)?.trim() ??
			extractEmbedUrlFromInlineScript(serialize(el));
		if (!candidate) continue;
		const embedded = toEmbedUrl(candidate);
		if (embedded) {
			replaceNode(
				el,
				createEmbeddedIframe(embedded.embedUrl, getAttr(el, 'title') ?? 'Embedded video'),
			);
		}
	}

	for (const link of collectElements(root)) {
		if (link.tagName !== 'a' || !isAttachedUnder(link, root)) continue;
		const href = getAttr(link, 'href')?.trim();
		if (!href) continue;
		const parent = link.parentNode as Parse5Element | null;
		if (!parent || parent === root || !isElement(parent)) continue;

		const embedded = toEmbedUrl(href);
		if (
			embedded &&
			countChildElements(parent) <= 2 &&
			getTextContent(parent).trim().length <= 140
		) {
			replaceNode(
				parent,
				createEmbeddedIframe(embedded.embedUrl, getAttr(link, 'title') ?? 'Embedded video'),
			);
			continue;
		}

		if (TWITTER_STATUS_URL_REGEX.test(href) && countChildElements(parent) <= 2) {
			const blockquote = createElement('blockquote', [{ name: 'class', value: 'twitter-tweet' }]);
			const anchor = createElement('a', [{ name: 'href', value: href }]);
			appendChild(anchor, {
				nodeName: '#text',
				value: href,
				parentNode: anchor,
			});
			appendChild(blockquote, anchor);
			replaceNode(parent, blockquote);
		}
	}
}

function removeVideoLoaderPlaceholders(root: Parse5Element): void {
	for (const image of collectElements(root)) {
		if (image.tagName !== 'img' || !isAttachedUnder(image, root)) continue;
		const src = getAttr(image, 'src')?.trim() ?? '';
		if (!src.includes(VIDEO_LOADER_PLACEHOLDER_PATH)) continue;

		let container: Parse5Element | null = null;
		let current = image.parentNode as Parse5Element | null;
		while (current && isElement(current)) {
			if (PLACEHOLDER_CONTAINER_TAGS.has(current.tagName)) {
				container = current;
				break;
			}
			if (current === root) break;
			current = current.parentNode as Parse5Element | null;
		}
		if (!container && image.parentNode && isElement(image.parentNode as Parse5ChildNode)) {
			container = image.parentNode as Parse5Element;
		}
		if (!container || container === root) continue;

		const hasNearbyMedia =
			findFirstDescendant(
				container,
				(el) => el.tagName === 'iframe' || el.tagName === 'video' || el.tagName === 'source',
			) !== null;
		const hasNearbyLink =
			findFirstDescendant(container, (el) => {
				if (el.tagName !== 'a') return false;
				const href = getAttr(el, 'href') ?? '';
				return (
					href.includes('streamable.com') ||
					href.includes('videopress.com') ||
					href.includes('wordpress.com')
				);
			}) !== null;
		if (!hasNearbyMedia && !hasNearbyLink) {
			removeNode(container);
		}
	}
}

function isArticleChromeElement(el: Parse5Element): boolean {
	if (ARTICLE_CHROME_TAGS.has(el.tagName)) return true;
	if (el.tagName === 'img' && (getAttr(el, 'src') ?? '').includes(VIDEO_LOADER_PLACEHOLDER_PATH)) {
		return true;
	}
	const rawId = getAttr(el, 'id');
	if (rawId && (rawId === 'comments' || rawId.includes('comments'))) return true;
	const rawClass = getAttr(el, 'class');
	if (rawClass) {
		if (rawClass.startsWith('code-block')) return true;
		for (const sub of ARTICLE_CHROME_CLASS_SUBSTRINGS) {
			if (rawClass.includes(sub)) return true;
		}
		for (const token of rawClass.trim().split(WHITESPACE_SPLIT)) {
			if (ARTICLE_CHROME_EXACT_CLASSES.has(token)) return true;
		}
	}
	return false;
}

/**
 * Extracts and normalizes article body HTML from a full publisher page using
 * `parse5` (no JSDOM dependency or DOM runtime allocation).
 */
export function extractArticleContentFromPageHtml(normalizedHtml: string): string | null {
	if (!normalizedHtml.trim()) return null;
	const doc = parse(normalizedHtml);
	const content = findFirstContentElement(doc);
	if (!content) return null;

	normalizeLazyMedia(content);
	removeVideoLoaderPlaceholders(content);

	for (const el of collectElements(content)) {
		if (!isAttachedUnder(el, content)) continue;
		if (el.tagName === 'iframe') {
			const src = getAttr(el, 'src')?.trim() ?? '';
			if (!toEmbedUrl(src)) {
				removeNode(el);
				continue;
			}
		}
		if (isArticleChromeElement(el)) {
			removeNode(el);
		}
	}

	// Prune empty wrapper elements bottom-up so nested empty shells collapse too.
	const remaining = collectElements(content);
	for (let i = remaining.length - 1; i >= 0; i--) {
		const el = remaining[i]!;
		if (!isAttachedUnder(el, content) || !EMPTY_WRAPPER_TAGS.has(el.tagName)) continue;
		if (countChildElements(el) > 0) continue;
		if (getTextContent(el).trim().length > 0) continue;
		removeNode(el);
	}

	const html = serialize(content).trim();
	return html || null;
}
