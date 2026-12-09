package com.selffeed.android.ui.components

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import com.selffeed.android.ui.ReaderAppearance
import com.selffeed.android.ui.utils.isTrustedEmbedUrl
import java.net.URI
import java.util.Locale

internal data class ReaderHtmlColors(
    val background: String,
    val text: String,
    val surface: String,
    val mutedText: String,
    val link: String,
    val textOnLightBackground: String = "#111827",
    val textOnDarkBackground: String = "#F8FAFC",
    val linkOnLightBackground: String = "#3345B8",
    val linkOnDarkBackground: String = "#A7B5FF",
)

internal fun readerHtmlColors(
    backgroundColor: Color,
    textColor: Color,
    surfaceColor: Color,
    mutedTextColor: Color,
    linkColor: Color,
): ReaderHtmlColors =
    ReaderHtmlColors(
        background = backgroundColor.toCssHex(),
        text = textColor.toCssHex(),
        surface = surfaceColor.toCssHex(),
        mutedText = mutedTextColor.toCssHex(),
        link = linkColor.toCssHex(),
    )

internal fun buildReaderHtmlDocument(
    html: String,
    colors: ReaderHtmlColors,
    appearance: ReaderAppearance = ReaderAppearance(),
    textScale: Float = 1f,
): String {
    val safeHtml = sanitizeReaderHtml(html)
    val textSizePx = (appearance.boundedTextSizeSp * textScale).toInt().coerceIn(12, 32)
    return buildString(safeHtml.length + READER_DOC_TEMPLATE_OVERHEAD) {
        append(READER_DOC_HEAD_OPEN)
        append(colors.background)
        append(";\n        --reader-text: ")
        append(colors.text)
        append(";\n        --reader-surface: ")
        append(colors.surface)
        append(";\n        --reader-muted-text: ")
        append(colors.mutedText)
        append(";\n        --reader-link: ")
        append(colors.link)
        append(READER_DOC_AFTER_ROOT_VARS)
        append(appearance.font.cssFontFamily)
        append(";\n        font-size: ")
        append(textSizePx)
        append(READER_DOC_BEFORE_BODY_HTML)
        append(safeHtml)
        append(READER_DOC_AFTER_BODY_HTML)
        append(colors.background)
        append("',\n        text: '")
        append(colors.text)
        append("',\n        textOnLightBackground: '")
        append(colors.textOnLightBackground)
        append("',\n        textOnDarkBackground: '")
        append(colors.textOnDarkBackground)
        append("',\n        linkOnLightBackground: '")
        append(colors.linkOnLightBackground)
        append("',\n        linkOnDarkBackground: '")
        append(colors.linkOnDarkBackground)
        append(READER_DOC_SCRIPT_BODY_AND_CLOSE)
    }
}

private const val READER_DOC_TEMPLATE_OVERHEAD = 15_360

private val READER_DOC_HEAD_OPEN = """
    <html>
    <head>
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=5.0, user-scalable=yes" />
        <style>
            :root {
                color-scheme: light dark;
                --reader-background: 
""".trimIndent()

private val READER_DOC_AFTER_ROOT_VARS = """;
            }
            html, body {
                background: var(--reader-background) !important;
                color: var(--reader-text) !important;
                margin: 0;
                padding: 0;
                overflow-x: auto;
                overflow-y: hidden;
                word-wrap: break-word;
            }
            body {
                font-family: """.trimIndent()

