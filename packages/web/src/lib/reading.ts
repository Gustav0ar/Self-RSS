import type { ArticleListItem, ReadingSettings } from '@self-feed/shared';

export function activeMutes(settings: ReadingSettings, now = Date.now()) {
	const active = (prefix: string) => (item: string) =>
		(settings.muteUntil?.[prefix + item] ?? Infinity) > now;
	return {
		mutedAuthors: settings.mutedAuthors.filter(active('author:')),
		mutedKeywords: settings.mutedKeywords.filter(active('keyword:')),
	};
}

export function filterStories<
	T extends Pick<ArticleListItem, 'title' | 'excerpt' | 'feedTitle' | 'author'>,
>(items: T[], settings?: ReadingSettings, now = Date.now()) {
	if (!settings || (!settings.mutedAuthors.length && !settings.mutedKeywords.length)) return items;
	const { mutedAuthors, mutedKeywords } = activeMutes(settings, now);
	const authors = new Set(mutedAuthors.map((a) => a.toLowerCase()));
	const terms = mutedKeywords.map((t) => t.toLowerCase());
	return items.filter((item) => {
		if (item.author && authors.has(item.author.trim().toLowerCase())) return false;
		const text = [item.title, item.excerpt, item.feedTitle].join(' ').toLowerCase();
		return !terms.some((term) => text.includes(term));
	});
}

function storyUrl(item: ArticleListItem) {
	if (item.canonicalUrl) {
		try {
			const url = new URL(item.canonicalUrl);
			url.hash = '';
			for (const key of [...url.searchParams.keys()]) {
				if (/^(utm_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
			}
			if (url.pathname !== '/' || url.search) return url.href;
		} catch {
			/* Some feeds supply relative links. */
		}
	}
}

export function groupStories(
	items: ArticleListItem[],
	expanded: ReadonlySet<string>,
	enabled = true,
	readGroupedCopies = false,
) {
	const sources = new Map<string, number>();
	const copies = new Map<string, string[]>();
	if (!enabled) return { articles: items, sources, copies };
	// Publishers sometimes reuse a single link for unrelated stories. Require
	// a matching headline and either a specific link or identical body copy.
	const titles = items.map((item) => item.title?.trim().toLowerCase());
	const unique = new Set(titles);
	if (unique.size === items.length) return { articles: items, sources, copies };
	const repeats = new Set<string>();
	for (const title of titles) {
		if (title && !unique.delete(title)) repeats.add(title);
	}
	const matches = new Map<string, ArticleListItem[]>();
	const groups: ArticleListItem[][] = [];
	for (const [index, item] of items.entries()) {
		const title = titles[index];
		if (!title || !repeats.has(title)) {
			groups.push([item]);
			continue;
		}
		const url = storyUrl(item);
		const excerpt = item.excerpt?.trim().toLowerCase();
		const linkKey = url && JSON.stringify([title, 'url', url]);
		const textKey = excerpt && JSON.stringify([title, 'text', excerpt]);
		const group = (linkKey && matches.get(linkKey)) || (textKey && matches.get(textKey));
		if (group && !group.some((other) => other.feedId === item.feedId)) {
			group.push(item);
			continue;
		}
		const next = [item];
		groups.push(next);
		if (linkKey && !matches.has(linkKey)) matches.set(linkKey, next);
		if (textKey && !matches.has(textKey)) matches.set(textKey, next);
	}
	const articles: ArticleListItem[] = [];
	for (const group of groups) {
		const first = group[0]!;
		if (group.length > 1) {
			sources.set(first.id, group.length);
			if (!expanded.has(first.id)) {
				if (readGroupedCopies)
					copies.set(
						first.id,
						group
							.slice(1)
							.filter((item) => !item.isRead)
							.map((item) => item.id),
					);
				articles.push(first);
				continue;
			}
		}
		articles.push(...group);
	}
	return { articles: sources.size ? articles : items, sources, copies };
}
