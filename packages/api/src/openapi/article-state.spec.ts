import {
	ARTICLE_DETAIL_BATCH_LIMIT,
	ARTICLE_MUTATION_BATCH_LIMIT,
	ARTICLE_STATE_LOOKUP_LIMIT,
} from '@self-feed/shared';
import { apiDataArrayRef, apiDataRef, bearerSecurity, json } from './helpers';

export const articleStateSchemas = {
	ReadingHistoryEntry: {
		type: 'object',
		required: ['id', 'title', 'feedTitle', 'position', 'openedAt'],
		properties: {
			id: { type: 'string', format: 'uuid' },
			title: { type: 'string' },
			feedTitle: { type: 'string' },
			author: { type: ['string', 'null'] },
			excerpt: { type: ['string', 'null'] },
			openedAt: { type: 'integer', format: 'int64' },
			position: { oneOf: [{ $ref: '#/components/schemas/ReadingPosition' }, { type: 'null' }] },
		},
	},
	UndoReadResult: {
		type: 'object',
		required: ['count', 'feedIds'],
		properties: {
			count: { type: 'integer' },
			feedIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
		},
	},
	ReadingPosition: {
		type: 'object',
		required: ['fraction', 'device'],
		properties: {
			fraction: { type: 'number', minimum: 0, maximum: 1 },
			recordedAt: {
				type: 'integer',
				description:
					'Time of the scroll in Unix milliseconds. Older deliveries cannot rewind a newer position.',
			},
			paragraph: { type: 'integer', minimum: 0, maximum: 100000 },
			device: { type: 'string', enum: ['web', 'android'] },
		},
	},
	ReadingPositionResult: {
		type: 'object',
		required: ['position'],
		properties: {
			position: { oneOf: [{ $ref: '#/components/schemas/ReadingPosition' }, { type: 'null' }] },
		},
	},
	OlderReadResult: {
		type: 'object',
		required: ['count', 'before', 'reviewId'],
		properties: {
			count: { type: 'integer' },
			before: { type: 'integer' },
			reviewId: { type: 'string' },
			undoId: { type: 'string', format: 'uuid' },
		},
	},
	ArticlesReadChangedEvent: {
		type: 'object',
		required: ['type', 'eventId', 'updatedAt', 'clientId'],
		properties: {
			type: { type: 'string', const: 'articles.read_changed' },
			eventId: { type: 'string' },
			updatedAt: { type: 'string', format: 'date-time' },
			clientId: { type: ['string', 'null'] },
		},
	},
	ArticleMutationAck: {
		type: 'object',
		required: ['mutationId', 'result'],
		properties: {
			mutationId: { type: 'string', format: 'uuid' },
			result: {
				description: 'Null if missing or unowned.',
				oneOf: [{ $ref: '#/components/schemas/ArticleStateMutation' }, { type: 'null' }],
			},
		},
	},
	ArticleStateSnapshot: {
		type: 'object',
		required: ['id', 'isRead', 'isSaved', 'readRevision', 'savedRevision'],
		properties: {
			id: { type: 'string', format: 'uuid' },
			isRead: { type: 'boolean' },
			isSaved: { type: 'boolean' },
			readRevision: { type: 'integer', minimum: 0 },
			savedRevision: { type: 'integer', minimum: 0 },
		},
	},
	ArticleStateLookupResponse: {
		type: 'object',
		required: ['states', 'missingIds'],
		properties: {
			states: { type: 'array', items: { $ref: '#/components/schemas/ArticleStateSnapshot' } },
			missingIds: {
				type: 'array',
				items: { type: 'string', format: 'uuid' },
				description:
					'Missing and unowned IDs are indistinguishable. Absence does not imply a false state.',
			},
		},
	},
	ArticleDetailBatchResponse: {
		type: 'object',
		required: ['articles', 'missingIds'],
		properties: {
			articles: { type: 'array', items: { $ref: '#/components/schemas/ArticleDetail' } },
			missingIds: {
				type: 'array',
				items: { type: 'string', format: 'uuid' },
				description: 'Missing and unowned IDs are indistinguishable.',
			},
		},
	},
	ArticleStateMutation: {
		type: 'object',
		required: ['success', 'applied', 'conflict', 'duplicate', 'revision'],
		properties: {
			success: { type: 'boolean', const: true },
			applied: { type: 'boolean' },
			conflict: { type: 'boolean' },
			duplicate: { type: 'boolean' },
			read: { type: 'boolean' },
			saved: { type: 'boolean' },
			revision: { type: 'integer', minimum: 0 },
		},
	},
	ArticleReadStateChangedEvent: {
		type: 'object',
		required: [
			'type',
			'eventId',
			'articleId',
			'feedId',
			'isRead',
			'source',
			'clientId',
			'updatedAt',
		],
		properties: {
			type: { type: 'string', const: 'article.read_state_changed' },
			eventId: { type: 'string' },
			articleId: { type: 'string', format: 'uuid' },
			feedId: { type: 'string', format: 'uuid' },
			isRead: { type: 'boolean' },
			revision: { type: 'integer', minimum: 0 },
			source: { type: 'string' },
			clientId: { type: ['string', 'null'] },
			updatedAt: { type: 'string', format: 'date-time' },
		},
	},
	ArticleSavedStateChangedEvent: {
		type: 'object',
		required: ['type', 'eventId', 'articleId', 'feedId', 'isSaved', 'clientId', 'updatedAt'],
		properties: {
			type: { type: 'string', const: 'article.saved_state_changed' },
			eventId: { type: 'string' },
			articleId: { type: 'string', format: 'uuid' },
			feedId: { type: 'string', format: 'uuid' },
			isSaved: { type: 'boolean' },
			revision: { type: 'integer', minimum: 0 },
			clientId: { type: ['string', 'null'] },
			updatedAt: { type: 'string', format: 'date-time' },
		},
	},
} as const;

