import { apiDataRef, bearerSecurity, json } from './helpers';

export const preferencesAndStatsSchemas = {
	Preferences: {
		type: 'object',
		required: [
			'userId',
			'theme',
			'fontFamily',
			'textSize',
			'density',
			'defaultSort',
			'hideRead',
			'keyboardShortcutsEnabled',
			'autoMarkReadMode',
			'accentColor',
			'createdAt',
			'updatedAt',
		],
		properties: {
			userId: { type: 'string', format: 'uuid' },
			reading: {
				type: 'object',
				properties: {
					olderDays: {
						type: 'integer',
						minimum: 0,
						maximum: 3650,
						default: 0,
						description: 'Zero disables the manual age cutoff.',
					},
					cacheLimitMb: { type: 'integer', minimum: 1, maximum: 2000, default: 500 },
					downloadPolicy: { type: 'string', enum: ['any', 'wifi', 'manual'], default: 'any' },
					muteUntil: {
						type: 'object',
						additionalProperties: { type: 'integer', format: 'int64' },
						description:
							'Unix milliseconds keyed by author:term or keyword:term. Missing keys are permanent.',
					},
					groupDuplicates: { type: 'boolean', default: true },
					readGroupedCopies: { type: 'boolean', default: false },
					mutedKeywords: { type: 'array', items: { type: 'string' } },
					mutedAuthors: { type: 'array', items: { type: 'string' } },
					savedSearches: { type: 'array', items: { type: 'string' } },
					feedModes: {
						type: 'object',
						additionalProperties: { type: 'string', enum: ['full', 'excerpt', 'original'] },
					},
				},
			},
			theme: { type: 'string' },
			fontFamily: { type: 'string' },
			textSize: { type: 'integer' },
			density: { type: 'string' },
			defaultSort: { type: 'string' },
			hideRead: { type: 'boolean' },
			keyboardShortcutsEnabled: { type: 'boolean' },
			autoMarkReadMode: { type: 'string' },
			accentColor: { type: ['string', 'null'] },
			createdAt: { type: 'string', format: 'date-time' },
			updatedAt: { type: 'string', format: 'date-time' },
		},
	},
	Stats: {
		type: 'object',
		required: [
			'totalUnread',
			'totalRead',
			'totalFeeds',
			'totalCategories',
			'recentSyncRuns',
			'dailyMetrics',
		],
		properties: {
			totalUnread: { type: 'integer' },
			totalRead: { type: 'integer' },
			totalFeeds: { type: 'integer' },
			totalCategories: { type: 'integer' },
			recentSyncRuns: { type: 'array', items: { $ref: '#/components/schemas/SyncRun' } },
			dailyMetrics: { type: 'array', items: { type: 'object' } },
		},
	},
	SyncRun: {
		type: 'object',
		required: [
			'id',
			'feedId',
			'feedTitle',
			'startedAt',
			'finishedAt',
			'status',
			'httpStatus',
			'itemCount',
			'errorMessage',
		],
		properties: {
			id: { type: 'string', format: 'uuid' },
			feedId: { type: 'string', format: 'uuid' },
			feedTitle: { type: ['string', 'null'] },
			startedAt: { type: 'string', format: 'date-time' },
			finishedAt: { type: ['string', 'null'], format: 'date-time' },
			status: { type: 'string', enum: ['running', 'success', 'failed'] },
			httpStatus: { type: ['integer', 'null'] },
			itemCount: { type: 'integer' },
			errorMessage: { type: ['string', 'null'], maxLength: 500 },
		},
	},
} as const;

export const preferencesAndStatsPaths = {
	'/preferences': {
		get: {
			tags: ['Preferences'],
			security: bearerSecurity,
			responses: { '200': json(apiDataRef('#/components/schemas/Preferences')) },
		},
		patch: {
			tags: ['Preferences'],
			security: bearerSecurity,
			requestBody: json({
				type: 'object',
				properties: {
					...preferencesAndStatsSchemas.Preferences.properties,
					readingBase: {
						...preferencesAndStatsSchemas.Preferences.properties.reading,
						description: 'The reading settings before the edit, used to merge concurrent changes.',
					},
				},
			}),
			responses: { '200': json(apiDataRef('#/components/schemas/Preferences')) },
		},
	},
	'/stats': {
		get: {
			tags: ['Stats'],
			security: bearerSecurity,
			responses: { '200': json(apiDataRef('#/components/schemas/Stats')) },
		},
	},
} as const;
