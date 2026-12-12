import { describe, expect, it } from 'vitest';
import { getProviderFromUrl } from '../../src/utils/html-sanitizer.js';
import {
	extractArticleContentFromPage,
	extractExcerpt,
	extractHeroImage,
	extractMediaFromHtml,
	hasRichMedia,
	sanitizeHtml,
	stripHtml,
} from '../../src/utils/sanitizer.js';

describe('sanitizeHtml', () => {
	it('uses the linked original instead of a TechPowerUp feed thumbnail', () => {
		const result = sanitizeHtml(
			'<a href="https://www.techpowerup.com/img/7eH3cdYrzhdh93b2.jpg" target="_blank" data-width="1713" data-height="960"><img src="https://tpucdn.com/img/7eH3cdYrzhdh93b2_thm.jpg" width="232" height="130" alt="" /></a>',
		);

		expect(result).toContain('src="https://www.techpowerup.com/img/7eH3cdYrzhdh93b2.jpg"');
		expect(extractHeroImage(result)).toBe('https://www.techpowerup.com/img/7eH3cdYrzhdh93b2.jpg');
		expect(extractMediaFromHtml(result)[0]?.url).toBe(
			'https://www.techpowerup.com/img/7eH3cdYrzhdh93b2.jpg',
		);
	});

	it('removes thumbnail candidates and dimensions when selecting an original', () => {
		const result = sanitizeHtml(
			'<a href="/images/original.JPG?download=1"><img src="/thumb.jpg" srcset="/thumb.jpg 1x, /thumb-2x.jpg 2x" sizes="232px" width="232" height="130" alt="Laptops" onerror="alert(1)"></a>',
		);

		expect(result).toContain('src="/images/original.JPG?download=1"');
		expect(result).toContain('alt="Laptops"');
		for (const attribute of ['srcset=', 'sizes=', 'width=', 'height=', 'onerror=']) {
			expect(result).not.toContain(attribute);
		}
		expect(sanitizeHtml(result)).toBe(result);
	});

	it.each([
		'https://example.com/article',
		'https://example.com/article?image=original.jpg',
		'javascript:alert(1)//original.jpg',
		'data:image/png;base64,original.jpg',
		'ftp://example.com/original.jpg',
	])('keeps image sources when their link is not a safe direct image: %s', (href) => {
		const result = sanitizeHtml(`<a href="${href}"><img src="/thumb.jpg"></a>`);
		expect(result).toContain('src="/thumb.jpg"');
	});

	it('preserves picture sources instead of overriding responsive image selection', () => {
		const result = sanitizeHtml(
			'<a href="/original.jpg"><picture><source srcset="/wide.webp 1600w" type="image/webp"><img src="/fallback.jpg" srcset="/fallback.jpg 800w, /large.jpg 1600w"></picture></a>',
		);
		expect(result).toContain('srcset="/wide.webp 1600w"');
		expect(result).toContain('src="/fallback.jpg"');
		expect(result).toContain('srcset="/fallback.jpg 800w, /large.jpg 1600w"');
	});

	it('removes script tags', () => {
		const result = sanitizeHtml('<p>Hello</p><script>alert("xss")</script>');
		expect(result).not.toContain('script');
		expect(result).toContain('<p>Hello</p>');
	});

	it('coerces malformed object payloads into plain text instead of throwing', () => {
		const payload = Object.assign(Object.create(null), {
			summary: '<p>Hello</p>',
			trailing: '<script>alert(1)</script>',
		});

		const result = sanitizeHtml(payload);

		expect(result).toContain('<p>Hello</p>');
		expect(result).not.toContain('<script>');
	});

	it('removes event handlers', () => {
		const result = sanitizeHtml('<img src="test.jpg" onerror="alert(1)" />');
		expect(result).not.toContain('onerror');
	});

	it('preserves allowed tags', () => {
		const html =
			'<h1>Title</h1><p>Text with <strong>bold</strong></p><a href="http://example.com">link</a>';
		const result = sanitizeHtml(html);
		expect(result).toContain('<h1>');
		expect(result).toContain('<strong>');
		expect(result).toContain('href="http://example.com"');
	});

	it('preserves images with src', () => {
		const result = sanitizeHtml('<img src="https://example.com/img.jpg" alt="test" />');
		expect(result).toContain('src="https://example.com/img.jpg"');
	});

	it('removes iframe embeds from lookalike media hosts', () => {
		const result = sanitizeHtml(`
			<p>Before</p>
			<iframe src="https://notyoutube.com/watch?v=abc123"></iframe>
			<iframe src="https://evilplayer.vimeo.com/video/123"></iframe>
			<p>After</p>
		`);

		expect(result).toContain('<p>Before</p>');
		expect(result).toContain('<p>After</p>');
		expect(result).not.toContain('notyoutube.com');
		expect(result).not.toContain('evilplayer.vimeo.com');
		expect(result).not.toContain('<iframe');
	});

	it('blocks SVG/MathML mXSS, rawtext containers, obfuscated schemes, srcset, and dangerous styles', () => {
		const payloads = [
			'<svg/onload=alert(1)><desc><style><img src=x onerror=alert(1)></style></desc></svg>',
			'<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">',
			'<noscript><img src="x" onerror="alert(1)"></noscript>',
			'<template><script>alert(1)</script></template>',
			'<a href="java&#x09;script:alert(1)">click</a>',
			'<a href="&#x6a;&#x61;vascript:alert(1)">encoded</a>',
			'<img src="x.jpg" srcset="javascript:alert(1) 1x, https://example.com/ok.jpg 2x">',
			'<p style="background:url(javascript:alert(1))">safe text</p>',
			'<iframe src="https://www.youtube.com/embed/abc123"><img src=x onerror=alert(1)></iframe>',
		];

		for (const dirty of payloads) {
			const clean = sanitizeHtml(dirty);
			expect(clean).not.toMatch(
				/onerror|onload|javascript:|<script|<svg|<math|<noscript|<template/i,
			);
			expect(sanitizeHtml(clean)).toBe(clean);
		}

		const srcsetClean = sanitizeHtml(
			'<img src="x.jpg" srcset="javascript:alert(1) 1x, https://example.com/ok.jpg 2x">',
		);
		expect(srcsetClean).toContain('srcset="https://example.com/ok.jpg 2x"');
	});
});

