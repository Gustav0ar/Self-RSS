import type { ApiResponse, ReadingHistoryEntry, ReadingSettings } from '@self-feed/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useEffect, useRef, useState } from 'react';
import { invalidateReaderQueries } from '@/hooks/queries/cache-query-helpers';
import { apiFetch } from '@/lib/api';
import { filterStories } from '@/lib/reading';

export const ReadingTarget = createContext<ReadingHistoryEntry | null>(null);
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

function unfinished({ position }: ReadingHistoryEntry) {
	return position && position.fraction >= 0.02 && position.fraction < 0.99;
}
export function ReadingHistory({
	userId,
	reading,
	offline,
	selected,
	onOpen,
}: {
	userId: string;
	reading?: ReadingSettings;
	offline: boolean;
	selected: string | null;
	onOpen: (entry: ReadingHistoryEntry) => void;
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
		queryKey: ['reading-history', userId],
		enabled: !offline && (ready || open),
		queryFn: async ({ signal }) => {
			const { data } = await apiFetch<ApiResponse<ReadingHistoryEntry[]>>('/articles/history', {
				signal,
			});
			if (!Array.isArray(data)) throw new Error('Invalid reading history');
			return data;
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
		(item) => item.id !== selected && unfinished(item),
	);
	const entries = partial ? data.filter(unfinished) : data;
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
