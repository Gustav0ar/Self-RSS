import type { ApiResponse } from '@self-feed/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ConfirmDialog } from '@/components/management/confirm-dialog';
import { ApiClientError, apiFetch } from '@/lib/api';

interface Review {
	reviewId: string;
	undoId?: string;
	before: number;
	count: number;
}
export function OlderRead({
	days,
	feedId,
	categoryId,
	title,
	onSuccess,
}: {
	days: number;
	feedId?: string;
	categoryId?: string;
	title: string;
	onSuccess: (receipt: Review) => void;
}) {
	const qc = useQueryClient();
	const [review, setReview] = useState<Review | null>(null);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState('');
	async function submit(confirm = false) {
		if (pending || (confirm && !review?.count)) return;
		if (!confirm) setReview(null);
		setPending(true);
		setError('');
		try {
			const { data } = await apiFetch<ApiResponse<Review>>('/articles/read-older', {
				method: 'PATCH',
				body: JSON.stringify({
					feedId,
					categoryId: feedId ? undefined : categoryId,
					days,
					preview: !confirm,
					before: confirm ? review?.before : undefined,
					reviewId: confirm ? review?.reviewId : undefined,
				}),
			});
			if (!confirm) {
				setReview(data);
				return;
			}
			setReview(null);
			onSuccess(data);
			for (const key of ['articles', 'article', 'feeds', 'categories', 'stats', 'search'])
				void qc.invalidateQueries({ queryKey: [key] });
		} catch (error) {
			if (error instanceof ApiClientError && error.status === 409) {
				setReview(null);
				setError('The queue or cutoff changed. Review it again.');
				return;
			}
			setError('Could not update this queue. Check your connection and cutoff setting.');
		} finally {
			setPending(false);
		}
	}
	return (
		<div className="flex items-center gap-3 text-xs">
			<button
				type="button"
				disabled={pending}
				onClick={() => void submit()}
				className="ml-auto py-2 text-primary"
			>
				Mark older than {days} {days === 1 ? 'day' : 'days'} as read
			</button>
			{!review && error && <span role="alert">{error}</span>}
			{review?.count === 0 && <span role="status">No eligible articles</span>}
			{review && review.count > 0 && (
				<ConfirmDialog
					title="Mark older articles as read?"
					description={`Mark ${review.count} unread ${review.count === 1 ? 'article' : 'articles'} older than ${days} ${days === 1 ? 'day' : 'days'} in ${title} as read? This includes muted stories.`}
					confirmLabel={`Mark ${review.count} read`}
					isPending={pending}
					error={error}
					onConfirm={() => void submit(true)}
					onClose={() => {
						setReview(null);
						setError('');
					}}
				/>
			)}
		</div>
	);
}
