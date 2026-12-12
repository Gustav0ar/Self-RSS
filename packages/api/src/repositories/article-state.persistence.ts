import type { Database as BunDatabase } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import type { OlderReadInput, ReadingPosition } from '@self-feed/shared';
import { and, eq, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
	articleReads,
	articleSaves,
	articleStateMutations,
	articleUserStates,
	userPreferences,
} from '../db/schema.js';
import { getFastSqliteClient } from '../db/sqlite-fast.js';
import { AppError } from '../middleware/errors.js';

export interface ArticleStateMutationResult {
	state: boolean;
	revision: number;
	applied: boolean;
	changed: boolean;
	conflict: boolean;
	duplicate: boolean;
}

interface MutationOptions {
	mutationId?: string;
	baseRevision?: number;
}

const READ_STATE_AND_REV_SQL = `
	SELECT
		EXISTS(SELECT 1 FROM article_reads WHERE user_id = ?1 AND article_id = ?2) AS hasState,
		coalesce((SELECT read_revision FROM article_user_states WHERE user_id = ?1 AND article_id = ?2), 0) AS revision
`;
const SAVED_STATE_AND_REV_SQL = `
	SELECT
		EXISTS(SELECT 1 FROM article_saves WHERE user_id = ?1 AND article_id = ?2) AS hasState,
		coalesce((SELECT saved_revision FROM article_user_states WHERE user_id = ?1 AND article_id = ?2), 0) AS revision
`;
const FIND_DUPLICATE_MUTATION_SQL = `
	SELECT
		article_id AS articleId,
		kind AS kind,
		desired_state AS desiredState,
		base_revision AS baseRevision,
		resulting_state AS resultingState,
		resulting_revision AS resultingRevision,
		applied AS applied
	FROM article_state_mutations
	WHERE user_id = ? AND mutation_id = ?
	LIMIT 1
`;
const UPSERT_READ_SQL = `
	INSERT INTO article_reads (user_id, article_id, source, read_at)
	VALUES (?, ?, ?, unixepoch())
	ON CONFLICT(user_id, article_id) DO UPDATE SET source = excluded.source, read_at = excluded.read_at, bulk_id = NULL
`;
const DELETE_READ_SQL = 'DELETE FROM article_reads WHERE user_id = ? AND article_id = ?';
const UPSERT_READ_REV_SQL = `
	INSERT INTO article_user_states (user_id, article_id, read_revision, updated_at)
	VALUES (?, ?, ?, unixepoch())
	ON CONFLICT(user_id, article_id) DO UPDATE SET read_revision = excluded.read_revision, updated_at = excluded.updated_at
`;
const INSERT_SAVE_SQL =
	'INSERT OR IGNORE INTO article_saves (user_id, article_id, saved_at) VALUES (?, ?, unixepoch())';
const DELETE_SAVE_SQL = 'DELETE FROM article_saves WHERE user_id = ? AND article_id = ?';
const UPSERT_SAVED_REV_SQL = `
	INSERT INTO article_user_states (user_id, article_id, saved_revision, updated_at)
	VALUES (?, ?, ?, unixepoch())
	ON CONFLICT(user_id, article_id) DO UPDATE SET saved_revision = excluded.saved_revision, updated_at = excluded.updated_at
`;
const INSERT_MUTATION_SQL = `
	INSERT INTO article_state_mutations (
		user_id, mutation_id, article_id, kind, desired_state,
		base_revision, resulting_state, resulting_revision, applied, created_at
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch())
`;
const UNREAD_BY_SINGLE_FEED_SQL = `
	SELECT a.id AS id FROM articles a
	WHERE a.feed_id = ?
	  AND NOT EXISTS (SELECT 1 FROM article_reads r WHERE r.user_id = ? AND r.article_id = a.id)
`;
const UNREAD_BY_MULTI_FEED_SQL = `
	SELECT a.id AS id FROM articles a
	WHERE a.feed_id IN (SELECT value FROM json_each(?))
	  AND NOT EXISTS (SELECT 1 FROM article_reads r WHERE r.user_id = ? AND r.article_id = a.id)
`;
const BULK_UPSERT_READ_REV_SQL = `
	INSERT INTO article_user_states (user_id, article_id, read_revision, updated_at)
	SELECT ?, value, 1, unixepoch() FROM json_each(?) WHERE true
	ON CONFLICT(user_id, article_id) DO UPDATE SET
		read_revision = read_revision + 1, updated_at = excluded.updated_at
`;
const BULK_INSERT_READS_SQL = `
	INSERT INTO article_reads (user_id, article_id, source, read_at,bulk_id)
	SELECT ?, value, 'mark_all', unixepoch(), ? FROM json_each(?)
`;

