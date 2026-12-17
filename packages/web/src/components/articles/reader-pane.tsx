import { defaultReadingSettings } from '@self-feed/shared';
import { ArrowLeft, ArrowRight, RefreshCw } from 'lucide-react';
import type { MouseEvent, RefObject } from 'react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
	useArticle,
	useMarkRead,
	usePreferences,
	useSetArticleSaved,
	useUpdatePreferences,
} from '@/hooks/queries';
import { registerArticleHtmlPrewarmer } from '@/hooks/queries/article-hooks';
import { recordArticleOpen } from '@/lib/offline-opens';
import { normalizeAutoMarkReadPreference } from '@/lib/preferences';
import { trackArticleCompletion } from '@/lib/product-analytics';
import { sanitizeArticleHtml } from '@/lib/sanitize-article';
import { formatRelativeTime, toSafeExternalUrl } from '@/lib/utils';
import { useAuth } from '@/providers/auth';
import { useRouter } from '@/routes/history-router';
import { FeedMode } from './feed-mode';
import { OfflineTextStatus } from './offline-text-status';
import { ReaderCompactActions, ReaderPrimaryActions } from './reader-actions';
import {
	estimateReadingMinutes,
	MetadataLine,
	QueueButton,
	ReaderContentBody,
	ReaderHeading,
	ReaderImageLightbox,
	ReaderSkeleton,
} from './reader-chrome';
import {
	useIsWideReaderViewport,
	useReaderScrollProgress,
	useSelectedArticleEnrichment,
	useTwitterEmbedResize,
} from './reader-effects';
import { ReaderEmptyState } from './reader-empty-state';
import { getReaderPanelMedia, ReaderMediaPanel } from './reader-media-panel';

// Register client-side HTML sanitizer for idle warming once the reader chunk loads.
registerArticleHtmlPrewarmer(sanitizeArticleHtml);

export interface ReaderPaneProps {
	articleId: string | null;
	articles?: ReaderArticleSummary[];
	onSelectArticle?: (id: string) => void;
	focusTargetRef?: RefObject<HTMLDivElement | null>;
}

export interface ReaderArticleSummary {
	id: string;
	feedId: string;
	feedTitle: string;
	feedFaviconUrl: string | null;
	title: string;
	author: string | null;
	excerpt: string | null;
	heroImageUrl: string | null;
	publishedAt: string | null;
	isRead: boolean;
	isSaved: boolean;
}

