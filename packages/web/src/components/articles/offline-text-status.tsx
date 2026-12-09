import { Download } from 'lucide-react';
import { memo } from 'react';
import { useOfflineArticleIds } from '@/providers/offline-status';

export const OfflineTextStatus = memo(function OfflineTextStatus({
	articleId,
}: {
	articleId: string;
}) {
	const articleIds = useOfflineArticleIds();
	const available = articleIds?.has(articleId) ?? false;
	return (
		<span className="mt-1 flex items-center gap-1 text-xs leading-4 text-muted-foreground">
			<Download aria-hidden="true" className="h-3 w-3 shrink-0" />
			{!articleIds
				? 'Checking offline text'
				: available
					? 'Text available offline'
					: 'Text not downloaded'}
		</span>
	);
});
