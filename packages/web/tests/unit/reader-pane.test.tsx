import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReaderPane } from '../../src/components/articles/reader-pane';

const articleWithEmbeddedHtml = {
	id: 'article-1',
	canonicalUrl: 'https://example.com/post-1',
	title: 'Post 1',
	author: 'Author',
	publishedAt: '2026-05-22T23:00:00.000Z',
	feedTitle: 'Feed',
	feedFaviconUrl: null,
	isRead: false,
	isEnriched: true,
	contentStatus: 'full_ready',
	excerpt: 'Excerpt',
	contentHtml:
		'<p>Body</p><img src="https://example.com/image-1.jpg" alt="Inline image" /><iframe class="embedded-media embedded-media--videopress" width="560" height="996" src="https://videopress.com/embed/PDGidPsP"></iframe>',
	contentText: 'Body',
	media: [
		{
			id: 'media-image',
			articleId: 'article-1',
			type: 'image',
			provider: 'other',
			url: 'https://example.com/image-1.jpg',
			embedUrl: null,
			width: null,
			height: null,
			position: 0,
		},
		{
			id: 'media-embed',
			articleId: 'article-1',
			type: 'embed',
			provider: 'videopress',
			url: 'https://videopress.com/v/PDGidPsP?autoplay=1',
			embedUrl: 'https://videopress.com/embed/PDGidPsP',
			width: null,
			height: null,
			position: 1,
		},
	],
};

const queryClient = {};
const markReadMutate = vi.fn();
const enrichMutate = vi.fn();
const updatePrefsMutate = vi.fn();
let autoMarkReadMode = 'on_navigate';
let currentArticle: typeof articleWithEmbeddedHtml | undefined = articleWithEmbeddedHtml;
let articleIsLoading = false;
let articleIsError = false;
const refetchArticle = vi.fn();
const setSavedMutate = vi.fn();
const trackArticleCompletion = vi.fn();
const router = { history: { back: vi.fn() }, navigate: vi.fn() };

vi.mock('../../src/routes/history-router', () => ({
	useRouter: () => router,
}));

vi.mock('../../src/hooks/queries', () => ({
	useQueryClient: () => queryClient,
	useArticle: () => ({
		data: currentArticle,
		isLoading: articleIsLoading,
		isError: articleIsError,
		isFetching: false,
		refetch: refetchArticle,
	}),
	useMarkRead: () => ({ mutate: markReadMutate }),
	useEnrichArticle: () => ({ mutate: enrichMutate, isPending: false }),
	usePreferences: () => ({ data: { autoMarkReadMode, fontFamily: 'Inter', textSize: 16 } }),
	useUpdatePreferences: () => ({ mutate: updatePrefsMutate, isPending: false }),
	useSetArticleSaved: () => ({ mutate: setSavedMutate, isPending: false }),
}));

vi.mock('../../src/providers/auth', () => ({
	useAuth: () => ({ isOffline: false }),
}));

vi.mock('../../src/lib/product-analytics', () => ({
	trackArticleCompletion: (...args: unknown[]) => trackArticleCompletion(...args),
}));