interface RawDuplicateRow {
	articleId: string;
	kind: string;
	desiredState: number;
	baseRevision: number | null;
	resultingState: number;
	resultingRevision: number;
	applied: number;
}

function runImmediateTx<T>(sqlite: BunDatabase, fn: () => T): T {
	return sqlite.transaction(fn).immediate();
}

function setArticleStateFast(
	sqlite: BunDatabase,
	userId: string,
	articleId: string,
	kind: 'read' | 'saved',
	desired: boolean,
	source: string,
	options: MutationOptions,
): ArticleStateMutationResult {
	return runImmediateTx(sqlite, () => {
		const row = sqlite
			.query(kind === 'read' ? READ_STATE_AND_REV_SQL : SAVED_STATE_AND_REV_SQL)
			.get(userId, articleId) as { hasState: number; revision: number } | null;
		const currentState = Boolean(row?.hasState);
		const currentRevision = row?.revision ?? 0;

		if (options.mutationId) {
			const dup = sqlite
				.query(FIND_DUPLICATE_MUTATION_SQL)
				.get(userId, options.mutationId) as RawDuplicateRow | null;
			if (dup) {
				return duplicateResult(
					currentState,
					currentRevision,
					{
						articleId: dup.articleId,
						kind: dup.kind,
						desiredState: Boolean(dup.desiredState),
						baseRevision: dup.baseRevision,
						resultingState: Boolean(dup.resultingState),
						resultingRevision: dup.resultingRevision,
						applied: Boolean(dup.applied),
					},
					articleId,
					kind,
					desired,
					options,
				);
			}
		}

		const conflict = options.baseRevision !== undefined && options.baseRevision !== currentRevision;
		// A later explicit read owns the flag even when the bulk operation already set it.
		if (!conflict && kind === 'read' && desired && currentState && source === 'manual') {
			sqlite
				.query(
					"UPDATE article_reads SET bulk_id=NULL,source='manual' WHERE user_id=? AND article_id=? AND bulk_id IS NOT NULL",
				)
				.run(userId, articleId);
		}
		const changed = !conflict && currentState !== desired;
		const revision = changed ? currentRevision + 1 : currentRevision;
		if (changed) {
			if (kind === 'read') {
				if (desired) {
					sqlite.query(UPSERT_READ_SQL).run(userId, articleId, source);
				} else {
					sqlite.query(DELETE_READ_SQL).run(userId, articleId);
				}
				sqlite.query(UPSERT_READ_REV_SQL).run(userId, articleId, revision);
			} else {
				if (desired) {
					sqlite.query(INSERT_SAVE_SQL).run(userId, articleId);
				} else {
					sqlite.query(DELETE_SAVE_SQL).run(userId, articleId);
				}
				sqlite.query(UPSERT_SAVED_REV_SQL).run(userId, articleId, revision);
			}
		}

		const resultingState = changed ? desired : currentState;
		if (options.mutationId) {
			sqlite
				.query(INSERT_MUTATION_SQL)
				.run(
					userId,
					options.mutationId,
					articleId,
					kind,
					desired ? 1 : 0,
					options.baseRevision ?? null,
					resultingState ? 1 : 0,
					revision,
					conflict ? 0 : 1,
				);
		}
		return mutationResult(resultingState, revision, changed, conflict);
	});
}

function commitArticleState(db: Database, mutate: (tx: Transaction) => ArticleStateMutationResult) {
	// Reserve the writer before reading the revision. A newer WAL snapshot
	// cannot be acquired by upgrading an existing read transaction.
	return db.transaction(mutate, { behavior: 'immediate' });
}