const clientTime = {
	in: 'header',
	name: 'X-Self-Feed-Client-Time',
	required: false,
	description: 'Device time at dispatch in Unix milliseconds for correcting clock skew.',
	schema: { type: 'integer', format: 'int64' },
};
const positionOperation = {
	tags: ['Articles'],
	security: bearerSecurity,
	parameters: [
		{ in: 'path', name: 'articleId', required: true, schema: { type: 'string', format: 'uuid' } },
	],
	responses: { '200': json(apiDataRef('#/components/schemas/ReadingPositionResult')) },
};
export const articleStatePaths = {
	'/articles/history': {
		get: {
			tags: ['Articles'],
			security: bearerSecurity,
			summary: 'Last 50 articles opened by this account',
			responses: { '200': json(apiDataArrayRef('#/components/schemas/ReadingHistoryEntry')) },
		},
	},
	'/articles/open': {
		post: {
			...positionOperation,
			parameters: [clientTime],
			summary: 'Record an explicit open and return the reading position',
			requestBody: {
				required: true,
				...json({
					type: 'object',
					required: ['articleId', 'openedAt'],
					properties: {
						articleId: { type: 'string', format: 'uuid' },
						openedAt: { type: 'integer', format: 'int64' },
					},
				}),
			},
		},
	},
	'/articles/undo-read': {
		patch: {
			tags: ['Articles'],
			security: bearerSecurity,
			summary: 'Undo remaining reads from one bulk action within five minutes',
			requestBody: {
				required: true,
				...json({
					type: 'object',
					required: ['undoId'],
					properties: { undoId: { type: 'string', format: 'uuid' } },
				}),
			},
			responses: { '200': json(apiDataRef('#/components/schemas/UndoReadResult')) },
		},
	},
	'/articles/{articleId}/position': {
		get: { ...positionOperation, summary: 'Get the reader position for this account' },
		patch: {
			...positionOperation,
			parameters: [...positionOperation.parameters, clientTime],
			summary: 'Save the reader position',
			requestBody: { required: true, ...json({ $ref: '#/components/schemas/ReadingPosition' }) },
		},
	},
	'/articles/read-older': {
		patch: {
			tags: ['Articles'],
			security: bearerSecurity,
			summary: 'Preview or confirm an enabled age cutoff in one scope',
			requestBody: {
				required: true,
				...json({
					type: 'object',
					required: ['preview', 'days'],
					properties: {
						preview: { type: 'boolean' },
						reviewId: {
							type: 'string',
							description: 'Required on confirmation. A changed selection returns 409.',
						},
						days: { type: 'integer', minimum: 1, maximum: 3650 },
						before: {
							type: 'integer',
							description: 'Use the Unix timestamp returned by preview to confirm.',
						},
						feedId: { type: 'string', format: 'uuid' },
						categoryId: { type: 'string', format: 'uuid' },
					},
				}),
			},
			responses: { '200': json(apiDataRef('#/components/schemas/OlderReadResult')) },
		},
	},
	'/articles/states': {
		patch: {
			tags: ['Articles'],
			security: bearerSecurity,
			summary: 'Apply queued changes in order and acknowledge each unique mutation ID',
			requestBody: {
				required: true,
				...json({
					type: 'object',
					required: ['mutations'],
					properties: {
						mutations: {
							type: 'array',
							minItems: 1,
							maxItems: ARTICLE_MUTATION_BATCH_LIMIT,
							items: {
								type: 'object',
								required: ['mutationId', 'articleId', 'kind', 'desiredState'],
								properties: {
									mutationId: { type: 'string', format: 'uuid' },
									articleId: { type: 'string', format: 'uuid' },
									kind: { type: 'string', enum: ['read', 'saved'] },
									desiredState: { type: 'boolean' },
									source: {
										type: 'string',
										enum: ['manual', 'auto_navigate', 'auto_open'],
										default: 'manual',
									},
									baseRevision: { type: 'integer', minimum: 0 },
								},
							},
						},
					},
				}),
			},
			responses: {
				'200': json(apiDataArrayRef('#/components/schemas/ArticleMutationAck')),
				'400': json({ $ref: '#/components/schemas/ApiError' }),
				'401': json({ $ref: '#/components/schemas/ApiError' }),
				'429': json({ $ref: '#/components/schemas/ApiError' }),
			},
		},
		post: {
			tags: ['Articles'],
			security: bearerSecurity,
			summary: 'Read current flags and revisions for a bounded set of owned articles',
			requestBody: {
				required: true,
				...json({
					type: 'object',
					required: ['articleIds'],
					properties: {
						articleIds: {
							type: 'array',
							minItems: 1,
							maxItems: ARTICLE_STATE_LOOKUP_LIMIT,
							items: { type: 'string', format: 'uuid' },
						},
					},
				}),
			},
			responses: {
				'200': {
					...json(apiDataRef('#/components/schemas/ArticleStateLookupResponse')),
					headers: { 'Cache-Control': { schema: { type: 'string', const: 'no-store' } } },
				},
				'400': json({ $ref: '#/components/schemas/ApiError' }),
				'401': json({ $ref: '#/components/schemas/ApiError' }),
				'429': json({ $ref: '#/components/schemas/ApiError' }),
			},
		},
	},
	'/articles/details': {
		post: {
			tags: ['Articles'],
			security: bearerSecurity,
			summary: 'Read a bounded batch of full article details for owned articles',
			requestBody: {
				required: true,
				...json({
					type: 'object',
					required: ['articleIds'],
					properties: {
						articleIds: {
							type: 'array',
							minItems: 1,
							maxItems: ARTICLE_DETAIL_BATCH_LIMIT,
							items: { type: 'string', format: 'uuid' },
						},
					},
				}),
			},
			responses: {
				'200': {
					...json(apiDataRef('#/components/schemas/ArticleDetailBatchResponse')),
					headers: { 'Cache-Control': { schema: { type: 'string', const: 'no-store' } } },
				},
				'400': json({ $ref: '#/components/schemas/ApiError' }),
				'401': json({ $ref: '#/components/schemas/ApiError' }),
				'429': json({ $ref: '#/components/schemas/ApiError' }),
			},
		},
	},
} as const;