private val READER_DOC_BEFORE_BODY_HTML = """px;
                line-height: 1.62;
            }
            #content-container {
                background: transparent;
                color: var(--reader-text);
                display: flow-root;
                min-height: 100px;
            }
            #content-container * {
                box-sizing: border-box;
                max-width: 100%;
                min-width: 0;
            }
            a {
                color: var(--reader-link);
                overflow-wrap: anywhere;
            }
            p, li, blockquote, figcaption, table, pre {
                color: inherit;
            }
            blockquote, aside, section, article, details, table, pre {
                border-color: color-mix(in srgb, var(--reader-muted-text) 36%, transparent);
            }
            /*
             * Publishers frequently ship TL;DR cards with a hard-coded
             * white background. Keep the summary visually separate from
             * the article while making it part of the active reader theme.
             */
            .reader-summary-block {
                background: var(--reader-surface) !important;
                color: var(--reader-text) !important;
                border: 1px solid color-mix(in srgb, var(--reader-muted-text) 42%, transparent);
                border-left: 3px solid var(--reader-link);
                border-radius: 12px;
                margin: 16px 0;
                padding: 16px;
            }
            .reader-summary-block,
            .reader-summary-block p,
            .reader-summary-block li,
            .reader-summary-block h1,
            .reader-summary-block h2,
            .reader-summary-block h3,
            .reader-summary-block h4,
            .reader-summary-block h5,
            .reader-summary-block h6 {
                color: var(--reader-text) !important;
                -webkit-text-fill-color: var(--reader-text) !important;
            }
            .reader-summary-block a {
                color: var(--reader-link) !important;
                -webkit-text-fill-color: var(--reader-link) !important;
            }
            .reader-summary-block * {
                background-color: transparent !important;
            }
            table {
                border-collapse: collapse;
                margin: 12px 0;
                width: 100%;
                table-layout: fixed;
                max-width: 100%;
            }
            th, td {
                padding: 8px 12px;
                white-space: normal;
                word-break: normal;
                overflow-wrap: break-word;
                border: 1px solid color-mix(in srgb, var(--reader-muted-text) 28%, transparent);
            }
            th {
                background: color-mix(in srgb, var(--reader-surface) 60%, transparent);
                font-weight: 600;
                text-align: left;
            }
            pre, code {
                background: color-mix(in srgb, var(--reader-surface) 82%, transparent);
                color: inherit;
                white-space: pre-wrap;
                overflow-wrap: anywhere;
            }
            mark {
                background: #FDE68A;
                color: #111827;
                border-radius: 4px;
                padding: 0 0.2em;
            }
            img, video {
                max-width: 100% !important;
                width: auto !important;
                height: auto !important;
                border-radius: 12px;
                display: block;
                margin: 12px 0;
            }
            iframe {
                max-width: 100% !important;
                width: 100% !important;
                height: 500px;
                border-radius: 12px;
                display: block;
                margin: 12px 0;
                border: none;
            }
            .embedded-media--x {
                height: 600px;
            }
            .embedded-media--youtube,
            .embedded-media--vimeo,
            .embedded-media--streamable,
            .embedded-media--videopress {
                aspect-ratio: 16 / 9;
                height: auto;
            }
            .table-scroll {
                overflow-x: auto;
                -webkit-overflow-scrolling: touch;
            }
        </style>
    </head>
    <body>
        <div id="content-container">""".trimIndent()

private val READER_DOC_AFTER_BODY_HTML = """</div>
        <script>
            const readerColors = {
                background: '""".trimIndent()

