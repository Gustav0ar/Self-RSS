import type { ApiResponse, ReadingHistoryEntry, ReadingPosition } from '@self-feed/shared';
import { ApiClientError, apiFetch } from './api';
import {
	offlineOpensKey,
	offlinePositionsKey,
	readOfflineValue,
	updateOfflineValue,
	withOfflineStoreLock,
} from './offline-idb';
import { readingSession } from './offline-store';

type Session = ReturnType<typeof readingSession>;
type Entry = { position: ReadingPosition; pending: boolean };
type Journal = Record<string, Entry>;
const path = (id: string) => `/articles/${encodeURIComponent(id)}/position`;
const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;

// A history refresh can race the delivery of a queued scroll or completion.
export async function withPendingPositions(userId: string, entries: ReadingHistoryEntry[]) {
	const rows = await readOfflineValue<Journal>(offlinePositionsKey(userId));
	return entries.map((entry) => {
		const local = rows?.[entry.id];
		return local?.pending ? { ...entry, position: local.position } : entry;
	});
}

async function store(session: NonNullable<Session>, id: string, entry: Entry | null, ack?: number) {
	return updateOfflineValue<Journal>(
		offlinePositionsKey(session.userId),
		(current) => {
			const rows = current ?? {};
			const old = rows[id];
			if (ack !== undefined && old?.position.recordedAt !== ack) return rows;
			if (ack === undefined && old?.pending && !entry?.pending) return rows;
			if (
				ack === undefined &&
				entry &&
				old?.pending === entry.pending &&
				(old?.position.recordedAt ?? 0) > (entry.position.recordedAt ?? 0)
			)
				return rows;
			delete rows[id];
			if (entry) rows[id] = entry;
			// Trim only acknowledged positions. Offline edits remain until delivered.
			const synced = Object.keys(rows).filter((key) => !rows[key]?.pending);
			for (const key of synced.slice(0, -500)) delete rows[key];
			return rows;
		},
		'strict',
		session.signal,
		false,
	);
}

const clockHeader = () => ({ 'X-Self-Feed-Client-Time': String(Date.now()) });
type Opens = Record<string, number>;
function recordOpen(session: NonNullable<Session>, id: string, at: number, delivered = false) {
	return updateOfflineValue<Opens>(
		offlineOpensKey(session.userId),
		(current) => {
			const rows = current ?? {};
			if (delivered) {
				if (rows[id] === at) delete rows[id];
			} else {
				rows[id] = at;
				const ids = Object.keys(rows);
				if (ids.length > 50) delete rows[ids.reduce((a, b) => (rows[a]! < rows[b]! ? a : b))];
			}
			return Object.keys(rows).length ? rows : null;
		},
		'strict',
		session.signal,
		false,
	);
}

function transient(error: unknown) {
	return (
		!(error instanceof ApiClientError) ||
		error.status >= 500 ||
		[401, 408, 425, 429].includes(error.status)
	);
}

export async function flushPositions(session: Session = readingSession()) {
	if (!session || !online() || session.signal.aborted) return;
	const key = offlinePositionsKey(session.userId);
	await withOfflineStoreLock(key, async () => {
		const rows = await readOfflineValue<Journal>(key);
		for (const [id, entry] of Object.entries(rows ?? {})) {
			if (!entry.pending || session.signal.aborted) continue;
			try {
				const { data } = await apiFetch<ApiResponse<{ position: ReadingPosition }>>(path(id), {
					method: 'PATCH',
					headers: clockHeader(),
					body: JSON.stringify(entry.position),
					signal: session.signal,
					keepalive: true,
				});
				await store(
					session,
					id,
					{ position: data.position ?? entry.position, pending: false },
					entry.position.recordedAt,
				);
			} catch (error) {
				if (transient(error)) return;
				if (
					error instanceof ApiClientError &&
					error.status === 404 &&
					error.code !== 'ARTICLE_NOT_FOUND'
				)
					continue;
				const rejected = error instanceof ApiClientError && error.code === 'ARTICLE_NOT_FOUND';
				await store(
					session,
					id,
					rejected ? null : { ...entry, pending: false },
					entry.position.recordedAt,
				);
			}
		}
		const opens = await readOfflineValue<Opens>(offlineOpensKey(session.userId));
		for (const [articleId, openedAt] of Object.entries(opens ?? {})) {
			if (session.signal.aborted) return;
			try {
				await apiFetch('/articles/open', {
					method: 'POST',
					headers: clockHeader(),
					body: JSON.stringify({ articleId, openedAt }),
					signal: session.signal,
				});
			} catch (error) {
				if (transient(error)) return;
				if (
					error instanceof ApiClientError &&
					error.status === 404 &&
					error.code !== 'ARTICLE_NOT_FOUND'
				)
					continue;
			}
			await recordOpen(session, articleId, openedAt, true);
		}
	});
}

export async function savePosition(session: Session, id: string, position: ReadingPosition) {
	if (!session || session.signal.aborted) return;
	const value = { ...position, recordedAt: position.recordedAt ?? Date.now() };
	const stored = await store(session, id, { position: value, pending: true });
	if (stored) await flushPositions(session);
	else if (online() && !session.signal.aborted) {
		await apiFetch(path(id), {
			method: 'PATCH',
			headers: clockHeader(),
			body: JSON.stringify(value),
			signal: session.signal,
			keepalive: true,
		});
	}
}

export async function loadPosition(session: Session, id: string, signal: AbortSignal) {
	if (!session || session.signal.aborted) return null;
	const local = (await readOfflineValue<Journal>(offlinePositionsKey(session.userId)))?.[id];
	if (session.signal.aborted || signal.aborted) return local?.position;
	const openedAt = Date.now();
	if (!online() || local?.pending) {
		await recordOpen(session, id, openedAt);
		if (online()) void flushPositions(session).catch(() => undefined);
		return local?.position;
	}
	try {
		const { data } = await apiFetch<ApiResponse<{ position: ReadingPosition | null }>>(
			'/articles/open',
			{
				method: 'POST',
				headers: clockHeader(),
				body: JSON.stringify({ articleId: id, openedAt }),
				signal: AbortSignal.any([signal, session.signal]),
			},
		);
		if (data.position) await store(session, id, { position: data.position, pending: false });
		const latest = (await readOfflineValue<Journal>(offlinePositionsKey(session.userId)))?.[id];
		return latest?.pending ? latest.position : data.position;
	} catch (error) {
		if (!signal.aborted && !session.signal.aborted && transient(error))
			await recordOpen(session, id, openedAt);
		return local?.position;
	}
}
