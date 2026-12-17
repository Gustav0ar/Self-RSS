import type { ApiResponse, ReadingHistoryEntry } from '@self-feed/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { invalidateReaderQueries } from '@/hooks/queries/cache-query-helpers';
import { apiFetch } from '@/lib/api';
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

export function ReadingHistory({
	userId,
	offline,
	onOpen,
}: {
	userId: string;
	offline: boolean;
	onOpen: (id: string) => void;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const [open, show] = useState(false);
	const {
		data: entries = [],
		isFetching,
		isError,
	} = useQuery({
		queryKey: ['reading-history', userId],
		enabled: open && !offline,
		staleTime: 0,
		queryFn: async ({ signal }) => {
			const { data } = await apiFetch<ApiResponse<ReadingHistoryEntry[]>>('/articles/history', {
				signal,
			});
			if (!Array.isArray(data)) throw new Error('Invalid reading history');
			return data;
		},
		retry: false,
	});
	useEffect(() => {
		if (open) dialog.current?.showModal();
	}, [open]);
	return (
		<div className="mt-1 border-t border-border pt-1 text-xs">
			<button type="button" className="ml-auto block py-2 text-primary" onClick={() => show(true)}>
				History
			</button>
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
							className="ml-auto p-2 text-lg"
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
									: 'No recent articles.'}
						</p>
					) : (
						entries.map((entry) => (
							<button
								key={entry.id}
								type="button"
								onClick={() => {
									show(false);
									onOpen(entry.id);
								}}
								className="block w-full border-b border-border py-3 text-left"
							>
								<strong className="block text-sm">{entry.title}</strong>
								<span>
									{entry.feedTitle} · {new Date(entry.openedAt).toLocaleString()}
								</span>
							</button>
						))
					)}
				</dialog>
			)}
		</div>
	);
}
