import type {
	ApiResponse,
	ArticleDetail,
	ReadingHistoryEntry,
	ReadingPosition,
	ReadingSettings,
} from '@self-feed/shared';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { createContext, useEffect, useRef, useState } from 'react';
import { articleQueryKey, invalidateReaderQueries } from '@/hooks/queries/cache-query-helpers';
import { apiFetch } from '@/lib/api';
import { savePosition, withPendingPositions } from '@/lib/offline-positions';
import type { readingSession } from '@/lib/offline-store';
import { filterStories } from '@/lib/reading';

export const ReadingTarget = createContext<ReadingHistoryEntry | null>(null);

const historyKey = (userId: string) => ['reading-history', userId] as const;

// Navigation can reveal the previous article before a history request completes.
export function updateHistoryPosition(
	qc: QueryClient,
	userId: string,
	id: string,
	position: ReadingPosition,
) {
	qc.setQueryData<ReadingHistoryEntry[]>(historyKey(userId), (entries) => {
		if (!entries) return;
		const article =
			entries.find((entry) => entry.id === id) ??
			qc.getQueryData<ArticleDetail>(articleQueryKey(id));
		if (!article) return entries;
		const { title, feedTitle, author, excerpt } = article;
		const latest = { id, title, feedTitle, author, excerpt, position, openedAt: Date.now() };
		return [latest, ...entries.filter((entry) => entry.id !== id)].slice(0, 50);
	});
}

export function recordProgress(
	qc: QueryClient,
	session: ReturnType<typeof readingSession>,
	id: string,
	position: ReadingPosition,
) {
	if (!session || session.signal.aborted) return;
	updateHistoryPosition(qc, session.userId, id, position);
	void savePosition(session, id, position).catch(() => undefined);
}

export type BulkReceipt = { count: number; undoId?: string };
export function UndoRead({ receipt, close }: { receipt: BulkReceipt; close: () => void }) {
	const qc = useQueryClient();
	const [pending, busy] = useState(false);
	const [error, fail] = useState('');
	useEffect(() => {
		const timer = setTimeout(close, 30000);
		return () => clearTimeout(timer);
	}, [close]);
	async function undo() {
		if (pending) return;
		busy(true);
		try {
			const { data } = await apiFetch<ApiResponse<{ count: number }>>('/articles/undo-read', {
				method: 'PATCH',
				body: JSON.stringify({ undoId: receipt.undoId }),
			});
			invalidateReaderQueries(qc);
			if (data.count) close();
			else fail('There are no remaining changes to undo.');
		} catch {
			fail('Could not undo. Try again.');
		} finally {
			busy(false);
		}
	}
	return (
		<div role="status" className="flex items-center gap-3 border-t border-border py-2 text-sm">
			<span>
				{error || `${receipt.count} ${receipt.count === 1 ? 'article' : 'articles'} marked read`}
			</span>
			<button type="button" disabled={pending} className="ml-auto text-primary" onClick={undo}>
				Undo
			</button>
			<button type="button" aria-label="Dismiss undo" onClick={close}>
				×
			</button>
		</div>
	);
}

export const FINISHED_FRACTION = 0.99;

