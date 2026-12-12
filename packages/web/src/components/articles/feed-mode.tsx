import type { ReadingSettings } from '@self-feed/shared';

export function FeedMode({
	feedId,
	settings,
	pending,
	onChange,
}: {
	feedId: string;
	settings: ReadingSettings;
	pending: boolean;
	onChange: (settings: ReadingSettings) => void;
}) {
	const mode = settings.feedModes[feedId] ?? 'full';
	return (
		<select
			aria-label="Reading mode for this feed"
			className="ml-auto max-w-full bg-background text-sm text-foreground"
			disabled={pending}
			value={mode}
			onChange={(e) => {
				const value = e.target.value;
				const feedModes = { ...settings.feedModes };
				if (value === 'excerpt' || value === 'original') feedModes[feedId] = value;
				else delete feedModes[feedId];
				onChange({ ...settings, feedModes });
			}}
		>
			<option value="full">Full text</option>
			<option value="excerpt">Feed excerpt</option>
			<option value="original">Original site</option>
		</select>
	);
}
