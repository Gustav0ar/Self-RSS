import type { ReadingPosition } from '@self-feed/shared';
import {
	type RefObject,
	useContext,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useRef,
	useState,
} from 'react';
import { useQueryClient } from '@/hooks/queries';
import { loadPosition } from '@/lib/offline-positions';
import { readingSession } from '@/lib/offline-store';
import {
	FINISHED_FRACTION,
	isUnfinished,
	ReadingTarget,
	recordProgress,
	updateHistoryPosition,
} from './reading-history';

function readingTop(node: HTMLDivElement) {
	const bar = node.querySelector('.reader-mobile-bar');
	return node.getBoundingClientRect().top + (bar?.getBoundingClientRect().height ?? 0);
}

function scrollToPosition(node: HTMLDivElement, position: ReadingPosition) {
	// The reader's entrance animation shifts paragraph bounds by up to 14px.
	for (const animation of node.querySelector('.reader-content')?.getAnimations() ?? []) {
		if (animation instanceof CSSAnimation && animation.animationName === 'fade-up')
			animation.finish();
	}
	const p =
		position.paragraph === undefined
			? null
			: node.querySelectorAll('.reader-content p')[position.paragraph];
	if (p) node.scrollTop += p.getBoundingClientRect().top - readingTop(node);
	else node.scrollTop = position.fraction * (node.scrollHeight - node.clientHeight);
}

function paragraphAtTop(node: HTMLDivElement) {
	// scrollTop rounds to device pixels while paragraph bounds retain subpixels.
	// Ignore the sliver of the preceding line left by an exact resume.
	const top = readingTop(node) + 1;
	const paragraphs = node.querySelectorAll('.reader-content p');
	for (let i = 0; i < paragraphs.length; i++) {
		if (paragraphs[i]!.getBoundingClientRect().bottom > top) return i;
	}
	return undefined;
}

function fitsInReader(node: HTMLDivElement) {
	// An image waiting for its dimensions can still make the article scrollable.
	return (
		!document.hidden &&
		node.clientHeight > 0 &&
		node.scrollHeight <= node.clientHeight &&
		Array.from(node.querySelectorAll<HTMLImageElement>('.reader-content img')).every(
			(image) => image.complete,
		)
	);
}