export function setArticleReadState(
	db: Database,
	userId: string,
	articleId: string,
	read: boolean,
	source: string,
	options: MutationOptions = {},
): ArticleStateMutationResult {
	const sqlite = getFastSqliteClient(db);
	if (sqlite) {
		return setArticleStateFast(sqlite, userId, articleId, 'read', read, source, options);
	}
	return commitArticleState(db, (tx) => {
		const currentState = Boolean(
			tx
				.select({ articleId: articleReads.articleId })
				.from(articleReads)
				.where(and(eq(articleReads.userId, userId), eq(articleReads.articleId, articleId)))
				.get(),
		);
		const stateRow = tx
			.select({ revision: articleUserStates.readRevision })
			.from(articleUserStates)
			.where(and(eq(articleUserStates.userId, userId), eq(articleUserStates.articleId, articleId)))
			.get();
		const currentRevision = stateRow?.revision ?? 0;
		const duplicate = findDuplicate(tx, userId, options.mutationId);
		if (duplicate) {
			return duplicateResult(
				currentState,
				currentRevision,
				duplicate,
				articleId,
				'read',
				read,
				options,
			);
		}

		const conflict = options.baseRevision !== undefined && options.baseRevision !== currentRevision;
		if (!conflict && currentState && read && source === 'manual') {
			tx.run(
				sql`UPDATE article_reads SET bulk_id=NULL,source='manual' WHERE user_id=${userId} AND article_id=${articleId} AND bulk_id IS NOT NULL`,
			);
		}
		const changed = !conflict && currentState !== read;
		const revision = changed ? currentRevision + 1 : currentRevision;
		if (changed) {
			if (read) {
				tx.insert(articleReads)
					.values({ userId, articleId, source })
					.onConflictDoUpdate({
						target: [articleReads.userId, articleReads.articleId],
						set: { source, readAt: new Date(), bulkId: null },
					})
					.run();
			} else {
				tx.delete(articleReads)
					.where(and(eq(articleReads.userId, userId), eq(articleReads.articleId, articleId)))
					.run();
			}
			tx.insert(articleUserStates)
				.values({ userId, articleId, readRevision: revision, updatedAt: new Date() })
				.onConflictDoUpdate({
					target: [articleUserStates.userId, articleUserStates.articleId],
					set: { readRevision: revision, updatedAt: new Date() },
				})
				.run();
		}
		const resultingState = changed ? read : currentState;
		recordMutation(
			tx,
			userId,
			articleId,
			'read',
			read,
			resultingState,
			revision,
			conflict,
			options,
		);
		return mutationResult(resultingState, revision, changed, conflict);
	});
}

export function setArticleSavedState(
	db: Database,
	userId: string,
	articleId: string,
	saved: boolean,
	options: MutationOptions = {},
): ArticleStateMutationResult {
	const sqlite = getFastSqliteClient(db);
	if (sqlite) {
		return setArticleStateFast(sqlite, userId, articleId, 'saved', saved, '', options);
	}
	return commitArticleState(db, (tx) => {
		const currentState = Boolean(
			tx
				.select({ articleId: articleSaves.articleId })
				.from(articleSaves)
				.where(and(eq(articleSaves.userId, userId), eq(articleSaves.articleId, articleId)))
				.get(),
		);
		const stateRow = tx
			.select({ revision: articleUserStates.savedRevision })
			.from(articleUserStates)
			.where(and(eq(articleUserStates.userId, userId), eq(articleUserStates.articleId, articleId)))
			.get();
		const currentRevision = stateRow?.revision ?? 0;
		const duplicate = findDuplicate(tx, userId, options.mutationId);
		if (duplicate) {
			return duplicateResult(
				currentState,
				currentRevision,
				duplicate,
				articleId,
				'saved',
				saved,
				options,
			);
		}

		const conflict = options.baseRevision !== undefined && options.baseRevision !== currentRevision;
		const changed = !conflict && currentState !== saved;
		const revision = changed ? currentRevision + 1 : currentRevision;
		if (changed) {
			if (saved) {
				tx.insert(articleSaves).values({ userId, articleId }).onConflictDoNothing().run();
			} else {
				tx.delete(articleSaves)
					.where(and(eq(articleSaves.userId, userId), eq(articleSaves.articleId, articleId)))
					.run();
			}
			tx.insert(articleUserStates)
				.values({ userId, articleId, savedRevision: revision, updatedAt: new Date() })
				.onConflictDoUpdate({
					target: [articleUserStates.userId, articleUserStates.articleId],
					set: { savedRevision: revision, updatedAt: new Date() },
				})
				.run();
		}
		const resultingState = changed ? saved : currentState;
		recordMutation(
			tx,
			userId,
			articleId,
			'saved',
			saved,
			resultingState,
			revision,
			conflict,
			options,
		);
		return mutationResult(resultingState, revision, changed, conflict);
	});
}

