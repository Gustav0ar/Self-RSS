import { and, asc, eq, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { categories, feeds } from '../db/schema.js';
import { fromRequiredUnixSeconds, getFastSqliteClient, toUnixSeconds } from '../db/sqlite-fast.js';

type CategoryRow = typeof categories.$inferSelect;

interface RawCategoryRow {
	id: string;
	userId: string;
	parentCategoryId: string | null;
	name: string;
	slug: string;
	sortOrder: number;
	createdAt: number;
	updatedAt: number;
}

const CAT_SELECT_COLS = `
	id AS id, user_id AS userId, parent_category_id AS parentCategoryId,
	name AS name, slug AS slug, sort_order AS sortOrder,
	created_at AS createdAt, updated_at AS updatedAt
`;
const FIND_ALL_BY_USER_SQL = `SELECT ${CAT_SELECT_COLS} FROM categories WHERE user_id = ? ORDER BY sort_order ASC, name ASC`;
const COUNT_BY_USER_SQL = 'SELECT count(*) AS count FROM categories WHERE user_id = ?';
const FIND_BY_ID_SQL = `SELECT ${CAT_SELECT_COLS} FROM categories WHERE id = ? AND user_id = ? LIMIT 1`;
const INSERT_CATEGORY_SQL = `
	INSERT INTO categories (id, user_id, parent_category_id, name, slug, sort_order, created_at, updated_at)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`;

function mapCategoryRow(r: RawCategoryRow): CategoryRow {
	return {
		id: r.id,
		userId: r.userId,
		parentCategoryId: r.parentCategoryId,
		name: r.name,
		slug: r.slug,
		sortOrder: r.sortOrder,
		createdAt: fromRequiredUnixSeconds(r.createdAt),
		updatedAt: fromRequiredUnixSeconds(r.updatedAt),
	};
}

export class CategoryRepository {
	constructor(private db: Database) {}

	async findAllByUser(userId: string) {
		const sqlite = getFastSqliteClient(this.db);
		if (sqlite) {
			const rows = sqlite.query(FIND_ALL_BY_USER_SQL).all(userId) as RawCategoryRow[];
			return rows.map(mapCategoryRow);
		}
		return this.db
			.select()
			.from(categories)
			.where(eq(categories.userId, userId))
			.orderBy(asc(categories.sortOrder), asc(categories.name));
	}

	async countByUser(userId: string): Promise<number> {
		const sqlite = getFastSqliteClient(this.db);
		if (sqlite) {
			const row = sqlite.query(COUNT_BY_USER_SQL).get(userId) as { count: number } | null;
			return row?.count ?? 0;
		}
		const [row] = await this.db
			.select({ count: sql<number>`count(*)` })
			.from(categories)
			.where(eq(categories.userId, userId));
		return row?.count ?? 0;
	}

	async findById(id: string, userId: string) {
		const sqlite = getFastSqliteClient(this.db);
		if (sqlite) {
			const row = sqlite.query(FIND_BY_ID_SQL).get(id, userId) as RawCategoryRow | null;
			return row ? mapCategoryRow(row) : undefined;
		}
		return this.db.query.categories.findFirst({
			where: and(eq(categories.id, id), eq(categories.userId, userId)),
		});
	}

	async findByName(userId: string, name: string, parentCategoryId: string | null) {
		return this.db.query.categories.findFirst({
			where: and(
				eq(categories.userId, userId),
				eq(categories.name, name),
				parentCategoryId === null
					? sql`${categories.parentCategoryId} IS NULL`
					: eq(categories.parentCategoryId, parentCategoryId),
			),
		});
	}

	async create(data: {
		userId: string;
		name: string;
		slug: string;
		parentCategoryId?: string | null;
		sortOrder?: number;
	}) {
		const [cat] = await this.db.insert(categories).values(data).returning();
		return cat!;
	}

	/** Bulk insert topologically ordered categories inside a single transaction. */
	async createMany(rows: (typeof categories.$inferInsert)[]) {
		if (rows.length === 0) return [];
		return this.createManyInTransaction(rows);
	}

	/**
	 * Insert categories in topological order inside a single transaction, rewriting
	 * any `__pending__:<idx>` placeholder parent ids when callers do not pre-assign UUIDs.
	 */
	async createManyInTransaction(rows: (typeof categories.$inferInsert)[]) {
		if (rows.length === 0) return [];
		const sqlite = getFastSqliteClient(this.db);
		if (sqlite) {
			const nowSec = toUnixSeconds(new Date());
			const nowRounded = fromRequiredUnixSeconds(nowSec);
			const stmt = sqlite.query(INSERT_CATEGORY_SQL);
			return sqlite.transaction(() => {
				const inserted: CategoryRow[] = new Array(rows.length);
				for (let i = 0; i < rows.length; i += 1) {
					const row = rows[i]!;
					const id = row.id ?? crypto.randomUUID();
					const parentId = row.parentCategoryId;
					let resolvedParent: string | null = null;
					if (parentId == null) {
						resolvedParent = null;
					} else if (typeof parentId === 'string' && parentId.startsWith('__pending__:')) {
						const idx = Number.parseInt(parentId.slice('__pending__:'.length), 10);
						resolvedParent =
							Number.isInteger(idx) && idx >= 0 && idx < i ? (inserted[idx]?.id ?? null) : null;
					} else {
						resolvedParent = parentId;
					}
					const sortOrder = row.sortOrder ?? 0;
					const createdAt = row.createdAt ?? nowRounded;
					const updatedAt = row.updatedAt ?? nowRounded;
					stmt.run(
						id,
						row.userId,
						resolvedParent,
						row.name,
						row.slug,
						sortOrder,
						toUnixSeconds(createdAt),
						toUnixSeconds(updatedAt),
					);
					inserted[i] = {
						id,
						userId: row.userId,
						parentCategoryId: resolvedParent,
						name: row.name,
						slug: row.slug,
						sortOrder,
						createdAt,
						updatedAt,
					};
				}
				return inserted;
			})();
		}
		return this.db.transaction((tx) => {
			const inserted: CategoryRow[] = [];
			for (const row of rows) {
				const parentId = row.parentCategoryId;
				let resolvedParent: string | null = null;
				if (parentId == null) {
					resolvedParent = null;
				} else if (typeof parentId === 'string' && parentId.startsWith('__pending__:')) {
					const idx = Number.parseInt(parentId.slice('__pending__:'.length), 10);
					resolvedParent =
						Number.isInteger(idx) && idx >= 0 && idx < inserted.length
							? (inserted[idx]?.id ?? null)
							: null;
				} else {
					resolvedParent = parentId;
				}
				const [created] = tx
					.insert(categories)
					.values({ ...row, parentCategoryId: resolvedParent })
					.returning()
					.all();
				if (created) {
					inserted.push(created);
				}
			}
			return inserted;
		});
	}

	async update(id: string, userId: string, data: Partial<typeof categories.$inferInsert>) {
		const [cat] = await this.db
			.update(categories)
			.set({ ...data, updatedAt: new Date() })
			.where(and(eq(categories.id, id), eq(categories.userId, userId)))
			.returning();
		return cat;
	}

	async updateSortOrders(
		userId: string,
		updates: { id: string; sortOrder: number }[],
	): Promise<number> {
		if (updates.length === 0) return 0;

		const sortOrderCases = updates.map(
			(u) => sql`WHEN ${categories.id} = ${u.id} THEN ${u.sortOrder}`,
		);
		const idConditions = updates.map((u) => sql`${u.id}`);

		const result = await this.db
			.update(categories)
			.set({
				sortOrder: sql`CASE ${sql.join(sortOrderCases, sql` `)} ELSE ${categories.sortOrder} END`,
				updatedAt: new Date(),
			})
			.where(
				and(
					eq(categories.userId, userId),
					sql`${categories.id} IN (${sql.join(idConditions, sql`, `)})`,
				),
			)
			.returning({ id: categories.id });

		return result.length;
	}

	async delete(id: string, userId: string) {
		const [cat] = await this.db
			.delete(categories)
			.where(and(eq(categories.id, id), eq(categories.userId, userId)))
			.returning();
		return cat;
	}

	async isDescendant(userId: string, ancestorId: string, candidateId: string) {
		const allCategories = await this.findAllByUser(userId);
		const byId = new Map(allCategories.map((category) => [category.id, category]));
		const seen = new Set<string>();
		let current = byId.get(candidateId);

		while (current?.parentCategoryId) {
			if (current.parentCategoryId === ancestorId) {
				return true;
			}
			if (seen.has(current.parentCategoryId)) {
				return false;
			}
			seen.add(current.parentCategoryId);
			current = byId.get(current.parentCategoryId);
		}

		return false;
	}

	async childCount(categoryId: string, userId: string) {
		const result = await this.db
			.select({ count: sql<number>`count(*)` })
			.from(categories)
			.where(and(eq(categories.parentCategoryId, categoryId), eq(categories.userId, userId)));
		return result[0]?.count ?? 0;
	}

	async feedCount(categoryId: string) {
		const result = await this.db
			.select({ count: sql<number>`count(*)` })
			.from(feeds)
			.where(eq(feeds.categoryId, categoryId));
		return result[0]?.count ?? 0;
	}
}