export function isUnfinished(position: ReadingPosition | null) {
	return !!position && position.fraction >= 0.02 && position.fraction < FINISHED_FRACTION;
}
export function ReadingHistory({
	userId,
	reading,
	offline,
	selected,
	onOpen,
	onMarkRead,
}: {
	userId: string;
	reading?: ReadingSettings;
	offline: boolean;
	selected: string | null;
	onOpen: (entry: ReadingHistoryEntry) => void;
	onMarkRead: (id: string, read: boolean) => void;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const [open, show] = useState(false);
	const [ready, setReady] = useState(false);
	const [partial, filter] = useState(false);
	useEffect(() => {
		const timer = setTimeout(() => setReady(true), 1500);
		return () => clearTimeout(timer);
	}, []);
	const {
		data = [],
		isFetching,
		isError,
		refetch,
	} = useQuery({
		queryKey: historyKey(userId),
		enabled: !offline && (ready || open),
		queryFn: async ({ signal }) => {
			const { data } = await apiFetch<ApiResponse<ReadingHistoryEntry[]>>('/articles/history', {
				signal,
			});
			if (!Array.isArray(data)) throw new Error('Invalid reading history');
			return withPendingPositions(userId, data);
		},
		staleTime: 15000,
		refetchOnWindowFocus: 'always',
		retry: false,
	});
	useEffect(() => {
		if (open) dialog.current?.showModal();
	}, [open]);
	const previous = useRef(selected);
	useEffect(() => {
		const refresh = previous.current && !selected && ready && !offline;
		previous.current = selected;
		if (refresh) {
			const timer = setTimeout(() => void refetch(), 400);
			return () => clearTimeout(timer);
		}
	}, [selected, offline, ready, refetch]);
	const next = filterStories(data, reading).find(
		(item) => item.id !== selected && isUnfinished(item.position),
	);
	const entries = partial ? data.filter((entry) => isUnfinished(entry.position)) : data;
	const pick = (entry: ReadingHistoryEntry) => {
		show(false);
		onOpen(entry);
	};
	return (
		<div className="mt-1 border-t border-border pt-1 text-xs">
			<div className="flex items-center justify-between gap-2">
				{next?.position ? (
					<button
						type="button"
						className="min-w-0 flex-1 py-1 text-left"
						onClick={() => pick(next)}
					>
						<span className="text-primary">
							Continue reading · {Math.round(next.position.fraction * 100)}% ·{' '}
							{next.position.device === 'web' ? 'Web' : 'Android'}
						</span>
						<strong className="mt-1 block truncate text-sm">{next.title}</strong>
						<span className="mt-1 block h-0.5 bg-border">
							<span
								className="block h-full bg-primary"
								style={{ width: `${next.position.fraction * 100}%` }}
							/>
						</span>
					</button>
				) : null}
				{next && (
					<button
						type="button"
						className="p-2 text-muted-foreground hover:text-foreground"
						aria-label={`Mark ${next.title} read`}
						title="Mark read"
						onClick={() => onMarkRead(next.id, true)}
					>
						<Check className="h-4 w-4" />
					</button>
				)}
				<button
					type="button"
					className="ml-auto py-2 text-primary"
					onClick={() => {
						show(true);
						if (!offline) void refetch();
					}}
				>
					History
				</button>
			</div>
			{open && (
				<dialog
					ref={dialog}
					onClose={() => show(false)}
					aria-label="Reading history"
					className="m-auto max-h-[80dvh] w-[min(96vw,32rem)] overflow-auto bg-background p-4 text-foreground backdrop:bg-black/70"
				>
					<div className="flex items-center gap-3 border-b border-border pb-3">
						<h2 className="text-lg font-semibold">Reading history</h2>
						<button
							className="ml-auto text-primary"
							type="button"
							aria-pressed={partial}
							onClick={() => filter(!partial)}
						>
							{partial ? 'Show all' : 'Unfinished'}
						</button>
						<button
							className="p-2 text-lg"
							type="button"
							aria-label="Close history"
							onClick={() => show(false)}
						>
							×
						</button>
					</div>
					{entries.length === 0 ? (
						<p className="py-5 text-sm">
							{isFetching
								? 'Loading history…'
								: isError
									? 'Could not load history.'
									: partial
										? 'No unfinished articles.'
										: 'No recent articles.'}
						</p>
					) : (
						entries.map((entry) => (
							<button
								key={entry.id}
								type="button"
								onClick={() => pick(entry)}
								className="block w-full border-b border-border py-3 text-left"
							>
								<strong className="block text-sm">{entry.title}</strong>
								<span>
									{entry.feedTitle} · {new Date(entry.openedAt).toLocaleString()}
								</span>
								{entry.position && (
									<span className="float-right text-primary">
										{Math.round(entry.position.fraction * 100)}%
									</span>
								)}
							</button>
						))
					)}
				</dialog>
			)}
		</div>
	);
}