export function markArticlesRead(
	db: Database,
	userId: string,
	feedIds: string[],
	older?: OlderReadInput & { before: number },
	undoId?: string,
) {
	if (!older && feedIds.length === 0) return 0;
	const sqlite = older ? null : getFastSqliteClient(db);
	if (sqlite) {
		return sqlite
			.transaction(() => {
				const rows =
					feedIds.length === 1
						? (sqlite.query(UNREAD_BY_SINGLE_FEED_SQL).all(feedIds[0]!, userId) as { id: string }[])
						: (sqlite.query(UNREAD_BY_MULTI_FEED_SQL).all(JSON.stringify(feedIds), userId) as {
								id: string;
							}[]);
				if (rows.length === 0) return 0;

				const encodedIds = JSON.stringify(rows.map((r) => r.id));
				sqlite.query(BULK_UPSERT_READ_REV_SQL).run(userId, encodedIds);
				sqlite.query(BULK_INSERT_READS_SQL).run(userId, undoId ?? null, encodedIds);
				return rows.length;
			})
			.immediate();
	}
	const apply = (tx: Transaction) => {
		if (older) {
			const prefs = tx
				.select({ reading: userPreferences.reading })
				.from(userPreferences)
				.where(eq(userPreferences.userId, userId))
				.get();
			if (prefs?.reading?.olderDays !== older.days)
				throw AppError.conflict('Enable this cutoff in Preferences and review it again.');
		}
		const eligible = sql`
            FROM articles a
            WHERE a.feed_id IN (SELECT value FROM json_each(${JSON.stringify(feedIds)}))
              ${older ? sql`AND coalesce(a.published_at, a.fetched_at) < ${older.before}` : sql``}
              AND NOT EXISTS (SELECT 1 FROM article_reads r
                              WHERE r.user_id = ${userId} AND r.article_id = a.id)
        `;
		// Bind the review to membership and read revisions, not just its count.
		// The confirming transaction reserves the writer before repeating this check.
		const unreadIds = older
			? tx.all<{ id: string; revision: number }>(sql`
            SELECT a.id, coalesce((SELECT read_revision FROM article_user_states
                WHERE user_id = ${userId} AND article_id = a.id), 0) AS revision
            ${eligible} ORDER BY a.id
        `)
			: tx.all<{ id: string }>(sql`SELECT a.id ${eligible}`);
		if (older) {
			const reviewId = createHash('sha256')
				.update(
					JSON.stringify([
						userId,
						older.feedId,
						older.categoryId,
						older.days,
						older.before,
						unreadIds,
					]),
				)
				.digest('hex');
			if (older.preview) return { count: unreadIds.length, reviewId };
			if (older.reviewId !== reviewId)
				throw AppError.conflict('The unread articles changed. Review the selection again.');
		}
		if (!unreadIds.length) return 0;

		const encodedIds = JSON.stringify(unreadIds.map((row) => row.id));
		tx.run(sql`
			INSERT INTO article_user_states (user_id, article_id, read_revision, updated_at)
			SELECT ${userId}, value, 1, unixepoch() FROM json_each(${encodedIds}) WHERE true
			ON CONFLICT(user_id, article_id) DO UPDATE SET
				read_revision = read_revision + 1, updated_at = excluded.updated_at
		`);
		tx.run(sql`
			INSERT INTO article_reads (user_id, article_id, source, read_at,bulk_id)
			SELECT ${userId}, value, 'mark_all', unixepoch(), ${undoId ?? null} FROM json_each(${encodedIds})
		`);
		return unreadIds.length;
	};
	return db.transaction(apply, { behavior: older?.preview ? 'deferred' : 'immediate' });
}

