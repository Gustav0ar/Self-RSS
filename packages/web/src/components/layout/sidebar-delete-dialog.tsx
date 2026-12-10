import type { CategoryWithCounts, FeedWithCounts } from '@self-feed/shared';
import { ConfirmDialog } from '@/components/management/confirm-dialog';
import {
	getCategoryDeleteDescription,
	shouldWarnOnCategoryDelete,
} from '@/components/management/management-utils';

export type SidebarDeleteDialogTarget =
	| { kind: 'delete-feed'; feed: FeedWithCounts }
	| { kind: 'delete-category'; category: CategoryWithCounts };

interface SidebarDeleteDialogProps {
	target: SidebarDeleteDialogTarget;
	deleteError: string | null;
	deletePending: boolean;
	onConfirmDelete: () => Promise<void>;
	onClose: () => void;
}

/** Lazy-loaded confirmation dialog for deleting a feed or category from the sidebar. */
export function SidebarDeleteDialog({
	target,
	deleteError,
	deletePending,
	onConfirmDelete,
	onClose,
}: SidebarDeleteDialogProps) {
	return (
		<ConfirmDialog
			title={target.kind === 'delete-feed' ? 'Delete feed' : 'Delete category'}
			description={
				target.kind === 'delete-feed'
					? `Delete the feed "${target.feed.title}"? This cannot be undone.`
					: getCategoryDeleteDescription(target.category.name, target.category.feedCount)
			}
			confirmLabel={
				target.kind === 'delete-category' && shouldWarnOnCategoryDelete(target.category.feedCount)
					? 'Try delete'
					: 'Delete'
			}
			confirmTone="danger"
			isPending={deletePending}
			error={deleteError}
			onConfirm={onConfirmDelete}
			onClose={onClose}
		/>
	);
}
