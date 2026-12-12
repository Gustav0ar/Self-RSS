import type { ArticleRepository } from '../repositories/article.repository.js';
// Shape of a single article as serialized for the API response and
// stored in the per-article detail cache. Derived from the repository
// query so adding a column there propagates here automatically. We
// Omit the raw Date fields and re-add them as ISO strings, since the
// repository returns Dates but the API contract (and the JSON we
// stash in Redis) is string-only.
export type ArticleDetailResponse = Omit<
	NonNullable<Awaited<ReturnType<ArticleRepository['findDetailForUser']>>>,
	'publishedAt' | 'fetchedAt' | 'enrichmentQueuedAt' | 'enrichmentAttemptedAt' | 'enrichedAt'
> & {
	publishedAt: string | null;
	fetchedAt: string;
	enrichmentQueuedAt: string | null;
	enrichmentAttemptedAt: string | null;
	enrichedAt: string | null;
	isEnriched: boolean;
};

// Older API processes share these caches and can patch flags without revisions.
// Keep revision metadata only in responses assembled with current SQLite state.
export type CachedArticleDetail = Omit<ArticleDetailResponse, 'readRevision' | 'savedRevision'>;
