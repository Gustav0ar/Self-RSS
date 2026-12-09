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

function isAlreadyOrdered(articles: readonly ArticleListItem[], sort: SortOrder): boolean {
	if (articles.length <= 1) return true;
	const oldest = sort === 'oldest';
	let prevRaw = articles[0]!.displayedAt || articles[0]!.publishedAt || '';
	let prevTime = prevRaw ? Date.parse(prevRaw) : 0;
	if (!Number.isFinite(prevTime)) prevTime = 0;
	let prevId = articles[0]!.id;

	for (let i = 1; i < articles.length; i += 1) {
		const article = articles[i]!;
		const raw = article.displayedAt || article.publishedAt || '';
		let time: number;
		if (raw === prevRaw) {
			time = prevTime;
		} else {
			time = raw ? Date.parse(raw) : 0;
			if (!Number.isFinite(time)) time = 0;
		}
		if (time !== prevTime) {
			if (oldest ? time < prevTime : time > prevTime) return false;
		} else {
			const idCmp = prevId.localeCompare(article.id);
			if (oldest ? idCmp > 0 : idCmp < 0) return false;
		}
		prevRaw = raw;
		prevTime = time;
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
