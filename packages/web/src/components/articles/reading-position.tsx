import type { ReadingPosition } from '@self-feed/shared';
import { type RefObject, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { loadPosition, savePosition } from '@/lib/offline-positions';
import { readingSession } from '@/lib/offline-store';
import { ReadingTarget } from './reading-history';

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

export function ResumeReading({
	id,
	scroller,
}: {
	id: string;
	scroller: RefObject<HTMLDivElement | null> | null;
}) {
	const target = useContext(ReadingTarget);
	const history = target?.id === id ? target : null;
	const [resumed, setResumed] = useState(false);
	const [resume, setResume] = useState<ReadingPosition | null>(null);
	const automaticTop = useRef<number | null>(null);
	useLayoutEffect(() => {
		const node = scroller?.current;
		if (!history || !resume || !node) return;
		scrollToPosition(node, resume);
		automaticTop.current = node.scrollTop;
	}, [history, resume, scroller]);
	useEffect(() => {
		const node = scroller?.current;
		const session = readingSession();
		const controller = new AbortController();
		let pending: ReadingPosition | null = null;
		let timer: number | undefined;
		let touched = false;
		// Skip transient selections during fast keyboard navigation.
		const load = window.setTimeout(
			() => {
				void loadPosition(session, id, controller.signal)
					.then((current) => {
						if (!node || touched || controller.signal.aborted) return;
						// The other device may have moved on since the Inbox fetched history.
						const position = current ?? history?.position;
						if (!position || position.fraction < 0.02 || position.fraction >= 0.99) return;
						setResume(position);
						setResumed(!!history);
					})
					.catch(() => undefined);
			},
			history ? 0 : 350,
		);
		function flush() {
			clearTimeout(timer);
			if (!pending) return;
			const position = pending;
			pending = null;
			void savePosition(session, id, position).catch(() => undefined);
		}
		function scroll() {
			if (!node) return;
			const max = node.scrollHeight - node.clientHeight;
			if (max <= 0 || (node.scrollTop <= 0 && !touched)) return;
			touched = true;
			// An automatic jump is not new progress on this device.
			const auto = automaticTop.current;
			automaticTop.current = null;
			if (node.scrollTop === auto) return;
			clearTimeout(timer);
			pending = {
				fraction: Math.max(0, Math.min(1, node.scrollTop / max)),
				device: 'web',
				recordedAt: Date.now(),
			};
			timer = window.setTimeout(() => {
				if (pending) pending.paragraph = paragraphAtTop(node);
				flush();
			}, 900);
		}
		node?.addEventListener('scroll', scroll, { passive: true });
		window.addEventListener('pagehide', flush);
		return () => {
			clearTimeout(load);
			controller.abort();
			node?.removeEventListener('scroll', scroll);
			window.removeEventListener('pagehide', flush);
			flush();
		};
	}, [history, id, scroller]);
	if (!scroller || !resume) return null;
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