export function ResumeReading({
	id,
	scroller,
	isRead,
	manualRead,
	onFinish,
	contentReady,
}: {
	id: string;
	scroller: RefObject<HTMLDivElement | null> | null;
	isRead: boolean;
	manualRead: boolean | undefined;
	onFinish: () => void;
	contentReady: boolean;
}) {
	const qc = useQueryClient();
	const target = useContext(ReadingTarget);
	const history = target?.id === id ? target : null;
	// Keep positions saved by clients that marked read on open resumable.
	const finished = manualRead ?? (isRead && !isUnfinished(history?.position ?? null));
	const [session] = useState(readingSession);
	const [resumed, setResumed] = useState(false);
	const [resume, setResume] = useState<ReadingPosition | null>(null);
	const automaticTop = useRef<number | null>(null);
	const [fits, setFits] = useState(false);
	const completed = useRef(false);
	const isFinished = useEffectEvent(() => finished || completed.current);
	const finish = useEffectEvent(() => {
		if (
			finished ||
			completed.current ||
			!contentReady ||
			document.hidden ||
			session?.signal.aborted
		)
			return;
		completed.current = true;
		setResume(null);
		recordProgress(qc, session, id, { fraction: 1, device: 'web' });
		onFinish();
	});
	useEffect(() => {
		if (!fits || !contentReady || finished) return;
		const timer = window.setTimeout(() => {
			const node = scroller?.current;
			if (node && fitsInReader(node)) finish();
		}, 5_000);
		return () => clearTimeout(timer);
	}, [fits, contentReady, finished, scroller]);
	useLayoutEffect(() => {
		const node = scroller?.current;
		if (!history || !resume || !node || finished) return;
		scrollToPosition(node, resume);
		automaticTop.current = node.scrollTop;
	}, [history, resume, scroller, finished]);
	useEffect(() => {
		const node = scroller?.current;
		const controller = new AbortController();
		let pending: ReadingPosition | null = null;
		let timer: number | undefined;
		let touched = false;
		let saved: ReadingPosition | null = null;
		function checkLayout() {
			if (!node) return;
			setFits(fitsInReader(node));
			if (isFinished() || node.scrollHeight <= node.clientHeight) {
				setResume(null);
				clearTimeout(timer);
				pending = null;
			} else if (saved && !touched) {
				setResume(saved);
				setResumed(!!history);
			}
		}
		checkLayout();
		// Skip transient selections during fast keyboard navigation.
		const load = window.setTimeout(
			() => {
				void loadPosition(session, id, controller.signal)
					.then((current) => {
						if (isFinished() || touched || controller.signal.aborted || session?.signal.aborted)
							return;
						// The other device may have moved on since the Inbox fetched history.
						if (current && session) updateHistoryPosition(qc, session.userId, id, current);
						const position = current ?? history?.position;
						if (!node || !position || !isUnfinished(position)) return;
						saved = position;
						checkLayout();
					})
					.catch(() => undefined);
			},
			history ? 0 : 350,
		);
		function flush() {
			clearTimeout(timer);
			if (!pending || isFinished()) return;
			const position = pending;
			pending = null;
			recordProgress(qc, session, id, position);
		}
		function scroll() {
			if (!node || isFinished()) return;
			const max = node.scrollHeight - node.clientHeight;
			if (max <= 0) return checkLayout();
			if (node.scrollTop <= 0 && !touched) return;
			touched = true;
			// An automatic jump is not new progress on this device.
			const auto = automaticTop.current;
			automaticTop.current = null;
			if (node.scrollTop === auto) return;
			clearTimeout(timer);
			const fraction = Math.max(0, Math.min(1, node.scrollTop / max));
			if (fraction >= FINISHED_FRACTION) {
				pending = null;
				finish();
				return;
			}
			pending = {
				fraction,
				device: 'web',
				recordedAt: Date.now(),
			};
			timer = window.setTimeout(() => {
				if (pending) pending.paragraph = paragraphAtTop(node);
				flush();
			}, 900);
		}
		node?.addEventListener('scroll', scroll, { passive: true });
		node?.addEventListener('load', checkLayout, true);
		node?.addEventListener('error', checkLayout, true);
		const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(checkLayout);
		if (node && observer) {
			observer.observe(node);
			const article = node.querySelector('article');
			if (article) observer.observe(article);
		}
		document.addEventListener('visibilitychange', checkLayout);
		window.addEventListener('pagehide', flush);
		return () => {
			observer?.disconnect();
			clearTimeout(load);
			document.removeEventListener('visibilitychange', checkLayout);
			controller.abort();
			node?.removeEventListener('scroll', scroll);
			node?.removeEventListener('load', checkLayout, true);
			node?.removeEventListener('error', checkLayout, true);
			window.removeEventListener('pagehide', flush);
			flush();
		};
	}, [history, id, scroller, qc, session]);
	if (!scroller || !resume || finished) return null;
	return (
		<button
			type="button"
			className="mt-3 flex w-full items-center justify-between border-y border-border py-3 text-sm text-primary"
			onClick={() => {
				const node = scroller.current;
				if (!node) return;
				if (resumed) {
					node.scrollTop = 0;
					setResumed(false);
					return;
				}
				scrollToPosition(node, resume);
				setResumed(true);
			}}
		>
			{resumed ? 'From start' : `Resume at ${Math.round(resume.fraction * 100)}%`}
			<span>From {resume.device === 'android' ? 'Android' : 'web'}</span>
		</button>
	);
}
