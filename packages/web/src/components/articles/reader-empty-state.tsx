import { BookOpen } from 'lucide-react';
import { memo } from 'react';

/** Lightweight placeholder rendered when no article is selected, keeping ReaderPane/DOMPurify lazy. */
export const ReaderEmptyState = memo(function ReaderEmptyState() {
	return (
		<div className="flex h-full items-center justify-center px-6 py-10">
			<div className="motion-scale max-w-md text-center text-muted-foreground">
				<div className="mx-auto flex h-20 w-20 items-center justify-center rounded-[1.75rem] bg-primary/10 text-primary">
					<BookOpen className="h-8 w-8" />
				</div>
				<h2 className="mt-6 text-xl font-semibold text-foreground">Select an article to read</h2>
				<p className="mt-3 text-sm leading-7">
					Choose a story from the left to open the focused reading view.
				</p>
				<p className="mt-4 text-xs">
					Use <kbd className="rounded-full border border-border px-2 py-1 font-mono text-xs">j</kbd>{' '}
					/
					<kbd className="ml-1 rounded-full border border-border px-2 py-1 font-mono text-xs">
						k
					</kbd>{' '}
					to navigate
				</p>
			</div>
		</div>
	);
});
