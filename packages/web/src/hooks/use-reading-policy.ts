import type { ReadingSettings } from '@self-feed/shared';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { activeMutes } from '@/lib/reading';

type Connection = EventTarget & { type?: string };
const connection = () =>
	typeof navigator === 'undefined'
		? undefined
		: (navigator as Navigator & { connection?: Connection }).connection;
function subscribe(notify: () => void) {
	const current = connection();
	current?.addEventListener('change', notify);
	return () => current?.removeEventListener('change', notify);
}
const onWifi = () => connection()?.type === 'wifi';
export function useBackgroundDownloads(policy?: ReadingSettings['downloadPolicy']) {
	const wifi = useSyncExternalStore(subscribe, onWifi, () => false);
	return policy === 'any' || (policy === 'wifi' && wifi);
}

export function useActiveReading(settings?: ReadingSettings) {
	const [clock, tick] = useState(0);
	useEffect(() => {
		const now = Math.max(clock, Date.now());
		const next = Math.min(...Object.values(settings?.muteUntil ?? {}).filter((at) => at > now));
		if (!Number.isFinite(next)) return;
		const timer = setTimeout(() => tick(Date.now()), Math.min(2147483647, next - now + 1));
		return () => clearTimeout(timer);
	}, [settings, clock]);
	return useMemo(
		() =>
			settings ? { ...settings, ...activeMutes(settings, Math.max(clock, Date.now())) } : undefined,
		[settings, clock],
	);
}