describe('stripHtml', () => {
	it('strips all HTML tags', () => {
		expect(stripHtml('<p>Hello <b>World</b></p>')).toBe('Hello World');
	});

	it('handles null-prototype objects without throwing', () => {
		const payload = Object.assign(Object.create(null), {
			content: '<p>Hello <b>World</b></p>',
		});

		expect(stripHtml(payload)).toBe('Hello World');
	});

	it('drops script/style content and decodes common entities', () => {
		expect(
			stripHtml('<style>.x{color:red}</style><p>AT&amp;T&nbsp;News</p><script>alert(1)</script>'),
		).toBe('AT&T News');
	});
});

describe('extractExcerpt', () => {
	it('returns full text if under limit', () => {
		expect(extractExcerpt('Short text')).toBe('Short text');
	});

	it('truncates at word boundary', () => {
		const long = 'word '.repeat(100);
		const result = extractExcerpt(long, 50);
		expect(result.length).toBeLessThanOrEqual(54);
		expect(result.endsWith('...')).toBe(true);
	});
});

describe('extractHeroImage', () => {
	it('extracts first image src', () => {
		const html = '<p>Text</p><img src="https://example.com/hero.jpg" /><img src="second.jpg" />';
		expect(extractHeroImage(html)).toBe('https://example.com/hero.jpg');
	});

	it('extracts lazy image candidates before falling back to later images', () => {
		const html =
			'<p>Text</p><img data-lazy-src="https://cdn.example.com/lazy.jpg" /><img src="https://example.com/fallback.jpg" />';

		expect(extractHeroImage(html)).toBe('https://cdn.example.com/lazy.jpg');
	});

	it('uses the first safe srcset candidate when src is missing', () => {
		const html =
			'<img srcset="https://cdn.example.com/small.jpg 480w, https://cdn.example.com/large.jpg 960w" />';

		expect(extractHeroImage(html)).toBe('https://cdn.example.com/small.jpg');
	});

	it('skips video loader placeholders and unsafe image URLs', () => {
		const html = `
			<img src="https://example.com/wp-content/plugins/load-video-on-click/assets/img/ajax-loader.gif" />
			<img src="javascript:alert(1)" />
			<img src="data:image/svg+xml;base64,PHN2Zy8+" />
			<img src="https://example.com/real.jpg" />
		`;

		expect(extractHeroImage(html)).toBe('https://example.com/real.jpg');
	});

	it('returns null when no image', () => {
		expect(extractHeroImage('<p>No images</p>')).toBeNull();
	});
});

