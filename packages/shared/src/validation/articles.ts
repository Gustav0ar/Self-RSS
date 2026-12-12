import { z } from 'zod';
import { ARTICLE_MUTATION_BATCH_LIMIT } from '../contracts/api.js';

export const markReadSchema = z.object({
	read: z.boolean(),
	source: z.enum(['manual', 'auto_navigate', 'auto_open']).optional().default('manual'),
	mutationId: z.string().uuid().optional(),
	baseRevision: z.number().int().nonnegative().optional(),
});

export const saveArticleSchema = z.object({
	saved: z.boolean(),
	mutationId: z.string().uuid().optional(),
	baseRevision: z.number().int().nonnegative().optional(),
});

export const articleMutationBatchSchema = z.object({
	mutations: z
		.array(
			z.object({
				articleId: z.string().uuid(),
				mutationId: z.string().uuid(),
				kind: z.enum(['read', 'saved']),
				desiredState: z.boolean(),
				baseRevision: markReadSchema.shape.baseRevision,
				source: markReadSchema.shape.source,
			}),
		)
		.min(1)
		.max(ARTICLE_MUTATION_BATCH_LIMIT)
		.refine(
			(items) => new Set(items.map((item) => item.mutationId)).size === items.length,
			'Mutation IDs must be unique',
		),
});
export type ArticleMutationBatch = z.infer<typeof articleMutationBatchSchema>;

export const markAllReadSchema = z
	.object({
		categoryId: z.string().uuid().optional(),
		feedId: z.string().uuid().optional(),
	})
	.refine((value) => !(value.categoryId && value.feedId), {
		message: 'Specify either categoryId or feedId, not both',
		path: ['feedId'],
	});

export const olderReadSchema = markAllReadSchema.and(
	z.object({
		days: z.number().int().min(1).max(3650),
		preview: z.boolean(),
		before: z.number().int().positive().optional(),
		reviewId: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
	}),
);
export type OlderReadInput = z.infer<typeof olderReadSchema>;
export const undoReadSchema = z.object({ undoId: z.string().uuid() });
export const openArticleSchema = z.object({
	articleId: z.string().uuid(),
	openedAt: z.number().int().positive().safe(),
});
export const readingPositionSchema = z.object({
	fraction: z.number().min(0).max(1),
	recordedAt: z.number().int().positive().safe().optional(),
	paragraph: z.number().int().min(0).max(100000).optional(),
	device: z.enum(['web', 'android']),
});
export type ReadingPosition = z.infer<typeof readingPositionSchema>;

export interface ReadingHistoryEntry {
	id: string;
	title: string;
	feedTitle: string;
	author: string | null;
	excerpt: string | null;
	openedAt: number;
	position: ReadingPosition | null;
}

export const articleQuerySchema = z.object({
	categoryId: z.string().uuid().optional(),
	feedId: z.string().uuid().optional(),
	unreadOnly: z
		.string()
		.transform((v) => v === 'true')
		.optional(),
	savedOnly: z
		.string()
		.transform((v) => v === 'true')
		.optional(),
	sort: z.enum(['latest', 'oldest']).optional().default('latest'),
	cursor: z.string().optional(),
	limit: z.string().transform(Number).pipe(z.number().int().min(1).max(100)).optional().default(20),
});

export const articleDetailQuerySchema = z.object({
	id: z.string().uuid(),
});

export const ARTICLE_STATE_LOOKUP_LIMIT = 100;

export const articleStateLookupSchema = z.object({
	articleIds: z.array(z.string().uuid()).min(1).max(ARTICLE_STATE_LOOKUP_LIMIT),
});

export const ARTICLE_DETAIL_BATCH_LIMIT = 20;

export const articleDetailBatchSchema = z.object({
	articleIds: z.array(z.string().uuid()).min(1).max(ARTICLE_DETAIL_BATCH_LIMIT),
});

const readStateEventMetadataSchema = z.object({
	eventId: z.string().min(1),
	clientId: z.string().min(1).nullable(),
	updatedAt: z.string().min(1),
});

