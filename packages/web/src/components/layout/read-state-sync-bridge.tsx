import { useReadStateSync } from '@/hooks/use-read-state-sync';

/** Async-loaded mount point for the realtime SSE sync subscription. */
export function ReadStateSyncBridge({ enabled }: { enabled: boolean }) {
	useReadStateSync(enabled);
	return null;
}