describe('extractMediaFromHtml', () => {
	it('extracts images', () => {
		const html = '<img src="img1.jpg" width="800" height="600" />';
		const media = extractMediaFromHtml(html);
		expect(media).toHaveLength(1);
		expect(media[0]!.type).toBe('image');
		expect(media[0]!.url).toBe('img1.jpg');
		expect(media[0]!.width).toBe(800);
	});

	it('extracts YouTube embeds', () => {
		const html = '<iframe src="https://www.youtube.com/embed/abc123"></iframe>';
		const media = extractMediaFromHtml(html);
		expect(media).toHaveLength(1);
		expect(media[0]!.type).toBe('embed');
		expect(media[0]!.provider).toBe('youtube');
		expect(media[0]!.embedUrl).toBe('https://www.youtube.com/embed/abc123');
	});

	it('normalizes VideoPress watch URLs into embed URLs', () => {
		const html =
			'<iframe width="560" height="996" src="https://videopress.com/v/bskzi1r2?autoplay=1&loop=1"></iframe>';
		const media = extractMediaFromHtml(html);
		expect(media).toHaveLength(1);
		expect(media[0]!.type).toBe('embed');
		expect(media[0]!.provider).toBe('videopress');
		expect(media[0]!.embedUrl).toBe('https://videopress.com/embed/bskzi1r2');
		expect(media[0]!.width).toBe(560);
		expect(media[0]!.height).toBe(996);
	});

	it('recognizes platform twitter embeds', () => {
		const html =
			'<iframe src="https://platform.twitter.com/embed/Tweet.html?id=2057476717095113156"></iframe>';
		const media = extractMediaFromHtml(html);
		expect(media).toHaveLength(1);
		expect(media[0]!.type).toBe('embed');
		expect(media[0]!.provider).toBe('x');
		expect(media[0]!.embedUrl).toBe(
			'https://platform.twitter.com/embed/Tweet.html?id=2057476717095113156',
		);
	});

	it('does not treat ordinary article links as embeds', () => {
		const html = '<p><a href="https://www.ahnegao.com.br/2026/05/post.html">Leia mais</a></p>';
		const media = extractMediaFromHtml(html);
		expect(media).toHaveLength(0);
	});

	it('does not treat lookalike media domains as embeds', () => {
		const html = `
			<iframe src="https://notyoutube.com/watch?v=abc123"></iframe>
			<iframe src="https://evilplayer.vimeo.com/video/123"></iframe>
			<a href="https://notstreamable.com/e/xyz123">Video</a>
		`;

		expect(extractMediaFromHtml(html)).toHaveLength(0);
	});

	it('skips unsafe extracted image and video URLs', () => {
		const html = `
			<img src="data:image/svg+xml;base64,PHN2Zy8+" />
			<img src="javascript:alert(1)" />
			<img src="/wp-content/plugins/load-video-on-click/assets/img/ajax-loader.gif" />
			<video src="javascript:alert(1)" width="1280" height="720"></video>
			<video src="https://cdn.example.com/video.mp4" width="1280" height="720"></video>
		`;

		const media = extractMediaFromHtml(html);

		expect(media).toHaveLength(1);
		expect(media[0]).toMatchObject({
			type: 'video',
			url: 'https://cdn.example.com/video.mp4',
			width: 1280,
			height: 720,
		});
	});

	it('normalizes protocol-relative extracted media URLs', () => {
		const html = '<video src="//videos.files.wordpress.com/path/video.mp4"></video>';
		const media = extractMediaFromHtml(html);

		expect(media).toHaveLength(1);
		expect(media[0]).toMatchObject({
			type: 'video',
			provider: 'videopress',
			url: 'https://videos.files.wordpress.com/path/video.mp4',
			embedUrl: 'https://videos.files.wordpress.com/path/video.mp4',
		});
	});

	it('extracts youtube-nocookie and video.wordpress.com embeds', () => {
		const html = `
			<iframe src="https://www.youtube-nocookie.com/embed/abc123"></iframe>
			<iframe src="https://video.wordpress.com/embed/AbC123"></iframe>
		`;
		const media = extractMediaFromHtml(html);

		expect(media).toHaveLength(2);
		expect(media[0]).toMatchObject({
			type: 'embed',
			provider: 'youtube',
			embedUrl: 'https://www.youtube-nocookie.com/embed/abc123',
		});
		expect(media[1]).toMatchObject({
			type: 'embed',
			provider: 'videopress',
			embedUrl: 'https://videopress.com/embed/AbC123',
		});
	});
});