private val READER_DOC_SCRIPT_BODY_AND_CLOSE = """'
            };
            const minimumReadableContrast = 4.5;
            let domNeedsNormalization = true;

            function parseCssColor(value) {
                if (!value || value === 'transparent') {
                    return null;
                }

                const hex = value.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})${'$'}/i);
                if (hex) {
                    const raw = hex[1].length === 3
                        ? hex[1].split('').map(part => part + part).join('')
                        : hex[1];
                    return {
                        r: Number.parseInt(raw.slice(0, 2), 16),
                        g: Number.parseInt(raw.slice(2, 4), 16),
                        b: Number.parseInt(raw.slice(4, 6), 16),
                        a: 1
                    };
                }

                const parts = value.match(/[\d.]+/g);
                if (!parts || parts.length < 3) {
                    return null;
                }

                return {
                    r: Number.parseFloat(parts[0]),
                    g: Number.parseFloat(parts[1]),
                    b: Number.parseFloat(parts[2]),
                    a: parts.length >= 4 ? Math.min(1, Number.parseFloat(parts[3])) : 1
                };
            }

            function blend(foreground, background) {
                const alpha = foreground.a == null ? 1 : foreground.a;
                return {
                    r: foreground.r * alpha + background.r * (1 - alpha),
                    g: foreground.g * alpha + background.g * (1 - alpha),
                    b: foreground.b * alpha + background.b * (1 - alpha),
                    a: 1
                };
            }

            function channelLuminance(value) {
                const normalized = value / 255;
                return normalized <= 0.03928
                    ? normalized / 12.92
                    : Math.pow((normalized + 0.055) / 1.055, 2.4);
            }

            function luminance(color) {
                return 0.2126 * channelLuminance(color.r) +
                    0.7152 * channelLuminance(color.g) +
                    0.0722 * channelLuminance(color.b);
            }

            function contrastRatio(foreground, background) {
                const opaqueForeground = blend(foreground, background);
                const lighter = Math.max(luminance(opaqueForeground), luminance(background));
                const darker = Math.min(luminance(opaqueForeground), luminance(background));
                return (lighter + 0.05) / (darker + 0.05);
            }

            let activeBgCache = null;

            function effectiveBackground(element) {
                if (activeBgCache && activeBgCache.has(element)) {
                    return activeBgCache.get(element);
                }
                const pageBackground = parseCssColor(readerColors.background) || { r: 255, g: 255, b: 255, a: 1 };
                const chain = [];
                let current = element;
                let baseBackground = pageBackground;

                while (current && current.nodeType === Node.ELEMENT_NODE) {
                    if (activeBgCache && activeBgCache.has(current)) {
                        baseBackground = activeBgCache.get(current);
                        break;
                    }
                    chain.push(current);
                    current = current.parentElement;
                }

                let resolved = baseBackground;
                for (let i = chain.length - 1; i >= 0; i -= 1) {
                    const node = chain[i];
                    const color = parseCssColor(window.getComputedStyle(node).backgroundColor);
                    resolved = color && color.a > 0 ? blend(color, resolved) : resolved;
                    if (activeBgCache) activeBgCache.set(node, resolved);
                }
                return resolved;
            }

            function hasReadableText(element) {
                const tagName = element.tagName;
                if (['SCRIPT', 'STYLE', 'TEMPLATE', 'IMG', 'PICTURE', 'SOURCE', 'VIDEO', 'AUDIO', 'IFRAME', 'BR', 'HR'].includes(tagName)) {
                    return false;
                }

                for (let node = element.firstChild; node; node = node.nextSibling) {
                    if (node.nodeType === Node.TEXT_NODE && node.textContent.trim().length > 0) {
                        return true;
                    }
                }
                return false;
            }

            function readableColorFor(background, element) {
                const isLightBackground = luminance(background) > 0.48;
                const isLink = element.closest('a') !== null;

                if (isLink) {
                    return isLightBackground
                        ? readerColors.linkOnLightBackground
                        : readerColors.linkOnDarkBackground;
                }

                return isLightBackground
                    ? readerColors.textOnLightBackground
                    : readerColors.textOnDarkBackground;
            }

            function summaryBlockFor(heading, container) {
                let candidate = heading.parentElement;
                while (candidate && candidate !== container) {
                    const background = parseCssColor(window.getComputedStyle(candidate).backgroundColor);
                    if (background && background.a > 0) {
                        return candidate;
                    }
                    candidate = candidate.parentElement;
                }

                return heading.parentElement === container ? null : heading.parentElement;
            }

            function markReaderSummaryBlocks(container) {
                const summaryLabel = /^(?:tl\s*;?\s*dr|summary|key\s+takeaways?)\b/i;
                const summaryClass = /(?:tldr|tl-dr|summary|key[-_ ]?takeaways?)/i;
                const headings = container.querySelectorAll('h1, h2, h3, h4, h5, h6');

                headings.forEach(heading => {
                    const label = (heading.textContent || '').trim().replace(/\s+/g, ' ');
                    if (!summaryLabel.test(label)) {
                        return;
                    }

                    summaryBlockFor(heading, container)?.classList.add('reader-summary-block');
                });

                container.querySelectorAll('aside, section, div, blockquote').forEach(element => {
                    const descriptor = [
                        element.id,
                        element.className,
                        element.getAttribute('data-component'),
                        element.getAttribute('data-testid')
                    ].filter(Boolean).join(' ');
                    if (summaryClass.test(descriptor)) {
                        element.classList.add('reader-summary-block');
                    }
                });
            }

            function normalizeReadableColors() {
                const container = document.getElementById('content-container');
                if (!container) {
                    return;
                }

                markReaderSummaryBlocks(container);
                const candidates = [container, ...container.querySelectorAll('[style], [bgcolor], [color], mark, .reader-summary-block, .reader-summary-block *')];
                const defaultForeground = parseCssColor(readerColors.text);
                const pendingUpdates = [];
                activeBgCache = new WeakMap();
                try {
                    // Read phase: compute all contrast adjustments before mutating inline styles to avoid layout thrash.
                    candidates.forEach(element => {
                        if (!hasReadableText(element)) {
                            return;
                        }

                        const style = window.getComputedStyle(element);
                        if (style.display === 'none' || style.visibility === 'hidden') {
                            return;
                        }

                        const background = effectiveBackground(element);
                        const foreground = parseCssColor(style.color) || defaultForeground;
                        if (!foreground) {
                            return;
                        }

                        if (contrastRatio(foreground, background) < minimumReadableContrast) {
                            pendingUpdates.push([element, readableColorFor(background, element)]);
                        }
                    });
                } finally {
                    activeBgCache = null;
                }
                // Write phase: apply all computed overrides in a single batch.
                for (let i = 0; i < pendingUpdates.length; i += 1) {
                    const pair = pendingUpdates[i];
                    pair[0].style.setProperty('color', pair[1], 'important');
                    pair[0].style.setProperty('-webkit-text-fill-color', pair[1], 'important');
                }
            }

            function prepareEmbeds() {
                document.querySelectorAll('iframe').forEach(iframe => {
                    iframe.setAttribute('allowfullscreen', '');
                    iframe.setAttribute(
                        'allow',
                        'accelerometer; clipboard-write; encrypted-media; fullscreen; gyroscope; picture-in-picture; web-share'
                    );
                    iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
                });
            }

            function wrapTables() {
                document.querySelectorAll('table').forEach(table => {
                    if (table.parentElement && table.parentElement.classList.contains('table-scroll')) {
                        return;
                    }
                    const wrapper = document.createElement('div');
                    wrapper.className = 'table-scroll';
                    table.parentNode.insertBefore(wrapper, table);
                    wrapper.appendChild(table);
                });
            }

            function measureContentHeight() {
                const container = document.getElementById('content-container');
                if (domNeedsNormalization) {
                    domNeedsNormalization = false;
                    // Pause observer during our own DOM normalization so it does not re-trigger itself.
                    mutationObserver.disconnect();
                    try {
                        prepareEmbeds();
                        wrapTables();
                        normalizeReadableColors();
                    } finally {
                        if (container) {
                            mutationObserver.observe(container, {
                                attributes: true,
                                attributeFilter: ['class', 'style', 'bgcolor', 'color'],
                                childList: true,
                                subtree: true
                            });
                        }
                    }
                }

                if (!container) {
                    return 0;
                }

                const containerRect = container.getBoundingClientRect();
                let bottom = containerRect.bottom;
                const lastChild = container.lastElementChild;
                if (lastChild) {
                    const style = window.getComputedStyle(lastChild);
                    if (style.display !== 'none') {
                        const rect = lastChild.getBoundingClientRect();
                        const marginBottom = Number.parseFloat(style.marginBottom) || 0;
                        bottom = Math.max(bottom, rect.bottom + marginBottom);
                    }
                }

                return Math.ceil(Math.max(container.scrollHeight, bottom - containerRect.top));
            }

            function postHeight() {
                const height = measureContentHeight();
                if (height > 50 && window.Android && typeof window.Android.updateHeight === 'function') {
                    window.Android.updateHeight(height);
                }
            }

            let pendingHeightUpdate = null;

            function scheduleReaderUpdate() {
                // Images can report several intermediate intrinsic sizes.
                // Wait for layout to settle instead of resizing the native
                // WebView for every frame, which otherwise flashes its
                // compositor surface while an article is opening.
                if (pendingHeightUpdate !== null) {
                    clearTimeout(pendingHeightUpdate);
                }
                pendingHeightUpdate = setTimeout(() => {
                    pendingHeightUpdate = null;
                    postHeight();
                }, 120);
            }

            // Named handlers so they can be removed during cleanup
            function handleLoad() { postHeight(); }
            function handleResize() { postHeight(); }
            function handleDomContentLoaded() { postHeight(); }

            window.addEventListener('load', handleLoad);
            window.addEventListener('resize', handleResize);
            document.addEventListener('DOMContentLoaded', handleDomContentLoaded);

            const resizeObserver = new ResizeObserver(scheduleReaderUpdate);
            resizeObserver.observe(document.body);
            const contentContainer = document.getElementById('content-container');
            if (contentContainer) {
                resizeObserver.observe(contentContainer);
            }

            const mutationObserver = new MutationObserver(() => {
                domNeedsNormalization = true;
                if (!readerActive) pauseReaderMedia();
                scheduleReaderUpdate();
            });
            if (contentContainer) {
                mutationObserver.observe(contentContainer, {
                    attributes: true,
                    attributeFilter: ['class', 'style', 'bgcolor', 'color'],
                    childList: true,
                    subtree: true
                });
            }

            let lastH = 0;
            let fallbackChecks = 0;
            const fallbackTimer = setInterval(() => {
                fallbackChecks += 1;
                const h = measureContentHeight();
                if (h !== lastH) {
                    lastH = h;
                    postHeight();
                }
                if (fallbackChecks >= 10) {
                    clearInterval(fallbackTimer);
                }
            }, 250);

            let readerActive = false;
            const suspendedFrames = new Map();
            function pauseReaderMedia() {
                suspendedFrames.forEach((_, frame) => {
                    if (!frame.isConnected) suspendedFrames.delete(frame);
                });
                document.querySelectorAll('audio, video').forEach(media => {
                    media.autoplay = false;
                    media.removeAttribute('autoplay');
                    media.pause();
                });
                // Cross-origin DOM access is unavailable. Unloading the
                // frame stops every provider, even one without a pause API.
                document.querySelectorAll('iframe').forEach(frame => {
                    const src = frame.getAttribute('src');
                    if (src && src !== 'about:blank') {
                        suspendedFrames.set(frame, src);
                        frame.src = 'about:blank';
                    }
                });
            }
            function setReaderActive(active) {
                readerActive = active === true;
                if (!readerActive) {
                    pauseReaderMedia();
                } else {
                    suspendedFrames.forEach((src, frame) => {
                        if (!frame.isConnected) return;
                        const url = new URL(src, document.baseURI);
                        url.searchParams.set('autoplay', '0');
                        frame.src = url.href;
                    });
                    suspendedFrames.clear();
                }
            }
            function guardPlayback(event) {
                if (!readerActive && event.target && typeof event.target.pause === 'function') event.target.pause();
            }
            document.addEventListener('play', guardPlayback, true);
            pauseReaderMedia();

            // The view owns this lifetime; disposal removes every listener.
            window.SelfFeedApp = {
                setActive: setReaderActive,
                cleanup: function() {
                    setReaderActive(false);
                    suspendedFrames.clear();
                    document.removeEventListener('play', guardPlayback, true);
                    window.removeEventListener('message', handleEmbedMessage);
                    window.removeEventListener('load', handleLoad);
                    window.removeEventListener('resize', handleResize);
                    document.removeEventListener('DOMContentLoaded', handleDomContentLoaded);
                    const container = document.getElementById('content-container');
                    if (container) {
                        container.removeEventListener('click', handleImageTap);
                    }
                    if (pendingHeightUpdate !== null) {
                        clearTimeout(pendingHeightUpdate);
                        pendingHeightUpdate = null;
                    }
                    if (resizeObserver) resizeObserver.disconnect();
                    if (mutationObserver) mutationObserver.disconnect();
                    if (fallbackTimer) clearInterval(fallbackTimer);
                }
            };

            function parseMessageData(data) {
                if (typeof data !== 'string') {
                    return data;
                }
                try {
                    return JSON.parse(data);
                } catch (_) {
                    return data;
                }
            }

            function applyTwitterResize(data, source) {
                const payload = data && data['twttr.embed'];
                if (!payload || payload.method !== 'twttr.private.resize') {
                    return false;
                }

                const params = payload.params && payload.params[0];
                const height = params && params.height;
                if (typeof height !== 'number' || height <= 0) {
                    return false;
                }

                const tweetId = params.data && params.data.tweet_id;
                const iframes = Array.from(document.querySelectorAll('iframe'));
                const twitterIframes = iframes.filter(iframe => iframe.src.includes('platform.twitter.com'));
                twitterIframes.forEach(iframe => {
                    const iframeTweetId = (iframe.src.match(/[?&]id=(\d+)/) || [])[1];
                    const matchesTweetId = tweetId && iframeTweetId && String(tweetId) === String(iframeTweetId);
                    if (matchesTweetId || iframe.contentWindow === source || twitterIframes.length === 1) {
                        iframe.style.setProperty('height', height + 'px', 'important');
                        const parent = iframe.parentElement;
                        if (parent) {
                            parent.style.height = 'auto';
                        }
                    }
                });
                return true;
            }

            function handleEmbedMessage(e) {
                const data = parseMessageData(e.data);
                if (applyTwitterResize(data, e.source)) {
                    postHeight();
                    return;
                }

                if (data && (data.height || data.type === 'setHeight')) {
                    const height = data.height || data.value;
                    document.querySelectorAll('iframe').forEach(iframe => {
                        if (iframe.contentWindow === e.source) {
                            iframe.style.setProperty('height', height + 'px', 'important');
                            postHeight();
                        }
                    });
                }
            }
            window.addEventListener('message', handleEmbedMessage);

            function handleImageTap(e) {
                const target = e.target;
                if (!target || target.tagName !== 'IMG') return;
                if (target.closest('a[href]')) return;
                const width = target.naturalWidth || target.clientWidth || 0;
                const height = target.naturalHeight || target.clientHeight || 0;
                if (width < 48 || height < 48) return;
                const src = target.currentSrc || target.getAttribute('src') || '';
                if (!/^https?:\/\//i.test(src)) return;
                if (window.Android && typeof window.Android.openImage === 'function') {
                    window.Android.openImage(src);
                }
            }
            if (contentContainer) {
                contentContainer.addEventListener('click', handleImageTap);
            }

            postHeight();
        </script>
    </body>
    </html>
""".trimIndent()