describe('ReaderPane', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		autoMarkReadMode = 'on_navigate';
		currentArticle = articleWithEmbeddedHtml;
		articleIsLoading = false;
		articleIsError = false;
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('renders the title once when cached KDE content includes the publisher heading', () => {
		const title = 'This Week in Plasma: Widgets Widgets Widgets';
		currentArticle = {
			...articleWithEmbeddedHtml,
			title,
			contentHtml: `<div class="jumbotron"><div class="content-width"><h1 class="page-header">${title}</h1><p class="meta">Saturday, 7 November 2026 | Nate Graham and John Veness</p></div></div><div class="content-width"><p>Welcome to a new issue of <em>This Week in Plasma!</em></p><h2>Notable new features</h2><img src="https://blogs.kde.org/example.webp" alt="Plasma desktop" /></div>`,
		};

		const { getAllByRole, getByRole, getByText } = render(<ReaderPane articleId="article-1" />);

		expect(getAllByRole('heading', { name: title })).toHaveLength(1);
		expect(getByRole('heading', { name: 'Notable new features' })).toBeTruthy();
		expect(getByText(/Welcome to a new issue/)).toBeTruthy();
		expect(getByRole('img', { name: 'Plasma desktop' })).toBeTruthy();
	});

	it('keeps inline images in article content and renders only embedded media in the lower panel', () => {
		render(<ReaderPane articleId="article-1" />);

		const mediaPanel = document.querySelector('.surface-card.motion-enter.mt-6.space-y-4');
		expect(mediaPanel).toBeTruthy();
		expect(document.querySelectorAll('.reader-content img')).toHaveLength(1);
		expect(document.querySelectorAll('.reader-content iframe')).toHaveLength(0);
		expect(mediaPanel?.querySelectorAll('iframe')).toHaveLength(1);
		expect(mediaPanel?.querySelectorAll('img')).toHaveLength(0);
	});

	it('hardens external media iframes in the lower panel', () => {
		render(<ReaderPane articleId="article-1" />);

		const iframe = document.querySelector<HTMLIFrameElement>('.surface-card iframe');
		expect(iframe?.getAttribute('loading')).toBe('lazy');
		expect(iframe?.getAttribute('referrerpolicy')).toBe('strict-origin-when-cross-origin');
		expect(iframe?.getAttribute('sandbox')).toBe(
			'allow-scripts allow-same-origin allow-presentation allow-popups',
		);
	});

	it('constrains X embeds by URL when legacy media has a stale provider', () => {
		currentArticle = {
			...articleWithEmbeddedHtml,
			contentHtml: '<p>Body</p>',
			media: [
				{
					id: 'media-x',
					articleId: 'article-1',
					type: 'embed',
					provider: 'unknown',
					url: 'https://platform.twitter.com/embed/Tweet.html?id=2057476717095113156',
					embedUrl: 'https://platform.twitter.com/embed/Tweet.html?id=2057476717095113156',
					width: null,
					height: null,
					position: 0,
				},
			],
		};

		render(<ReaderPane articleId="article-1" />);

		const iframe = document.querySelector<HTMLIFrameElement>('iframe[src*="platform.twitter.com"]');
		const wrapperClasses = iframe?.parentElement?.classList;
		expect(wrapperClasses?.contains('mx-auto')).toBe(true);
		expect(wrapperClasses?.contains('w-full')).toBe(true);
		expect(wrapperClasses?.contains('max-w-[560px]')).toBe(true);
		expect(wrapperClasses?.contains('dark:bg-black')).toBe(true);
	});

	it('renders direct video media with a video player instead of an iframe', () => {
		currentArticle = {
			...articleWithEmbeddedHtml,
			contentHtml: '<p>Body</p>',
			media: [
				{
					id: 'media-video',
					articleId: 'article-1',
					type: 'video',
					provider: 'unknown',
					url: 'https://cdn.example.com/video.mp4',
					embedUrl: null,
					width: null,
					height: null,
					position: 0,
				},
			],
		};

		render(<ReaderPane articleId="article-1" />);

		const mediaPanel = document.querySelector('.surface-card.motion-enter.mt-6.space-y-4');
		const video = mediaPanel?.querySelector('video');
		expect(video).toBeTruthy();
		expect(video?.getAttribute('src')).toBe('https://cdn.example.com/video.mp4');
		expect(video?.hasAttribute('controls')).toBe(true);
		expect(video?.getAttribute('preload')).toBe('metadata');
		expect(mediaPanel?.querySelectorAll('iframe')).toHaveLength(0);
	});

	it('does not start the timer on a feed preview or count time in a hidden tab', () => {
		vi.useFakeTimers();
		vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(600);
		vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(600);
		const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
		currentArticle = {
			...articleWithEmbeddedHtml,
			contentHtml: '<p>Preview</p>',
			media: [],
			contentStatus: 'feed_ready',
		};
		const { rerender } = render(<ReaderPane articleId="article-1" />);
		act(() => vi.advanceTimersByTime(6_000));
		expect(markReadMutate).not.toHaveBeenCalled();
		currentArticle = {
			...currentArticle,
			contentStatus: 'full_ready',
			contentHtml: '<p>Full text</p>',
		};
		rerender(<ReaderPane articleId="article-1" articles={[]} />);
		act(() => vi.advanceTimersByTime(4_000));
		hidden.mockReturnValue(true);
		fireEvent(document, new Event('visibilitychange'));
		act(() => vi.advanceTimersByTime(6_000));
		expect(markReadMutate).not.toHaveBeenCalled();
		hidden.mockReturnValue(false);
		fireEvent(document, new Event('visibilitychange'));
		act(() => vi.advanceTimersByTime(5_000));
		expect(markReadMutate).toHaveBeenCalledOnce();
	});

	it('saves the selected article from the reader toolbar', () => {
		const { getByRole } = render(<ReaderPane articleId="article-1" />);

		fireEvent.click(getByRole('button', { name: 'Save' }));

		expect(setSavedMutate).toHaveBeenCalledWith({ articleId: 'article-1', saved: true });
	});

	it.each(['on_open', 'on_navigate', 'disabled'])(
		'waits for five continuous seconds of fitting content in %s mode',
		(mode) => {
			vi.useFakeTimers();
			autoMarkReadMode = mode;
			vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(600);
			vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(600);
			currentArticle = { ...articleWithEmbeddedHtml, contentHtml: '<p>Body</p>', media: [] };
			const { rerender } = render(<ReaderPane articleId="article-1" />);
			act(() => vi.advanceTimersByTime(4_999));
			rerender(<ReaderPane articleId={null} />);
			rerender(<ReaderPane articleId="article-1" />);
			act(() => vi.advanceTimersByTime(4_999));
			expect(markReadMutate).not.toHaveBeenCalled();
			act(() => vi.advanceTimersByTime(1));
			if (mode === 'disabled') {
				expect(markReadMutate).not.toHaveBeenCalled();
			} else {
				expect(markReadMutate).toHaveBeenCalledExactlyOnceWith({
					articleId: 'article-1',
					read: true,
					source: 'auto_open',
				});
			}
		},
	);

	it.each(['feed_ready', 'enrichment_pending'])(
		'requests canonical enrichment for selected %s content',
		(contentStatus) => {
			vi.useFakeTimers();
			currentArticle = {
				...articleWithEmbeddedHtml,
				isEnriched: false,
				contentStatus,
				contentHtml: '<p>Text-only feed content</p>',
				media: [],
			};

			render(<ReaderPane articleId="article-1" />);

			act(() => vi.advanceTimersByTime(300));
			expect(enrichMutate).toHaveBeenCalledWith('article-1', expect.any(Object));
		},
	);

	it('does not immediately retry failed enrichment for the same selection', () => {
		vi.useFakeTimers();
		currentArticle = {
			...articleWithEmbeddedHtml,
			isEnriched: false,
			contentStatus: 'enrichment_pending',
		};
		const { rerender } = render(<ReaderPane articleId="article-1" />);
		act(() => vi.advanceTimersByTime(300));
		expect(enrichMutate).toHaveBeenCalledOnce();
		const options = enrichMutate.mock.calls[0]?.[1] as { onError?: () => void } | undefined;

		options?.onError?.();
		rerender(<ReaderPane articleId="article-1" />);

		expect(enrichMutate).toHaveBeenCalledOnce();
	});

	it('enriches only the article that remains selected during rapid navigation', () => {
		vi.useFakeTimers();
		currentArticle = {
			...articleWithEmbeddedHtml,
			isEnriched: false,
			contentStatus: 'enrichment_pending',
		};
		const { rerender } = render(<ReaderPane articleId="article-1" />);

		currentArticle = {
			...currentArticle,
			id: 'article-2',
			canonicalUrl: 'https://example.com/post-2',
		};
		rerender(<ReaderPane articleId="article-2" />);

		act(() => vi.advanceTimersByTime(300));
		expect(enrichMutate).toHaveBeenCalledWith('article-2', expect.any(Object));
		expect(enrichMutate).not.toHaveBeenCalledWith('article-1', expect.any(Object));
	});

	it('shows a retry action for transient article failures', () => {
		articleIsError = true;
		currentArticle = undefined;
		const { getByText } = render(<ReaderPane articleId="article-1" />);

		fireEvent.click(getByText('Retry'));

		expect(refetchArticle).toHaveBeenCalledOnce();
	});

	it.each([
		['loading', 'Loading article...'],
		['error', 'Could not load this article'],
		['missing', 'Article not found'],
	])('keeps back navigation available when the article is %s', (state, message) => {
		currentArticle = undefined;
		articleIsLoading = state === 'loading';
		articleIsError = state === 'error';
		vi.spyOn(window.history, 'length', 'get').mockReturnValue(2);
		const { getByRole, getByText } = render(<ReaderPane articleId="article-1" />);

		expect(getByText(message)).toBeTruthy();
		fireEvent.click(getByRole('button', { name: 'Back to article list' }));

		expect(router.history.back).toHaveBeenCalledOnce();
	});

	it('returns to the article list when a failed deep link has no previous history entry', () => {
		currentArticle = undefined;
		articleIsError = true;
		vi.spyOn(window.history, 'length', 'get').mockReturnValue(1);
		const { getByRole } = render(<ReaderPane articleId="article-1" />);

		fireEvent.click(getByRole('button', { name: 'Back to article list' }));

		expect(router.navigate).toHaveBeenCalledWith({ to: '/' });
		expect(router.history.back).not.toHaveBeenCalled();
	});

	it('updates scroll progress through a scheduled DOM write', () => {
		const animation = { callback: undefined as FrameRequestCallback | undefined };
		const requestAnimationFrame = vi
			.spyOn(window, 'requestAnimationFrame')
			.mockImplementation((callback) => {
				animation.callback = callback;
				return 1;
			});
		const cancelAnimationFrame = vi
			.spyOn(window, 'cancelAnimationFrame')
			.mockImplementation(() => {});

		const { unmount } = render(<ReaderPane articleId="article-1" />);
		const progress = document.querySelector<HTMLElement>('.reader-scroll-progress');
		expect(progress).toBeTruthy();
		const scroller = progress?.parentElement as HTMLElement;
		Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 });
		Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 500 });
		Object.defineProperty(scroller, 'scrollTop', { configurable: true, value: 250 });

		fireEvent.scroll(scroller);
		expect(progress?.style.transform).toBe('scaleX(0)');

		if (!animation.callback) {
			throw new Error('Expected scroll progress to schedule an animation frame');
		}
		animation.callback(0);
		expect(progress?.style.transform).toBe('scaleX(0.5)');

		unmount();
		expect(cancelAnimationFrame).not.toHaveBeenCalled();
		requestAnimationFrame.mockRestore();
		cancelAnimationFrame.mockRestore();
	});

	it('records completion after the five-second floor for a fully viewed short article', () => {
		vi.useFakeTimers();
		render(<ReaderPane articleId="article-1" />);

		act(() => vi.advanceTimersByTime(4_999));
		expect(trackArticleCompletion).not.toHaveBeenCalled();
		act(() => vi.advanceTimersByTime(1));
		expect(trackArticleCompletion).toHaveBeenCalledOnce();
		expect(trackArticleCompletion).toHaveBeenCalledWith('article-1');
	});

	it('resets scroll position and progress when the selected article changes', () => {
		const { rerender } = render(<ReaderPane articleId="article-1" />);
		const progress = document.querySelector<HTMLElement>('.reader-scroll-progress');
		expect(progress).toBeTruthy();
		const scroller = progress?.parentElement as HTMLElement;
		Object.defineProperty(scroller, 'scrollTop', {
			configurable: true,
			writable: true,
			value: 320,
		});
		progress!.style.transform = 'scaleX(0.7)';

		currentArticle = {
			...articleWithEmbeddedHtml,
			id: 'article-2',
			title: 'Post 2',
		};
		rerender(<ReaderPane articleId="article-2" />);

		expect(scroller.scrollTop).toBe(0);
		expect(progress?.style.transform).toBe('scaleX(0)');
	});

	it('resizes only Twitter iframes inside the reader pane', () => {
		const { container } = render(<ReaderPane articleId="article-1" />);
		const readerRoot = container.firstElementChild as HTMLElement;
		const twitterIframe = document.createElement('iframe');
		twitterIframe.src = 'https://platform.twitter.com/embed/Tweet.html?id=123';
		readerRoot.appendChild(twitterIframe);
		const outsideIframe = document.createElement('iframe');
		outsideIframe.src = 'https://platform.twitter.com/embed/Tweet.html?id=123';
		document.body.appendChild(outsideIframe);

		window.dispatchEvent(
			new MessageEvent('message', {
				origin: 'https://platform.twitter.com',
				data: {
					'twttr.embed': {
						method: 'twttr.private.resize',
						params: [{ height: 420, data: { tweet_id: '123' } }],
					},
				},
			}),
		);

		expect(twitterIframe.style.height).toBe('420px');
		expect(outsideIframe.style.height).toBe('');
		outsideIframe.remove();
	});

	it('displays reading time, opens image lightbox on click, and updates typography inline', () => {
		currentArticle = {
			...articleWithEmbeddedHtml,
			contentText: Array.from({ length: 440 }, () => 'word').join(' '),
		};

		const { getAllByText, getByRole, queryByRole } = render(<ReaderPane articleId="article-1" />);

		expect(getAllByText('2 min read').length).toBeGreaterThanOrEqual(1);

		const inlineImage = document.querySelector<HTMLImageElement>('.reader-content img');
		expect(inlineImage).toBeTruthy();
		fireEvent.click(inlineImage!);
		expect(getByRole('dialog', { name: 'Inline image' })).toBeTruthy();
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(queryByRole('dialog', { name: 'Inline image' })).toBeNull();

		fireEvent.click(getByRole('button', { name: /Reader typography/ }));
		fireEvent.click(getByRole('button', { name: 'Increase text size' }));
		expect(updatePrefsMutate).toHaveBeenCalledWith({ textSize: 17 });
		fireEvent.change(getByRole('combobox', { name: 'Reader font family' }), {
			target: { value: 'Georgia' },
		});
		expect(updatePrefsMutate).toHaveBeenCalledWith({ fontFamily: 'Georgia' });
	});

	it('drops unsafe canonical links and unapproved embed media URLs', () => {
		currentArticle = {
			...articleWithEmbeddedHtml,
			canonicalUrl: 'javascript:alert(1)',
			contentHtml: '<p>Safe body</p>',
			media: [
				{
					id: 'media-evil',
					articleId: 'article-1',
					type: 'embed',
					provider: 'other',
					url: 'https://evil.example/embed',
					embedUrl: 'https://evil.example/embed',
					width: null,
					height: null,
					position: 0,
				},
			],
		};

		const { queryByRole } = render(<ReaderPane articleId="article-1" />);

		expect(queryByRole('link', { name: 'Post 1' })).toBeNull();
		expect(queryByRole('link', { name: 'Original' })).toBeNull();
		expect(document.querySelectorAll('iframe')).toHaveLength(0);
	});

	it('clamps Twitter embed resize messages and exposes a focusable reader scroller', () => {
		currentArticle = {
			...articleWithEmbeddedHtml,
			contentHtml: '<p>Body</p>',
			media: [
				{
					id: 'media-tweet',
					articleId: 'article-1',
					type: 'embed',
					provider: 'x',
					url: 'https://platform.twitter.com/embed/Tweet.html?id=123456',
					embedUrl: 'https://platform.twitter.com/embed/Tweet.html?id=123456',
					width: null,
					height: null,
					position: 0,
				},
			],
		};
		const focusTargetRef = { current: null as HTMLDivElement | null };

		render(<ReaderPane articleId="article-1" focusTargetRef={focusTargetRef} />);

		expect(focusTargetRef.current).toBeInstanceOf(HTMLDivElement);
		expect(focusTargetRef.current?.tabIndex).toBe(-1);

		const iframe = document.querySelector<HTMLIFrameElement>('iframe');
		expect(iframe).toBeTruthy();

		window.dispatchEvent(
			new MessageEvent('message', {
				origin: 'https://platform.twitter.com',
				data: {
					'twttr.embed': { method: 'twttr.private.resize', params: [{ height: Number.NaN }] },
				},
			}),
		);
		expect(iframe?.style.height).toBe('');

		window.dispatchEvent(
			new MessageEvent('message', {
				origin: 'https://platform.twitter.com',
				data: {
					'twttr.embed': {
						method: 'twttr.private.resize',
						params: [{ height: 500, data: { tweet_id: '999999' } }],
					},
				},
			}),
		);
		expect(iframe?.style.height).toBe('');

		window.dispatchEvent(
			new MessageEvent('message', {
				origin: 'https://platform.twitter.com',
				data: {
					'twttr.embed': {
						method: 'twttr.private.resize',
						params: [{ height: 99999, data: { tweet_id: '123456' } }],
					},
				},
			}),
		);
		expect(iframe?.style.height).toBe('4000px');

		window.dispatchEvent(
			new MessageEvent('message', {
				origin: 'https://platform.twitter.com',
				data: {
					'twttr.embed': {
						method: 'twttr.private.resize',
						params: [{ height: 10, data: { tweet_id: '123456' } }],
					},
				},
			}),
		);
		expect(iframe?.style.height).toBe('120px');
	});

	it('renders canonical links safely without relying on URL.parse', () => {
		const originalParse = URL.parse;
		Object.defineProperty(URL, 'parse', { value: undefined, configurable: true });
		try {
			currentArticle = {
				...articleWithEmbeddedHtml,
				canonicalUrl: 'https://example.com/post-1',
				contentHtml: '<p>Body</p>',
				media: [],
			};
			const { getByRole } = render(<ReaderPane articleId="article-1" />);
			expect(getByRole('link', { name: 'Post 1' }).getAttribute('href')).toBe(
				'https://example.com/post-1',
			);
		} finally {
			Object.defineProperty(URL, 'parse', { value: originalParse, configurable: true });
		}
	});
});
