import type { OpmlImportSummary } from '@self-feed/shared';
import { AppError } from '../middleware/errors.js';
import type { CategoryRepository } from '../repositories/category.repository.js';
import type { FeedRepository } from '../repositories/feed.repository.js';
import { uniqueCategorySlug } from '../utils/category-slug.js';
import { normalizeFeedSourceUrl } from '../utils/feed-source-url.js';
import { assertSafeRemoteUrl } from '../utils/safe-fetch.js';
import type { DurableFeedFacadeService } from './durable-feed-facade.service.js';
import { type ParsedOpmlFeed, parseOpmlXml } from './opml-xml-parser.js';

function titleFromUrl(feedUrl: string): string {
	try {
		const url = new URL(feedUrl);
		return url.hostname.replace(/^www\./, '') || feedUrl;
	} catch {
		return feedUrl;
	}
}

interface OpmlImportConfig {
	registerSource?: DurableFeedFacadeService['ensureSource'];
	registerSourcesBatch?: DurableFeedFacadeService['ensureSourcesBatch'];
	allowPrivateHosts: boolean;
}

export class OpmlImportService {
	constructor(
		private categoryRepo: CategoryRepository,
		private feedRepo: FeedRepository,
		private config: OpmlImportConfig = { allowPrivateHosts: false },
	) {}