internal fun sanitizeReaderHtml(html: String): String {
    val len = html.length
    var hasLt = false
    var hasUnsafeTag = false
    var hasEventAttr = false
    var hasUnsafeScheme = false
    var hasIframe = false

    // Single linear scan detects whether any sanitization regex pass is actually needed.
    var i = 0
    while (i < len) {
        when (html[i]) {
            '<' -> {
                hasLt = true
                if (!hasUnsafeTag || !hasIframe) {
                    var j = i + 1
                    while (j < len && html[j].isWhitespace()) j += 1
                    if (j < len) {
                        val first = html[j].lowercaseChar()
                        if (!hasIframe && first == 'i' && html.regionMatches(j, "iframe", 0, 6, ignoreCase = true) &&
                            (j + 6 >= len || !html[j + 6].isTagNameChar())
                        ) {
                            hasIframe = true
                        } else if (!hasUnsafeTag && matchesUnsafeTagName(html, j, first)) {
                            hasUnsafeTag = true
                        }
                    }
                }
            }
            ':' -> {
                if (!hasUnsafeScheme) {
                    if ((i >= 10 && html.regionMatches(i - 10, "javascript:", 0, 11, ignoreCase = true)) ||
                        (i >= 8 && html.regionMatches(i - 8, "vbscript:", 0, 9, ignoreCase = true)) ||
                        (i >= 4 && html.regionMatches(i - 4, "data:text/html", 0, 14, ignoreCase = true))
                    ) {
                        hasUnsafeScheme = true
                    }
                }
            }
            'o', 'O' -> {
                if (!hasEventAttr && i > 0 && html[i - 1].isWhitespace() && i + 2 < len &&
                    (html[i + 1] == 'n' || html[i + 1] == 'N') && html[i + 2].isAsciiLetter()
                ) {
                    var k = i + 3
                    while (k < len && html[k].isAsciiLetter()) k += 1
                    while (k < len && html[k].isWhitespace()) k += 1
                    if (k < len && html[k] == '=') {
                        hasEventAttr = true
                    }
                }
            }
        }
        i += 1
    }

    if (!hasLt) return html
    if (!hasUnsafeTag && !hasEventAttr && !hasUnsafeScheme && !hasIframe) return html

    var result = html
    if (hasUnsafeTag) {
        result = UNSAFE_BLOCK_TAG_REGEX.replace(result, "")
        result = UNSAFE_VOID_TAG_REGEX.replace(result, "")
    }
    if (hasEventAttr) {
        result = UNSAFE_EVENT_ATTRIBUTE_REGEX.replace(result, "")
    }
    if (hasUnsafeScheme) {
        result = UNSAFE_URL_ATTRIBUTE_REGEX.replace(result, "")
    }
    if (hasIframe) {
        result = IFRAME_TAG_REGEX.replace(result) { match ->
            val src = SRC_ATTRIBUTE_REGEX.find(match.value)
                ?.groups
                ?.get(2)
                ?.value
                ?.trim()
            if (isTrustedEmbedUrl(src)) match.value else ""
        }
    }
    return result
}