export const ReaderPane = memo(function ReaderPane({
	articleId,
	articles = [],
	onSelectArticle,
	focusTargetRef,
}: ReaderPaneProps) {
	const { data: article, isLoading, isError, isFetching, refetch } = useArticle(articleId);
	const { data: prefs } = usePreferences();
	const settings = prefs?.reading ?? defaultReadingSettings;
	const { isOffline } = useAuth();
	const preferredMode = article ? (settings.feedModes[article.feedId] ?? 'full') : 'full';
	const updatePreferences = useUpdatePreferences();
	const updatePreferencesMutate = updatePreferences.mutate;
	const markRead = useMarkRead();
	const markReadMutate = markRead.mutate;
	const setArticleSaved = useSetArticleSaved();
	const setArticleSavedMutate = setArticleSaved.mutate;
	const isWideViewport = useIsWideReaderViewport();
	const router = useRouter();
	const lastAutoMarkedId = useRef<string | null>(null);
	const [lightboxImage, setLightboxImage] = useState<{
		articleId: string | null;
		src: string;
		alt: string;
	} | null>(null);
	const activeLightboxImage =
		lightboxImage && lightboxImage.articleId === articleId ? lightboxImage : null;
	const readerArticleId = article?.id === articleId ? articleId : null;
	const { scrollerRef, scrollProgressRef } = useReaderScrollProgress(
		readerArticleId,
		trackArticleCompletion,
	);
	useTwitterEmbedResize(scrollerRef);
	useEffect(() => {
		if (!readerArticleId) return;
		// Skip transient selections during keyboard navigation.
		const timer = setTimeout(
			() => void recordArticleOpen(readerArticleId).catch(() => undefined),
			350,
		);
		return () => clearTimeout(timer);
	}, [readerArticleId]);
	useSelectedArticleEnrichment(articleId, article);

	const isRead = article?.isRead;
	const readerHtml = useMemo(() => {
		const html = article?.contentHtml ?? '';
		return sanitizeArticleHtml(html, article?.title);
	}, [article?.contentHtml, article?.title]);
	const readingMinutes = useMemo(
		() => estimateReadingMinutes(article?.contentText, readerHtml),
		[article?.contentText, readerHtml],
	);
	const mediaToRender = useMemo(() => getReaderPanelMedia(article?.media ?? []), [article?.media]);

	const handleCloseLightbox = useCallback(() => setLightboxImage(null), []);
	const setScrollerNode = useCallback(
		(node: HTMLDivElement | null) => {
			scrollerRef.current = node;
			if (focusTargetRef) focusTargetRef.current = node;
		},
		[focusTargetRef, scrollerRef],
	);
	const handleContentClick = useCallback(
		(event: MouseEvent<HTMLDivElement>) => {
			const target = event.target;
			if (target instanceof HTMLImageElement && target.src) {
				event.preventDefault();
				setLightboxImage({
					articleId,
					src: target.currentSrc || target.src,
					alt: target.alt || '',
				});
			}
		},
		[articleId],
	);
	const handleUpdateTypography = useCallback(
		(patch: { fontFamily?: string; textSize?: number }) => updatePreferencesMutate(patch),
		[updatePreferencesMutate],
	);
	// The following `useMemo` calls must run unconditionally (before
	// the loading / not-found early returns) to satisfy the rules of
	// hooks. They default to safe values when `article` is null.
	const publishedAt = useMemo(
		() => formatRelativeTime(article?.publishedAt),
		[article?.publishedAt],
	);
	const safeCanonicalUrl = useMemo(
		() => toSafeExternalUrl(article?.canonicalUrl),
		[article?.canonicalUrl],
	);
	const mode =
		(preferredMode === 'original' && (isOffline || !safeCanonicalUrl)) ||
		(preferredMode === 'excerpt' && !article?.excerpt)
			? 'full'
			: preferredMode;
	const hasContent = useMemo(() => readerHtml.length > 0 && /\S/.test(readerHtml), [readerHtml]);
	const articleIndexById = useMemo(() => {
		const map = new Map<string, number>();
		for (let i = 0; i < articles.length; i += 1) {
			map.set(articles[i]!.id, i);
		}
		return map;
	}, [articles]);
	const currentIndex = article ? (articleIndexById.get(article.id) ?? -1) : -1;
	const previousArticle = currentIndex > 0 ? (articles[currentIndex - 1] ?? null) : null;
	const nextArticle =
		currentIndex >= 0 && currentIndex < articles.length - 1
			? (articles[currentIndex + 1] ?? null)
			: null;
	const fontFamily = prefs?.fontFamily ?? 'Inter';
	const textSize = prefs?.textSize ?? 16;
	const typography = useMemo(
		() => ({ fontFamily, textSize, onUpdateTypography: handleUpdateTypography }),
		[fontFamily, textSize, handleUpdateTypography],
	);
	const isArticleSaved = article?.isSaved;
	const toggleRead = useCallback(() => {
		if (!articleId) return;
		markReadMutate({ articleId, read: !isRead });
	}, [articleId, isRead, markReadMutate]);
	const toggleSaved = useCallback(() => {
		if (!articleId) return;
		setArticleSavedMutate({ articleId, saved: !isArticleSaved });
	}, [articleId, isArticleSaved, setArticleSavedMutate]);
	const moreFromFeed = useMemo(() => {
		if (!isWideViewport || !article) return [];
		const out: ReaderArticleSummary[] = [];
		for (let i = 0; i < articles.length && out.length < 4; i += 1) {
			const item = articles[i]!;
			if (item.feedId === article.feedId && item.id !== article.id) {
				out.push(item);
			}
		}
		return out;
	}, [isWideViewport, articles, article]);
	const autoMarkReadMode = normalizeAutoMarkReadPreference(prefs?.autoMarkReadMode);

	const loadedArticleId = article?.id ?? null;

	useEffect(() => {
		if (!articleId) return;
		performance.mark(`article-open-${articleId}`);
	}, [articleId]);

	useEffect(() => {
		if (!loadedArticleId || loadedArticleId !== articleId) return;
		const start = `article-open-${loadedArticleId}`;
		const measure = `article-detail-ready-${loadedArticleId}`;
		try {
			performance.measure(measure, start);
			performance.clearMarks(start);
			performance.clearMeasures(measure);
		} catch {
			// The start mark may have been evicted; telemetry must never affect reading.
		}
	}, [loadedArticleId, articleId]);

	useEffect(() => {
		if (lastAutoMarkedId.current !== articleId) lastAutoMarkedId.current = null;
		if (!readerArticleId || lastAutoMarkedId.current === readerArticleId) return;
		if (!isRead && autoMarkReadMode !== 'on_open') return;

		// A rollback or a manual "Mark unread" is not a new opening.
		lastAutoMarkedId.current = readerArticleId;
		if (!isRead) markReadMutate({ articleId: readerArticleId, read: true, source: 'auto_open' });
	}, [articleId, readerArticleId, isRead, autoMarkReadMode, markReadMutate]);

	if (!articleId) {
		return <ReaderEmptyState />;
	}

	const mobileBar = (
		<div className="reader-mobile-bar">
			<button
				type="button"
				onClick={() => {
					if (window.history.length > 1) {
						router.history.back();
					} else {
						void router.navigate({ to: '/' });
					}
				}}
				className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-border/70 bg-background/60 text-muted-foreground hover:bg-accent hover:text-foreground"
				aria-label="Back to article list"
			>
				<ArrowLeft className="h-4 w-4" />
			</button>
			{article ? (
				<p className="line-clamp-1 min-w-0 flex-1 text-sm font-medium text-foreground">
					{article.title}
				</p>
			) : null}
		</div>
	);

	if (isLoading || isError || !article) {
		return (
			<div className="flex h-full flex-col">
				{mobileBar}
				{isLoading ? (
					<ReaderSkeleton />
				) : (
					<div className="flex flex-1 items-center justify-center px-6 py-10">
						{isError ? (
							<div className="text-center">
								<p className="text-sm font-medium text-foreground">Could not load this article</p>
								<p className="mt-1 text-xs text-muted-foreground">
									Check your connection and try again.
								</p>
								<button
									type="button"
									onClick={() => void refetch()}
									disabled={isFetching}
									className="mt-4 inline-flex items-center gap-2 rounded-full border border-border px-4 py-2 text-sm font-medium hover:bg-accent disabled:opacity-60"
								>
									<RefreshCw className="h-4 w-4" />
									Retry
								</button>
							</div>
						) : (
							<p className="text-sm text-muted-foreground">Article not found</p>
						)}
					</div>
				)}
			</div>
		);
	}

	return (
		<div ref={setScrollerNode} tabIndex={-1} className="h-full overflow-auto focus:outline-none">
			<div
				ref={scrollProgressRef}
				className="reader-scroll-progress"
				style={{ transform: 'scaleX(0)' }}
				aria-hidden="true"
			/>
			{mobileBar}
			<article className="grid min-h-full gap-5 px-4 py-4 sm:px-5 lg:px-6 2xl:grid-cols-[minmax(0,1fr)_20rem]">
				<div className="min-w-0">
					<header className="motion-enter max-w-[82ch]">
						<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
							{article.feedFaviconUrl ? (
								<img
									src={article.feedFaviconUrl}
									alt=""
									className="h-4 w-4 rounded-sm"
									loading="lazy"
									decoding="async"
									referrerPolicy="no-referrer"
								/>
							) : null}
							<span>{article.feedTitle}</span>
							{publishedAt ? (
								<>
									<span>·</span>
									<span>{publishedAt}</span>
								</>
							) : null}
							{readingMinutes ? (
								<>
									<span>·</span>
									<span>{readingMinutes} min read</span>
								</>
							) : null}
							<FeedMode
								feedId={article.feedId}
								settings={settings}
								pending={updatePreferences.isPending || isOffline}
								onChange={(reading) => updatePreferencesMutate({ readingBase: settings, reading })}
							/>
						</div>
						<ReaderHeading article={article} safeCanonicalUrl={safeCanonicalUrl} />

						<ReaderPrimaryActions
							canonicalUrl={safeCanonicalUrl}
							isRead={article.isRead}
							isSaved={article.isSaved}
							saveDisabled={setArticleSaved.isPending}
							onToggleRead={toggleRead}
							onToggleSaved={toggleSaved}
							typography={typography}
						/>
						<OfflineTextStatus articleId={article.id} />
						{updatePreferences.isError && <p role="alert">Could not save the reading mode.</p>}
					</header>

					{mode === 'original' && safeCanonicalUrl ? (
						<a
							className="mt-5 block border-y border-border py-4 text-primary"
							href={safeCanonicalUrl}
							target="_blank"
							rel="noopener noreferrer"
						>
							Open on {article.feedTitle} ↗
						</a>
					) : mode === 'excerpt' && article.excerpt ? (
						<p className="mt-5 text-lg leading-8">{article.excerpt}</p>
					) : hasContent ? (
						<ReaderContentBody html={readerHtml} onClick={handleContentClick} />
					) : article.contentText || article.excerpt ? (
						<div className="motion-enter mt-5 max-w-[82ch] border-t border-border/70 pt-5 leading-8 text-foreground [font-size:var(--reader-text-size,1rem)]">
							<p className="whitespace-pre-line">
								{article.contentText?.trim() || article.excerpt}
							</p>
						</div>
					) : null}

					{mode === 'full' && <ReaderMediaPanel media={mediaToRender} />}
				</div>

				{isWideViewport ? (
					<aside className="min-w-0">
						<div className="sticky top-4 space-y-3">
							{article.heroImageUrl ? (
								<button
									type="button"
									onClick={() =>
										setLightboxImage({
											articleId,
											src: article.heroImageUrl!,
											alt: article.title,
										})
									}
									aria-label="Inspect hero image"
									className="block w-full cursor-zoom-in overflow-hidden rounded-xl"
								>
									<img
										src={article.heroImageUrl}
										alt=""
										className="aspect-video w-full object-cover"
										loading="lazy"
										decoding="async"
										referrerPolicy="no-referrer"
									/>
								</button>
							) : null}

							<div className="surface-card surface-compact rounded-xl p-4">
								<p className="text-[11px] font-medium uppercase tracking-[0.18em] text-muted-foreground">
									Article
								</p>
								<div className="mt-3 space-y-3 text-sm">
									<MetadataLine label="Source" value={article.feedTitle} />
									{article.author ? <MetadataLine label="Author" value={article.author} /> : null}
									{publishedAt ? <MetadataLine label="Published" value={publishedAt} /> : null}
									{readingMinutes ? (
										<MetadataLine label="Reading time" value={`${readingMinutes} min read`} />
									) : null}
								</div>
								<ReaderCompactActions
									canonicalUrl={safeCanonicalUrl}
									isRead={article.isRead}
									isSaved={article.isSaved}
									saveDisabled={setArticleSaved.isPending}
									onToggleRead={toggleRead}
									onToggleSaved={toggleSaved}
								/>
							</div>

							{onSelectArticle && (previousArticle || nextArticle) ? (
								<div className="surface-card surface-compact rounded-xl p-3">
									<p className="px-1 text-[11px] font-medium uppercase tracking-[0.18em] text-muted-foreground">
										Queue
									</p>
									<div className="mt-2 grid gap-2">
										<QueueButton
											article={previousArticle}
											icon={<ArrowLeft className="h-3.5 w-3.5" />}
											label="Previous"
											onSelectArticle={onSelectArticle}
										/>
										<QueueButton
											article={nextArticle}
											icon={<ArrowRight className="h-3.5 w-3.5" />}
											label="Next"
											onSelectArticle={onSelectArticle}
										/>
									</div>
								</div>
							) : null}

							{onSelectArticle && moreFromFeed.length > 0 ? (
								<div className="surface-card surface-compact rounded-xl p-3">
									<p className="px-1 text-[11px] font-medium uppercase tracking-[0.18em] text-muted-foreground">
										More from this feed
									</p>
									<div className="mt-2 space-y-1">
										{moreFromFeed.map((item) => {
											const itemPublishedAt = formatRelativeTime(item.publishedAt);
											return (
												<button
													key={item.id}
													type="button"
													onClick={() => onSelectArticle(item.id)}
													className="w-full rounded-lg px-2 py-2 text-left text-xs leading-5 hover:bg-accent"
												>
													<span className="line-clamp-2 font-medium text-foreground">
														{item.title}
													</span>
													{itemPublishedAt ? (
														<span className="mt-0.5 block text-muted-foreground">
															{itemPublishedAt}
														</span>
													) : null}
												</button>
											);
										})}
									</div>
								</div>
							) : null}
						</div>
					</aside>
				) : null}
			</article>
			{activeLightboxImage ? (
				<ReaderImageLightbox image={activeLightboxImage} onClose={handleCloseLightbox} />
			) : null}
		</div>
	);
});
