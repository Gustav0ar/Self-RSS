import { defaultReadingSettings, type ReadingSettings } from '@self-feed/shared';
import { useState } from 'react';
import { useFeeds } from '@/hooks/queries';
import { useActiveReading } from '@/hooks/use-reading-policy';
import { FeedMode } from '../articles/feed-mode';

function TermList({
	title,
	items,
	expiry,
	onChange,
}: {
	title: string;
	items: string[];
	expiry: (item: string) => number | undefined;
	onChange: (items: string[], item: string, days: number) => void;
}) {
	const [days, setDays] = useState(0);
	const [draft, setDraft] = useState('');
	const value = draft.trim();
	return (
		<div className="border-t border-border py-3">
			<form
				className="flex flex-wrap items-center gap-3"
				onSubmit={(e) => {
					e.preventDefault();
					if (!value || items.some((i) => i.toLowerCase() === value.toLowerCase())) return;
					onChange([...items, value], value, days);
					setDraft('');
				}}
			>
				<input
					className="min-w-0 flex-1 border-b border-border bg-transparent py-2"
					aria-label={title}
					placeholder={title}
					maxLength={100}
					value={draft}
					onChange={(e) => setDraft(e.target.value)}
				/>
				<select
					aria-label={`${title} duration`}
					className="bg-background py-2"
					value={days}
					onChange={(e) => setDays(Number(e.target.value))}
				>
					<option value={0}>Until I unmute</option>
					<option value={1}>24 hours</option>
					<option value={7}>7 days</option>
					<option value={30}>30 days</option>
				</select>
				<button
					className="text-primary disabled:text-muted-foreground"
					type="submit"
					disabled={!value || items.length >= 100}
				>
					Mute
				</button>
			</form>
			{items.map((item) => (
				<div key={item} className="flex justify-between gap-2 py-2">
					<span className="break-all">
						{item}
						{expiry(item) ? (
							<small className="block text-muted-foreground">
								Until {new Date(expiry(item)!).toLocaleString()}
							</small>
						) : null}
					</span>
					<button
						className="text-primary"
						type="button"
						onClick={() =>
							onChange(
								items.filter((t) => t !== item),
								item,
								0,
							)
						}
					>
						Unmute
					</button>
				</div>
			))}
		</div>
	);
}
export function ReadingSettingsPanel({
	settings = defaultReadingSettings,
	onChange,
}: {
	settings?: ReadingSettings;
	onChange: (next: ReadingSettings) => void;
}) {
	const active = useActiveReading(settings) ?? settings;
	const { data: feeds } = useFeeds();
	const [selected, select] = useState('');
	const feed = feeds?.find((f) => f.id === selected) ?? feeds?.[0];
	const [cutoff, setCutoff] = useState<string | null>(null);
	const change = (patch: Partial<ReadingSettings>) => onChange({ ...active, ...patch });
	function mute(kind: 'keyword' | 'author', items: string[], item: string, days: number) {
		const muteUntil = Object.fromEntries(
			Object.entries(settings.muteUntil ?? {}).filter(([, at]) => at > Date.now()),
		);
		const key = `${kind}:${item}`;
		if (days) muteUntil[key] = Date.now() + days * 86400000;
		else delete muteUntil[key];
		change(
			kind === 'author' ? { mutedAuthors: items, muteUntil } : { mutedKeywords: items, muteUntil },
		);
	}
	return (
		<section className="border-y border-border py-4 text-sm">
			<h3 className="font-semibold">Reading queue</h3>
			<label className="flex items-center justify-between gap-4 py-3">
				Show “Mark older articles as read”
				<input
					type="checkbox"
					checked={settings.olderDays > 0}
					onChange={(e) => change({ olderDays: e.target.checked ? 7 : 0 })}
				/>
			</label>
			{settings.olderDays > 0 && (
				<label className="flex items-center gap-3 pb-3">
					Older than
					<input
						type="number"
						min="1"
						max="3650"
						className="w-20 border-b border-border bg-transparent text-right"
						value={cutoff ?? settings.olderDays}
						onBlur={() => setCutoff(null)}
						onChange={(e) => {
							setCutoff(e.target.value);
							const n = e.target.valueAsNumber;
							if (Number.isInteger(n) && n >= 1 && n <= 3650) change({ olderDays: n });
						}}
					/>{' '}
					days
					<span className="ml-auto text-muted-foreground">Manual only</span>
				</label>
			)}
			<label className="flex items-center justify-between gap-4 border-t border-border py-3">
				Group duplicate stories
				<input
					type="checkbox"
					checked={settings.groupDuplicates}
					onChange={(e) => change({ groupDuplicates: e.target.checked })}
				/>
			</label>
			{settings.groupDuplicates && (
				<label className="flex items-center justify-between gap-4 border-t border-border py-3">
					Mark grouped copies read together
					<input
						type="checkbox"
						checked={settings.readGroupedCopies ?? false}
						onChange={(e) => change({ readGroupedCopies: e.target.checked })}
					/>
				</label>
			)}
			<TermList
				title="Mute keyword"
				items={active.mutedKeywords}
				expiry={(item) => settings.muteUntil?.[`keyword:${item}`]}
				onChange={(items, item, days) => mute('keyword', items, item, days)}
			/>
			<TermList
				title="Mute author"
				items={active.mutedAuthors}
				expiry={(item) => settings.muteUntil?.[`author:${item}`]}
				onChange={(items, item, days) => mute('author', items, item, days)}
			/>
			<h3 className="border-t border-border pt-4 font-semibold">Offline storage</h3>
			<label className="flex items-center justify-between gap-2 py-3">
				Cache limit
				<select
					className="bg-background"
					value={settings.cacheLimitMb ?? 500}
					onChange={(e) => change({ cacheLimitMb: Number(e.target.value) })}
				>
					{[10, 50, 100, 250, 500, 1000, 2000].map((mb) => (
						<option key={mb} value={mb}>
							{mb} MB
						</option>
					))}
				</select>
			</label>
			<label className="flex items-center justify-between gap-2 py-3">
				Background downloads
				<select
					className="bg-background"
					value={settings.downloadPolicy ?? 'any'}
					onChange={(e) => {
						const downloadPolicy = e.target.value;
						if (
							downloadPolicy === 'any' ||
							downloadPolicy === 'manual' ||
							downloadPolicy === 'wifi'
						)
							change({ downloadPolicy });
					}}
				>
					<option value="any">Any network</option>
					<option value="wifi">Wi-Fi only</option>
					<option value="manual">Manual</option>
				</select>
			</label>
			<p className="pb-3 text-xs">
				Saved text is kept even if it exceeds the limit. Oldest temporary files go first.
			</p>
			{settings.downloadPolicy === 'wifi' && (
				<p className="pb-3 text-xs">
					If this browser can’t verify Wi-Fi, use Download now in Saved.
				</p>
			)}
			{feed && (
				<div className="grid gap-2 border-t border-border pt-3">
					<h4 className="font-medium">Reading mode by feed</h4>
					<div className="flex items-center gap-2">
						<select
							className="min-w-0 flex-1 bg-background py-2"
							aria-label="Choose a feed"
							value={feed.id}
							onChange={(e) => select(e.target.value)}
						>
							{feeds?.map((item) => (
								<option key={item.id} value={item.id}>
									{item.title}
								</option>
							))}
						</select>
						<FeedMode feedId={feed.id} settings={settings} pending={false} onChange={onChange} />
					</div>
				</div>
			)}
		</section>
	);
}