describe('hasRichMedia', () => {
	it('detects standard media tags and lazy embed placeholders', () => {
		expect(hasRichMedia('<p><img src="https://example.com/a.jpg" /></p>')).toBe(true);
		expect(
			hasRichMedia(
				'<div class="rll-youtube-player" data-src="https://www.youtube.com/embed/abc"></div>',
			),
		).toBe(true);
		expect(
			hasRichMedia(
				'<div class="rll-vimeo-player" data-src="https://player.vimeo.com/video/123"></div>',
			),
		).toBe(true);
		expect(hasRichMedia('<audio src="https://cdn.example.com/story.mp3"></audio>')).toBe(true);
		expect(hasRichMedia('<p>Only text</p>')).toBe(false);
	});

	it('does not treat the video loader spinner as real media', () => {
		expect(
			hasRichMedia(
				'<p><img src="/wp-content/plugins/load-video-on-click/assets/img/ajax-loader.gif" /></p>',
			),
		).toBe(false);
	});

	it('does not treat inert or unsafe media tags as rich media', () => {
		expect(hasRichMedia('<p><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" /></p>')).toBe(
			false,
		);
		expect(hasRichMedia('<p><img src="javascript:alert(1)" /></p>')).toBe(false);
		expect(hasRichMedia('<p><img alt="lazy image without source" /></p>')).toBe(false);
		expect(hasRichMedia('<video src="javascript:alert(1)"></video>')).toBe(false);
		expect(hasRichMedia('<audio src="javascript:alert(1)"></audio>')).toBe(false);
		expect(hasRichMedia('<div class="rll-youtube-player"></div>')).toBe(false);
		expect(hasRichMedia('<div data-video-url="javascript:alert(1)"></div>')).toBe(false);
	});
});