export const articleReadStateChangedEventSchema = readStateEventMetadataSchema.extend({
	type: z.literal('article.read_state_changed'),
	articleId: z.string().min(1),
	feedId: z.string().min(1),
	isRead: z.boolean(),
	revision: z.number().int().nonnegative().optional(),
	source: z.string().min(1),
});

export const articleSavedStateChangedEventSchema = readStateEventMetadataSchema.extend({
	type: z.literal('article.saved_state_changed'),
	articleId: z.string().min(1),
	feedId: z.string().min(1),
	isSaved: z.boolean(),
	revision: z.number().int().nonnegative().optional(),
});

export const articlesMarkedReadEventSchema = readStateEventMetadataSchema.extend({
	type: z.literal('articles.marked_read'),
	feedIds: z.array(z.string().min(1)),
	scope: z.object({
		categoryId: z.string().min(1).optional(),
		feedId: z.string().min(1).optional(),
	}),
	markedCount: z.number().int().nonnegative(),
});

export const articlesNewEventSchema = z.object({
	type: z.literal('articles.new'),
	eventId: z.string().min(1),
	feedId: z.string().min(1),
	articleIds: z.array(z.string().min(1)),
	count: z.number().int().nonnegative(),
	updatedAt: z.string().min(1),
});

export const articleUpdatedEventSchema = z.object({
	type: z.literal('article.updated'),
	eventId: z.string().min(1),
	articleId: z.string().min(1),
	feedId: z.string().min(1),
	contentStatus: z.enum(['feed_ready', 'enrichment_pending', 'full_ready', 'failed']),
	contentVersion: z.number().int().positive(),
	updatedAt: z.string().min(1),
});

const feedSyncScopeSchema = z.object({
	categoryId: z.string().min(1).optional(),
	feedId: z.string().min(1).optional(),
});

export const feedSyncProgressEventSchema = z.object({
	type: z.literal('feed.sync.progress'),
	eventId: z.string().min(1),
	jobId: z.string().min(1),
	phase: z.enum(['queued', 'running', 'completed', 'failed']),
	scope: feedSyncScopeSchema,
	totalFeeds: z.number().int().nonnegative(),
	completedFeeds: z.number().int().nonnegative(),
	syncedFeeds: z.number().int().nonnegative(),
	failedFeeds: z.number().int().nonnegative(),
	skippedFeeds: z.number().int().nonnegative(),
	newArticles: z.number().int().nonnegative(),
	queuedAt: z.string().min(1).nullable(),
	startedAt: z.string().min(1).nullable(),
	error: z.string().min(1).nullable(),
	updatedAt: z.string().min(1),
});

export const feedHealthUpdatedEventSchema = z.object({
	type: z.literal('feed.health.updated'),
	eventId: z.string().min(1),
	feedId: z.string().min(1),
	severity: z.enum(['healthy', 'warning', 'error']),
	syncStatus: z.enum(['idle', 'syncing', 'error']),
	lastSyncedAt: z.string().min(1).nullable(),
	lastSyncError: z.string().min(1).nullable(),
	lastSyncErrorAt: z.string().min(1).nullable(),
	updatedAt: z.string().min(1),
});

export const realtimeEventSchema = z.discriminatedUnion('type', [
	readStateEventMetadataSchema.extend({ type: z.literal('articles.read_changed') }),
	articleReadStateChangedEventSchema,
	articleSavedStateChangedEventSchema,
	articlesMarkedReadEventSchema,
	articlesNewEventSchema,
	articleUpdatedEventSchema,
	feedSyncProgressEventSchema,
	feedHealthUpdatedEventSchema,
]);

/** @deprecated Use realtimeEventSchema. Kept for existing clients. */
export const readStateSyncEventSchema = realtimeEventSchema;

export type MarkReadInput = z.infer<typeof markReadSchema>;
export type SaveArticleInput = z.infer<typeof saveArticleSchema>;
export type MarkAllReadInput = z.infer<typeof markAllReadSchema>;
export type ArticleQueryInput = z.infer<typeof articleQuerySchema>;
export type ArticleDetailQueryInput = z.infer<typeof articleDetailQuerySchema>;
export type RealtimeEventInput = z.infer<typeof realtimeEventSchema>;
export type ReadStateSyncEventInput = RealtimeEventInput;
