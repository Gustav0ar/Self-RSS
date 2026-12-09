import { AppError } from '../middleware/errors.js';

export interface ParsedOpmlFeed {
	feedUrl: string;
	title?: string;
	categoryPath: string[];
}

const XML_ENTITY_REGEX = /&(#\d+|#x[\da-fA-F]+|amp|lt|gt|quot|apos);/g;
const NAMED_XML_ENTITIES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
};

function decodeXmlEntities(raw: string): string {
	if (!raw.includes('&')) return raw;
	return raw.replace(XML_ENTITY_REGEX, (entity, code: string) => {
		const named = NAMED_XML_ENTITIES[code];
		if (named) return named;
		const cp =
			code.startsWith('#x') || code.startsWith('#X')
				? Number.parseInt(code.slice(2), 16)
				: Number.parseInt(code.slice(1), 10);
		if (!Number.isFinite(cp)) return entity;
		try {
			return String.fromCodePoint(cp);
		} catch {
			return entity;
		}
	});
}

function parseAttributes(rawAttrs: string): { title?: string; text?: string; xmlUrl?: string } {
	let title: string | undefined;
	let text: string | undefined;
	let xmlUrl: string | undefined;
	let i = 0;
	const len = rawAttrs.length;
	while (i < len) {
		while (i < len && rawAttrs.charCodeAt(i) <= 32) i += 1;
		if (i >= len) break;
		const nameStart = i;
		while (i < len) {
			const c = rawAttrs.charCodeAt(i);
			if (c <= 32 || c === 61 /* = */ || c === 47 /* / */) break;
			i += 1;
		}
		const name = rawAttrs.slice(nameStart, i);
		while (i < len && rawAttrs.charCodeAt(i) <= 32) i += 1;
		if (i >= len || rawAttrs.charCodeAt(i) !== 61 /* = */) {
			throw AppError.badRequest('Invalid OPML file');
		}
		i += 1;
		while (i < len && rawAttrs.charCodeAt(i) <= 32) i += 1;
		const quote = rawAttrs.charCodeAt(i);
		if (quote !== 34 /* " */ && quote !== 39 /* ' */) {
			throw AppError.badRequest('Invalid OPML file');
		}
		i += 1;
		const valStart = i;
		const valEnd = rawAttrs.indexOf(String.fromCharCode(quote), valStart);
		if (valEnd < 0) {
			throw AppError.badRequest('Invalid OPML file');
		}
		const lower = name.toLowerCase();
		if (lower === 'title') title = decodeXmlEntities(rawAttrs.slice(valStart, valEnd));
		else if (lower === 'text') text = decodeXmlEntities(rawAttrs.slice(valStart, valEnd));
		else if (lower === 'xmlurl') xmlUrl = decodeXmlEntities(rawAttrs.slice(valStart, valEnd));
		i = valEnd + 1;
	}
	return { title, text, xmlUrl };
}

/**
 * Fast, strict linear XML parser for OPML documents. Avoids instantiating a full
 * JSDOM XML document while enforcing well-formed tag nesting and extracting
 * nested `<outline>` category paths and feed URLs identically to DOM traversal.
 */
export function parseOpmlXml(content: string): ParsedOpmlFeed[] {
	const entries: ParsedOpmlFeed[] = [];
	const tagStack: string[] = [];
	const outlinePathStack: Array<{ label: string | null; isFeed: boolean }> = [];
	let seenBody = false;
	let inBody = false;
	let i = 0;
	const len = content.length;

	while (i < len) {
		const lt = content.indexOf('<', i);
		if (lt < 0) break;
		if (content.startsWith('<!--', lt)) {
			const end = content.indexOf('-->', lt + 4);
			if (end < 0) throw AppError.badRequest('Invalid OPML file');
			i = end + 3;
			continue;
		}
		if (content.startsWith('<![CDATA[', lt)) {
			const end = content.indexOf(']]>', lt + 9);
			if (end < 0) throw AppError.badRequest('Invalid OPML file');
			i = end + 3;
			continue;
		}
		if (content.startsWith('<?', lt)) {
			const end = content.indexOf('?>', lt + 2);
			if (end < 0) throw AppError.badRequest('Invalid OPML file');
			i = end + 2;
			continue;
		}
		if (content.startsWith('<!', lt)) {
			const end = content.indexOf('>', lt + 2);
			if (end < 0) throw AppError.badRequest('Invalid OPML file');
			i = end + 1;
			continue;
		}

		// Find closing '>' outside quoted attribute values
		let gt = -1;
		let quoteChar = 0;
		for (let j = lt + 1; j < len; j += 1) {
			const ch = content.charCodeAt(j);
			if (quoteChar !== 0) {
				if (ch === quoteChar) quoteChar = 0;
			} else if (ch === 34 || ch === 39) {
				quoteChar = ch;
			} else if (ch === 62 /* > */) {
				gt = j;
				break;
			} else if (ch === 60 /* < */) {
				throw AppError.badRequest('Invalid OPML file');
			}
		}
		if (gt < 0 || quoteChar !== 0) throw AppError.badRequest('Invalid OPML file');

		const rawTag = content.slice(lt + 1, gt).trim();
		i = gt + 1;
		if (!rawTag) throw AppError.badRequest('Invalid OPML file');

		if (rawTag.startsWith('/')) {
			const closingName = rawTag.slice(1).trim();
			const expected = tagStack.pop();
			if (!expected || expected !== closingName) {
				throw AppError.badRequest('Invalid OPML file');
			}
			const lowerClosing = closingName.toLowerCase();
			if (lowerClosing === 'body') {
				inBody = false;
			} else if (inBody && lowerClosing === 'outline') {
				outlinePathStack.pop();
			}
			continue;
		}

		const selfClosing = rawTag.endsWith('/');
		const inner = selfClosing ? rawTag.slice(0, -1).trimEnd() : rawTag;
		let nameEnd = 0;
		while (nameEnd < inner.length && inner.charCodeAt(nameEnd) > 32) nameEnd += 1;
		const tagName = inner.slice(0, nameEnd);
		if (!tagName) throw AppError.badRequest('Invalid OPML file');
		const lowerTag = tagName.toLowerCase();

		if (lowerTag === 'body') {
			seenBody = true;
			if (!selfClosing) inBody = true;
		}

		if (inBody && lowerTag === 'outline') {
			const parentHasFeed = outlinePathStack.some((item) => item.isFeed);
			const attrs = parseAttributes(inner.slice(nameEnd));
			const label = attrs.title ?? attrs.text ?? '';
			const xmlUrl = attrs.xmlUrl ?? '';
			if (!parentHasFeed && xmlUrl) {
				const categoryPath: string[] = [];
				for (const item of outlinePathStack) {
					if (item.label) categoryPath.push(item.label);
				}
				entries.push({
					feedUrl: xmlUrl,
					title: label || undefined,
					categoryPath,
				});
			}
			if (!selfClosing) {
				outlinePathStack.push({ label: label || null, isFeed: Boolean(xmlUrl) });
			}
		} else if (inBody) {
			// Still validate attribute quoting inside body tags
			if (nameEnd < inner.length) parseAttributes(inner.slice(nameEnd));
		}

		if (!selfClosing) {
			tagStack.push(tagName);
		}
	}

	if (tagStack.length > 0 || !seenBody) {
		throw AppError.badRequest('Invalid OPML file');
	}
	if (entries.length === 0) {
		throw AppError.badRequest('OPML file does not contain any feed entries');
	}
	return entries;
}