export function cleanupArticleStateMutations(
	db: Database,
	cutoff: Date,
	batchSize: number,
): number {
	const limit = Math.max(1, Math.min(5_000, batchSize));
	const cutoffSeconds = Math.floor(cutoff.getTime() / 1_000);
	const deleted = db.all(sql`
		DELETE FROM article_state_mutations
		WHERE rowid IN (
			SELECT rowid
			FROM article_state_mutations
			WHERE created_at <= ${cutoffSeconds}
			ORDER BY created_at ASC
			LIMIT ${limit}
		)
		RETURNING rowid
	`) as Array<{ rowid: number }>;
	return deleted.length;
}

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
type DuplicateMutation = NonNullable<ReturnType<typeof findDuplicate>>;

function findDuplicate(tx: Transaction, userId: string, mutationId?: string) {
	if (!mutationId) return undefined;
	return tx
		.select({
			articleId: articleStateMutations.articleId,
			kind: articleStateMutations.kind,
			desiredState: articleStateMutations.desiredState,
			baseRevision: articleStateMutations.baseRevision,
			resultingState: articleStateMutations.resultingState,
			resultingRevision: articleStateMutations.resultingRevision,
			applied: articleStateMutations.applied,
		})
		.from(articleStateMutations)
		.where(
			and(
				eq(articleStateMutations.userId, userId),
				eq(articleStateMutations.mutationId, mutationId),
			),
		)
		.get();
}

function duplicateResult(
	state: boolean,
	revision: number,
	duplicate: DuplicateMutation,
	articleId: string,
	kind: 'read' | 'saved',
	desiredState: boolean,
	options: MutationOptions,
): ArticleStateMutationResult {
	const payloadMismatch =
		duplicate.articleId !== articleId ||
		duplicate.kind !== kind ||
		duplicate.desiredState !== desiredState ||
		duplicate.baseRevision !== (options.baseRevision ?? null);
	if (!payloadMismatch) {
		return {
			state: duplicate.resultingState,
			revision: duplicate.resultingRevision,
			applied: duplicate.applied,
			changed: false,
			conflict: !duplicate.applied,
			duplicate: true,
		};
	}
	return {
		state,
		revision,
		applied: false,
		changed: false,
		conflict: true,
		duplicate: true,
	};
}

function recordMutation(
	tx: Transaction,
	userId: string,
	articleId: string,
	kind: 'read' | 'saved',
	desiredState: boolean,
	resultingState: boolean,
	revision: number,
	conflict: boolean,
	options: MutationOptions,
) {
	if (!options.mutationId) return;
	tx.insert(articleStateMutations)
		.values({
			userId,
			mutationId: options.mutationId,
			articleId,
			kind,
			desiredState,
			baseRevision: options.baseRevision,
			resultingState,
			resultingRevision: revision,
			applied: !conflict,
		})
		.run();
}

function mutationResult(
	state: boolean,
	revision: number,
	changed: boolean,
	conflict: boolean,
): ArticleStateMutationResult {
	return { state, revision, applied: !conflict, changed, conflict, duplicate: false };
}

export function articleReadingPosition(
	db: Database,
	userId: string,
	articleId: string,
	position?: ReadingPosition,
) {
	if (position) {
		const recordedAt = Math.min(Date.now(), position.recordedAt ?? Date.now());
		position = { ...position, recordedAt };
		db.insert(articleUserStates)
			.values({ userId, articleId, position, openedAt: recordedAt })
			.onConflictDoUpdate({
				target: [articleUserStates.userId, articleUserStates.articleId],
				set: {
					position,
					openedAt: sql`max(coalesce(${articleUserStates.openedAt},0),${recordedAt})`,
					updatedAt: new Date(),
				},
				setWhere: sql`coalesce(json_extract(${articleUserStates.position}, '$.recordedAt'),0) <= ${recordedAt}`,
			})
			.run();
	}
	return (
		db
			.select({ position: articleUserStates.position })
			.from(articleUserStates)
			.where(and(eq(articleUserStates.userId, userId), eq(articleUserStates.articleId, articleId)))
			.get()?.position ?? null
	);
}
