import type { ArticleListItem, SortOrder } from '@self-feed/shared';

export function articleSortTime(article: ArticleListItem) {
	const raw = article.displayedAt || article.publishedAt;
	if (!raw) return 0;
	const timestamp = Date.parse(raw);
	return Number.isFinite(timestamp) ? timestamp : 0;
}

export function compareArticlesBySortOrder(
	a: ArticleListItem,
	b: ArticleListItem,
	sort: SortOrder,
) {
	const timeDelta = articleSortTime(a) - articleSortTime(b);
	if (timeDelta !== 0) {
		return sort === 'oldest' ? timeDelta : -timeDelta;
	}

	const idDelta = a.id.localeCompare(b.id);
	return sort === 'oldest' ? idDelta : -idDelta;
}

/**
 * True when `s` is a canonical 24-char UTC ISO-8601 timestamp (`YYYY-MM-DDTHH:mm:ss.sssZ`).
 * For canonical UTC ISO strings, lexicographical comparison matches chronological order.
 */
function isCanonicalIsoUtc(s: string): boolean {
	if (s.length !== 24) return false;
	if (
		s.charCodeAt(4) !== 45 ||
		s.charCodeAt(7) !== 45 ||
		s.charCodeAt(10) !== 84 ||
		s.charCodeAt(13) !== 58 ||
		s.charCodeAt(16) !== 58 ||
		s.charCodeAt(19) !== 46 ||
		s.charCodeAt(23) !== 90
	) {
		return false;
	}
	for (let i = 0; i < 23; i += 1) {
		if (i === 4 || i === 7 || i === 10 || i === 13 || i === 16 || i === 19) continue;
		const c = s.charCodeAt(i);
		if (c < 48 || c > 57) return false;
	}
	return true;
}

function isAlreadyOrdered(articles: readonly ArticleListItem[], sort: SortOrder): boolean {
	if (articles.length <= 1) return true;
	const oldest = sort === 'oldest';
	let prevRaw = articles[0]!.displayedAt || articles[0]!.publishedAt || '';
	let prevIso = isCanonicalIsoUtc(prevRaw);
	let prevTime = prevIso ? 0 : prevRaw ? Date.parse(prevRaw) : 0;
	if (!prevIso && !Number.isFinite(prevTime)) prevTime = 0;
	let prevId = articles[0]!.id;

	for (let i = 1; i < articles.length; i += 1) {
		const article = articles[i]!;
		const raw = article.displayedAt || article.publishedAt || '';
		if (raw === prevRaw) {
			const idCmp = prevId.localeCompare(article.id);
			if (oldest ? idCmp > 0 : idCmp < 0) return false;
			prevId = article.id;
			continue;
		}
		const iso = isCanonicalIsoUtc(raw);
		if (iso && prevIso) {
			if (oldest ? raw < prevRaw : raw > prevRaw) return false;
			prevRaw = raw;
			prevId = article.id;
			continue;
		}
		if (prevIso) {
			prevTime = Date.parse(prevRaw);
			if (!Number.isFinite(prevTime)) prevTime = 0;
			prevIso = false;
		}
		let time = raw ? Date.parse(raw) : 0;
		if (!Number.isFinite(time)) time = 0;
		if (time !== prevTime) {
			if (oldest ? time < prevTime : time > prevTime) return false;
		} else {
			const idCmp = prevId.localeCompare(article.id);
			if (oldest ? idCmp > 0 : idCmp < 0) return false;
		}
		prevRaw = raw;
		prevTime = time;
		prevIso = iso;
		prevId = article.id;
	}
	return true;
}

export function sortArticlesByDisplayOrder(articles: readonly ArticleListItem[], sort: SortOrder) {
	if (isAlreadyOrdered(articles, sort)) {
		return articles as ArticleListItem[];
	}
	// Precompute timestamps once (O(N) Date.parse calls instead of O(N log N)).
	const oldest = sort === 'oldest';
	const decorated = articles.map((article) => ({
		article,
		time: articleSortTime(article),
	}));
	decorated.sort((a, b) => {
		const timeDelta = a.time - b.time;
		if (timeDelta !== 0) return oldest ? timeDelta : -timeDelta;
		const idDelta = a.article.id.localeCompare(b.article.id);
		return oldest ? idDelta : -idDelta;
	});
	return decorated.map((entry) => entry.article);
}
