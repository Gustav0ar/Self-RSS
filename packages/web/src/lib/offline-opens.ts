import { ApiClientError, apiFetch } from './api';
import {
	offlineOpensKey,
	readOfflineValue,
	updateOfflineValue,
	withOfflineStoreLock,
} from './offline-idb';
import { readingSession } from './offline-store';

type Session = ReturnType<typeof readingSession>;
const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;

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

async function sendOpen(session: NonNullable<Session>, articleId: string, openedAt: number) {
	await apiFetch('/articles/open', {
		method: 'POST',
		headers: clockHeader(),
		body: JSON.stringify({ articleId, openedAt }),
		signal: session.signal,
	});
}

export async function flushArticleOpens() {
	const session = readingSession();
	if (!session || !online() || session.signal.aborted) return;
	const key = offlineOpensKey(session.userId);
	await withOfflineStoreLock(key, async () => {
		const opens = await readOfflineValue<Opens>(key);
		for (const [articleId, openedAt] of Object.entries(opens ?? {})) {
			if (session.signal.aborted) return;
			try {
				await sendOpen(session, articleId, openedAt);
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

export async function recordArticleOpen(articleId: string) {
	const session = readingSession();
	if (!session || session.signal.aborted) return;
	const at = Date.now();
	if (online()) {
		try {
			await sendOpen(session, articleId, at);
			return;
		} catch (error) {
			if (session.signal.aborted || !transient(error)) return;
		}
	}
	await recordOpen(session, articleId, at);
}