describe('extractArticleContentFromPage', () => {
	it('replaces lazy loader placeholders and provider links with embeds', () => {
		const html = `
			<!doctype html>
			<html>
				<body>
					<article>
						<div class="entry-content">
							<img src="/wp-content/plugins/load-video-on-click/assets/img/ajax-loader.gif" />
							<p><a href="https://streamable.com/e/xyz123">Watch video</a></p>
						</div>
					</article>
				</body>
			</html>
		`;

		const result = extractArticleContentFromPage(html);

		expect(result).toContain('iframe');
		expect(result).toContain('https://streamable.com/e/xyz123');
		expect(result).not.toContain('ajax-loader.gif');
	});

	it('matches only recognized provider hosts when classifying links and loader placeholders', () => {
		expect(getProviderFromUrl('https://WWW.X.com./post')).toBe('x');
		expect(getProviderFromUrl('https://box.com/')).toBe('box.com');
		const html = `<article><div class="entry-content">
			<p><img src="/wp-content/plugins/load-video-on-click/assets/img/ajax-loader.gif">
			<a href="https://notstreamable.com/?from=videopress.com">Unrelated link</a></p>
			<p>Story text</p>
		</div></article>`;
		expect(extractArticleContentFromPage(html)).toBe('<p>Story text</p>');
	});

	it('removes orphaned video loader placeholders when no playable media survives', () => {
		const html = `
			<!doctype html>
			<html>
				<body>
					<article>
						<div class="entry-content">
							<p><img src="/wp-content/plugins/load-video-on-click/assets/img/ajax-loader.gif" /></p>
							<p>Fallback text after the missing embed.</p>
						</div>
					</article>
				</body>
			</html>
		`;

		const result = extractArticleContentFromPage(html);

		expect(result).not.toContain('ajax-loader.gif');
		expect(result).toContain('Fallback text after the missing embed.');
	});

	it('removes non-embed article iframes while preserving the rest of the article body', () => {
		const html = `
			<!doctype html>
			<html>
				<body>
					<article>
						<div class="entry-content">
							<p>Intro</p>
							<iframe src="https://www.androidauthority.com/youtubes-recommendations-feel-worse-in-2026-but-these-5-simple-tricks-fixed-mine-3747747/"></iframe>
							<p>Outro</p>
						</div>
					</article>
				</body>
			</html>
		`;

		const result = extractArticleContentFromPage(html);
		const media = extractMediaFromHtml(result);

		expect(result).toContain('<p>Intro</p>');
		expect(result).toContain('<p>Outro</p>');
		expect(result).not.toContain('androidauthority.com');
		expect(result).not.toContain('<iframe');
		expect(media).toHaveLength(0);
	});

	it('does not promote lookalike provider links into article embeds', () => {
		const html = `
			<!doctype html>
			<html>
				<body>
					<article>
						<div class="entry-content">
							<p><a href="https://notyoutube.com/watch?v=abc123">Watch video</a></p>
							<p><a href="https://evilplayer.vimeo.com/video/123">Watch video</a></p>
						</div>
					</article>
				</body>
			</html>
		`;

		const result = extractArticleContentFromPage(html);

		expect(result).toContain('notyoutube.com');
		expect(result).toContain('evilplayer.vimeo.com');
		expect(result).not.toContain('<iframe');
		expect(extractMediaFromHtml(result)).toHaveLength(0);
	});

	it('extracts article body and normalizes lazy media', () => {
		const html = `
			<!doctype html>
			<html>
				<body>
					<article>
						<div class="entry-content">
							<p>Intro</p>
							<div class="rll-youtube-player" data-src="https://www.youtube.com/embed/abc123" data-alt="clip"></div>
							<img data-lazy-src="https://cdn.example.com/image.jpg" alt="lazy" />
							<script>alert('xss')</script>
						</div>
					</article>
				</body>
			</html>
		`;

		const result = extractArticleContentFromPage(html);

		expect(result).toContain('<p>Intro</p>');
		expect(result).toContain('iframe');
		expect(result).toContain('src="https://www.youtube.com/embed/abc123"');
		expect(result).toContain('src="https://cdn.example.com/image.jpg"');
		expect(result).not.toContain('<script>');
	});

	it('removes social widgets, noscript duplicates, and comments chrome', () => {
		const html = `
			<!doctype html>
			<html>
				<body>
					<article>
						<div class="entry-content">
							<p>Lead paragraph</p>
							<div class="rll-youtube-player" data-src="https://www.youtube.com/embed/abc123"></div>
							<noscript><iframe src="https://www.youtube.com/embed/abc123"></iframe></noscript>
							<div class="post-media-buttons">
								<a href="https://twitter.com/share">Tweet</a>
							</div>
							<div id="comments">Comments</div>
						</div>
					</article>
				</body>
			</html>
		`;

		const result = extractArticleContentFromPage(html);

		expect(result).toContain('Lead paragraph');
		expect(result).toContain('https://www.youtube.com/embed/abc123');
		expect(result).not.toContain('<noscript>');
		expect(result).not.toContain('Tweet');
		expect(result).not.toContain('Comments');
	});

	it('extracts VideoPress embeds hidden behind click-to-load widgets', () => {
		const html = `
			<!doctype html>
			<html>
				<body>
					<article>
						<div class="entry-content">
							<div class="eosb_video_widget">
								<div class="eosb_wrapper">
									<div class="eosb_video_wrapper">
										<img src="https://example.com/wp-content/plugins/load-video-on-click/assets/img/ajax-loader.gif" />
										<div id="eos-video-test-iframe"></div>
										<script>
											const i = document.createElement('iframe');
											i.src = 'https://videopress.com/v/bskzi1r2?autoplay=1&loop=1&muted=1';
										</script>
									</div>
								</div>
							</div>
						</div>
					</article>
				</body>
			</html>
		`;

		const result = extractArticleContentFromPage(html);
		const media = extractMediaFromHtml(result);

		expect(result).toContain('https://videopress.com/embed/bskzi1r2');
		expect(result).not.toContain('ajax-loader.gif');
		expect(media).toHaveLength(1);
		expect(media[0]!.provider).toBe('videopress');
		expect(media[0]!.embedUrl).toBe('https://videopress.com/embed/bskzi1r2');
	});

	it('preserves lazy data-src images, promotes X/Twitter status links, strips chrome variants, and prunes empty wrappers', () => {
		const html = `
			<!doctype html>
			<html>
				<body>
					<article>
						<div class="post-content">
							<p>Opening sentence.</p>
							<img data-src="https://cdn.example.com/photo.jpg" alt="photo" />
							<p><a href="https://x.com/user/status/1234567890">Post</a></p>
							<div class="code-block-2">Ad slot</div>
							<div class="my-social-share-bar">Share</div>
							<section id="post-comments-wrap">Replies</section>
							<div><p>   </p></div>
						</div>
					</article>
				</body>
			</html>
		`;

		const result = extractArticleContentFromPage(html);

		expect(result).toContain('Opening sentence.');
		expect(result).toContain(
			'<img data-src="https://cdn.example.com/photo.jpg" alt="photo" src="https://cdn.example.com/photo.jpg">',
		);
		expect(result).toContain(
			'<blockquote class="twitter-tweet"><a href="https://x.com/user/status/1234567890">https://x.com/user/status/1234567890</a></blockquote>',
		);
		expect(result).not.toContain('Ad slot');
		expect(result).not.toContain('Share');
		expect(result).not.toContain('Replies');
		expect(result).not.toContain('<div><p>');
	});
});