	async import(userId: string, filename: string, content: string): Promise<OpmlImportSummary> {
		if (!filename.toLowerCase().endsWith('.opml') && !filename.toLowerCase().endsWith('.xml')) {
			throw AppError.badRequest('Invalid OPML file name');
		}

		const feeds = this.parse(content);
		const summary: OpmlImportSummary = {
			createdCategories: 0,
			createdFeeds: 0,
			skippedDuplicates: 0,
			invalidEntries: 0,
			warnings: [],
		};

		const normalizedEntries: ParsedOpmlFeed[] = [];
		const normalizedUrlCache = new Map<string, string>();
		const safeHostCache = new Map<string, Promise<{ ok: true } | { ok: false; error: unknown }>>();
		const validationConcurrency = 12;
		const validResults: Array<
			| { ok: true; entry: ParsedOpmlFeed }
			| { ok: false; warning: OpmlImportSummary['warnings'][number] }
		> = new Array(feeds.length);

		let cursor = 0;
		const workers = Array.from(
			{ length: Math.min(validationConcurrency, feeds.length) },
			async () => {
				while (true) {
					const idx = cursor;
					cursor += 1;
					if (idx >= feeds.length) break;
					const entry = feeds[idx]!;
					if (!entry.feedUrl) {
						validResults[idx] = {
							ok: false,
							warning: {
								code: 'INVALID_ENTRY',
								message: 'Feed outline is missing xmlUrl',
								categoryPath: entry.categoryPath,
							},
						};
						continue;
					}
					let normalizedFeedUrl = normalizedUrlCache.get(entry.feedUrl);
					try {
						if (!normalizedFeedUrl) {
							const trimmed = entry.feedUrl.trim();
							let parsedUrl: URL | null = null;
							try {
								parsedUrl = new URL(trimmed);
							} catch {
								parsedUrl = null;
							}
							const hostKey =
								parsedUrl && (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:')
									? `${parsedUrl.protocol}//${parsedUrl.host}`
									: null;
							if (hostKey && safeHostCache.has(hostKey)) {
								const cachedHost = await safeHostCache.get(hostKey)!;
								if (!cachedHost.ok) throw cachedHost.error;
								normalizedFeedUrl = parsedUrl!.toString();
							} else {
								const checkPromise = assertSafeRemoteUrl(trimmed, {
									allowPrivateHosts: this.config.allowPrivateHosts,
								});
								if (hostKey) {
									safeHostCache.set(
										hostKey,
										checkPromise.then(
											() => ({ ok: true as const }),
											(error: unknown) => ({ ok: false as const, error }),
										),
									);
								}
								normalizedFeedUrl = await checkPromise;
							}
							if (this.config.registerSource || this.config.registerSourcesBatch) {
								normalizedFeedUrl = normalizeFeedSourceUrl(normalizedFeedUrl).normalizedUrl;
							}
							normalizedUrlCache.set(entry.feedUrl, normalizedFeedUrl);
						}
						validResults[idx] = { ok: true, entry: { ...entry, feedUrl: normalizedFeedUrl } };
					} catch (error) {
						validResults[idx] = {
							ok: false,
							warning: {
								code: 'INVALID_FEED_URL',
								message: error instanceof Error ? error.message : 'Invalid feed URL',
								feedUrl: entry.feedUrl,
								categoryPath: entry.categoryPath,
							},
						};
					}
				}
			},
		);
		await Promise.all(workers);

		for (const item of validResults) {
			if (!item) continue;
			if (item.ok) {
				normalizedEntries.push(item.entry);
			} else {
				summary.invalidEntries += 1;
				summary.warnings.push(item.warning);
			}
		}

		// Pre-fetch the user's existing feed URLs and category tree in one
		// round-trip each. Without this, a 500-entry OPML would issue 1500+
		// individual `findByUrl` / `findByName` calls (1 per category, 1 per
		// feed, plus 1 per feed for the dup check) and run an insert per
		// category and per feed. We build the inserts in memory and let the
		// repository batch them in a single transaction.
		const existingFeedUrls = new Set(
			(
				await this.feedRepo.findByUrls(
					userId,
					normalizedEntries.map((entry) => entry.feedUrl),
				)
			).map((feed) => feed.feedUrl),
		);
		const existingCategories = await this.categoryRepo.findAllByUser(userId);
		const categoryByPath = new Map<string, string>();
		const usedSlugsByParent = new Map<string, Set<string>>();
		for (const cat of existingCategories) {
			categoryByPath.set(this.categoryPathKey(cat.parentCategoryId, cat.name), cat.id);
			this.usedSlugsForParent(usedSlugsByParent, cat.parentCategoryId).add(cat.slug);
		}

		const categoriesToCreate: {
			row: typeof import('../db/schema.js').categories.$inferInsert;
			key: string;
		}[] = [];
		const queuedCategoryIndexByKey = new Map<string, number>();
		const pendingFeedSpecs: Array<{ entry: ParsedOpmlFeed; categoryId: string }> = [];
		const feedsToCreate: typeof import('../db/schema.js').feeds.$inferInsert[] = [];

		for (const entry of normalizedEntries) {
			if (existingFeedUrls.has(entry.feedUrl)) {
				summary.skippedDuplicates += 1;
				summary.warnings.push({
					code: 'DUPLICATE_FEED',
					message: 'Feed already subscribed and was skipped',
					feedUrl: entry.feedUrl,
					categoryPath: entry.categoryPath,
				});
				continue;
			}
			existingFeedUrls.add(entry.feedUrl);

			let parentCategoryId: string | null = null;
			const categoryPath = entry.categoryPath.length > 0 ? entry.categoryPath : ['Uncategorized'];
			for (const rawName of categoryPath) {
				const name = rawName.trim();
				if (!name) {
					continue;
				}
				const key = this.categoryPathKey(parentCategoryId, name);
				let resolvedId = categoryByPath.get(key);
				if (!resolvedId) {
					const queuedIdx = queuedCategoryIndexByKey.get(key);
					if (queuedIdx !== undefined) {
						resolvedId = `__pending__:${queuedIdx}`;
					}
				}
				if (resolvedId) {
					parentCategoryId = resolvedId;
					continue;
				}
				const usedSlugs = this.usedSlugsForParent(usedSlugsByParent, parentCategoryId);
				const slug = uniqueCategorySlug(name, usedSlugs);
				usedSlugs.add(slug);

				const nextIndex = categoriesToCreate.length;
				categoriesToCreate.push({
					key,
					row: {
						userId,
						name,
						slug,
						parentCategoryId,
						sortOrder: 0,
					},
				});
				queuedCategoryIndexByKey.set(key, nextIndex);
				parentCategoryId = `__pending__:${nextIndex}`;
			}

			pendingFeedSpecs.push({ entry, categoryId: parentCategoryId as string });
		}

		const registrations = this.config.registerSourcesBatch
			? await this.config.registerSourcesBatch(pendingFeedSpecs.map(({ entry }) => entry.feedUrl))
			: this.config.registerSource
				? await Promise.all(
						pendingFeedSpecs.map(({ entry }) => this.config.registerSource!(entry.feedUrl)),
					)
				: null;

		for (let i = 0; i < pendingFeedSpecs.length; i += 1) {
			const { entry, categoryId } = pendingFeedSpecs[i]!;
			const registration = registrations?.[i];
			feedsToCreate.push({
				...(registration && {
					pendingSourceId: registration.source.id,
					customTitle: entry.title?.trim() || null,
					syncStatus: 'pending',
				}),
				userId,
				categoryId,
				feedUrl: entry.feedUrl,
				title: entry.title?.trim() || titleFromUrl(entry.feedUrl),
				siteUrl: null,
				faviconUrl: null,
				description: null,
			});
		}

		// Insert the categories in one transaction. Newly created categories
		// may be parents of other categories in the same batch, so we use a
		// sequential insert helper that returns the new id for each row in
		// order. The caller passes the parent id it has for each row
		// (either a pre-existing id from `categoryByPath` or a placeholder
		// pointing to the queue index of the yet-to-be-inserted parent);
		// the helper rewrites the placeholder to the real id as the batch
		// progresses. If anything fails, the whole transaction rolls back
		// and the partial state is never visible.
		const createdCategoryIdsByQueueIdx: string[] = [];
		if (categoriesToCreate.length > 0) {
			const rowsToInsert = categoriesToCreate.map(({ row }) => row);

			try {
				const insertedRows = await this.categoryRepo.createManyInTransaction(rowsToInsert);
				summary.createdCategories = insertedRows.length;
				for (let i = 0; i < insertedRows.length; i++) {
					const row = insertedRows[i];
					const queued = categoriesToCreate[i];
					if (row && queued) {
						categoryByPath.set(queued.key, row.id);
						createdCategoryIdsByQueueIdx[i] = row.id;
					}
				}
			} catch (error) {
				summary.warnings.push({
					code: 'IMPORT_FAILED',
					message: error instanceof Error ? error.message : 'Failed to import categories',
				});
				return summary;
			}
		}

		// Resolve pending category placeholders to real ids and insert the feeds in one transaction.
		if (feedsToCreate.length > 0) {
			const rows = feedsToCreate.map((row) => {
				const categoryId = row.categoryId;
				if (typeof categoryId === 'string' && categoryId.startsWith('__pending__:')) {
					const idx = Number.parseInt(categoryId.slice('__pending__:'.length), 10);
					return { ...row, categoryId: createdCategoryIdsByQueueIdx[idx] ?? '' };
				}
				return row;
			});
			const insertable = rows.filter((row) => row.categoryId);
			if (insertable.length > 0) {
				try {
					const inserted = await this.feedRepo.createMany(insertable);
					summary.createdFeeds = inserted.length;
				} catch (error) {
					const rollback = await this.rollbackCreatedCategories(
						userId,
						createdCategoryIdsByQueueIdx,
					);
					if (rollback.failed.length === 0) {
						summary.createdCategories = 0;
					} else {
						summary.warnings.push({
							code: 'IMPORT_ROLLBACK_FAILED',
							message: `Failed to roll back ${rollback.failed.length} created categories after feed import failure`,
						});
					}
					summary.warnings.push({
						code: 'IMPORT_FAILED',
						message: error instanceof Error ? error.message : 'Failed to import feeds',
					});
				}
			}
		}

		return summary;
	}

	private async rollbackCreatedCategories(userId: string, categoryIds: string[]) {
		const uniqueCategoryIds = Array.from(new Set(categoryIds.filter(Boolean))).reverse();
		const failed: string[] = [];

		for (const categoryId of uniqueCategoryIds) {
			try {
				await this.categoryRepo.delete(categoryId, userId);
			} catch {
				failed.push(categoryId);
			}
		}

		return { attempted: uniqueCategoryIds.length, failed };
	}

	private categoryPathKey(parentCategoryId: string | null, name: string): string {
		return `${parentCategoryId ?? '__root__'}::${name.trim().toLocaleLowerCase()}`;
	}

	private usedSlugsForParent(
		usedSlugsByParent: Map<string, Set<string>>,
		parentCategoryId: string | null,
	) {
		const key = parentCategoryId ?? '__root__';
		const usedSlugs = usedSlugsByParent.get(key) ?? new Set<string>();
		usedSlugsByParent.set(key, usedSlugs);
		return usedSlugs;
	}

	parse(content: string): ParsedOpmlFeed[] {
		return parseOpmlXml(content);
	}
}