private fun Char.isAsciiLetter(): Boolean = (this in 'a'..'z') || (this in 'A'..'Z')

private fun Char.isTagNameChar(): Boolean =
    (this in 'a'..'z') || (this in 'A'..'Z') || (this in '0'..'9') || this == '_'

private fun matchesUnsafeTagName(html: String, start: Int, firstLower: Char): Boolean {
    val len = html.length
    fun eqTag(tag: String): Boolean =
        html.regionMatches(start, tag, 0, tag.length, ignoreCase = true) &&
            (start + tag.length >= len || !html[start + tag.length].isTagNameChar())
    return when (firstLower) {
        's' -> eqTag("script") || eqTag("style") || eqTag("select")
        't' -> eqTag("template") || eqTag("textarea")
        'o' -> eqTag("object")
        'e' -> eqTag("embed")
        'a' -> eqTag("applet")
        'f' -> eqTag("form")
        'i' -> eqTag("input")
        'b' -> eqTag("button")
        else -> false
    }
}

internal const val DefaultReaderDocumentBaseUrl = "https://self-feed.local/"

internal fun readerDocumentBaseUrl(vararg candidates: String?): String {
    candidates.forEach { candidate ->
        val trimmed = candidate?.trim()?.takeIf { it.isNotBlank() } ?: return@forEach
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return@forEach
        val scheme = uri.scheme?.lowercase()
        if ((scheme == "https" || scheme == "http") && !uri.host.isNullOrBlank()) {
            return trimmed
        }
    }

    return DefaultReaderDocumentBaseUrl
}

