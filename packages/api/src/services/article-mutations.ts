import type { ArticleMutationAck, ArticleMutationBatch } from '@self-feed/shared';
import { AppError } from '../middleware/errors.js';
import type { ArticleService } from './article.service.js';

/** Preserve order and single-item side effects. A lost response is safe to retry by mutation ID. */
export async function applyArticleMutations(
	articles: Pick<ArticleService, 'markRead' | 'setSaved'>,
	userId: string,
	mutations: ArticleMutationBatch['mutations'],
	clientId: string | null,
): Promise<ArticleMutationAck[]> {
	const receipts: ArticleMutationAck[] = [];
	for (const { articleId, kind, desiredState, source, mutationId, baseRevision } of mutations) {
		const options = { mutationId, baseRevision };
		try {
			const result =
				kind === 'read'
					? await articles.markRead(userId, articleId, desiredState, source, clientId, options)
					: await articles.setSaved(userId, articleId, desiredState, clientId, options);
			receipts.push({ mutationId, result });
		} catch (error) {
			if (!(error instanceof AppError) || error.statusCode !== 404) throw error;
			receipts.push({ mutationId, result: null });
		}
	}
	return receipts;
}
