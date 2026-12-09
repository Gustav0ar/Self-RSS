import { Filter, RefreshCw } from 'lucide-react';
import { memo } from 'react';
import { cn } from '@/lib/utils';

export function FeedToolbarButton({
	active,
	onClick,
	label,
	children,
	disabled,
	className,
	title,
}: {
	active?: boolean;
	onClick: () => void;
	label: string;
	children: React.ReactNode;
	disabled?: boolean;
	className?: string;
	title?: string;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			disabled={disabled}
			title={title}
			className={cn(
				'inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50',
				active
					? 'bg-primary text-primary-foreground shadow-lg shadow-primary/20 hover:bg-primary'
					: 'text-muted-foreground hover:bg-accent',
				className,
			)}
		>
			{children}
			{label}
		</button>
	);
}

/** Action button rendered when the article list is empty. */
export const FeedEmptyAction = memo(function FeedEmptyAction({
	unreadOnly,
	savedOnly,
	refreshDisabled,
	refreshTitle,
	onShowAll,
	onRefresh,
}: {
	unreadOnly: boolean;
	savedOnly: boolean;
	refreshDisabled: boolean;
	refreshTitle?: string;
	onShowAll: () => void;
	onRefresh: () => void;
}) {
	if (unreadOnly) {
		return (
			<FeedToolbarButton onClick={onShowAll} label="Show all articles">
				<Filter className="h-3.5 w-3.5" />
			</FeedToolbarButton>
		);
	}
	if (savedOnly) return null;
	return (
		<FeedToolbarButton
			onClick={onRefresh}
			label="Refresh articles"
			disabled={refreshDisabled}
			title={refreshTitle}
		>
			<RefreshCw className="h-3.5 w-3.5" />
		</FeedToolbarButton>
	);
});