private fun Color.toCssHex(): String =
    String.format(Locale.US, "#%06X", 0xFFFFFF and toArgb())

private val UNSAFE_BLOCK_TAG_REGEX = Regex(
    """<\s*(script|style|template|object|embed|applet|form|textarea|select)\b[^>]*>.*?<\s*/\s*\1\s*>""",
    setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL),
)

private val UNSAFE_VOID_TAG_REGEX = Regex(
    """<\s*(script|style|template|object|embed|applet|form|input|button|textarea|select)\b[^>]*?/?>""",
    RegexOption.IGNORE_CASE,
)

private val UNSAFE_EVENT_ATTRIBUTE_REGEX = Regex(
    """\s+on[a-zA-Z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)""",
    RegexOption.IGNORE_CASE,
)

private val UNSAFE_URL_ATTRIBUTE_REGEX = Regex(
    """\s+(href|src|poster)\s*=\s*("[^"]*(?:javascript:|vbscript:|data:text/html)[^"]*"|'[^']*(?:javascript:|vbscript:|data:text/html)[^']*'|[^\s>]*(?:javascript:|vbscript:|data:text/html)[^\s>]*)""",
    RegexOption.IGNORE_CASE,
)

private val IFRAME_TAG_REGEX = Regex(
    """<iframe\b[^>]*>(?:.*?</iframe>)?""",
    setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL),
)

private val SRC_ATTRIBUTE_REGEX = Regex(
    """\bsrc\s*=\s*(["'])(.*?)\1""",
    setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL),
)
