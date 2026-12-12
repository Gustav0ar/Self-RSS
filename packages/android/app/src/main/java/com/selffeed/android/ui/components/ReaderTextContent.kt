package com.selffeed.android.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.fromHtml
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.text.HtmlCompat
import com.selffeed.android.R
import com.selffeed.android.ui.ReaderAppearance
import kotlinx.coroutines.flow.first
import java.net.URI

/** A distraction-free, media-free representation of an article. */
internal sealed interface ReaderTextBlock {
    val text: String
    val inlineHtml: String?

    data class Heading(
        override val text: String,
        override val inlineHtml: String? = null,
    ) : ReaderTextBlock

    data class Paragraph(
        override val text: String,
        override val inlineHtml: String? = null,
    ) : ReaderTextBlock

    data class Bullet(
        override val text: String,
        override val inlineHtml: String? = null,
    ) : ReaderTextBlock
}

/**
 * Builds readable article blocks for Text mode.
 *
 * HTML is used as structural and inline-formatting input: media containers are
 * removed, while headings, paragraphs, list items, emphasis, inline code, and
 * safe http/https links remain usable. If HTML is unavailable, the API's
 * plain-text snapshot is used instead.
 */
internal fun readerTextBlocks(
    html: String?,
    text: String?,
    fallback: String? = null,
    baseUrl: String? = null,
): List<ReaderTextBlock> {
    val htmlSource = html?.takeIf(String::isNotBlank)
    if (htmlSource != null) {
        return parseReaderHtmlBlocks(htmlSource, baseUrl)
    }
    val plainSource = text?.takeIf(String::isNotBlank) ?: fallback.orEmpty()
    return parsePlainTextBlocks(plainSource)
}

@Composable
internal fun ReaderTextContent(
    documentId: String,
    html: String?,
    text: String?,
    fallback: String?,
    modifier: Modifier = Modifier,
    appearance: ReaderAppearance = ReaderAppearance(),
    documentBaseUrl: String? = null,
    preparer: ReaderContentPreparer = LocalReaderContentPreparer.current,
    articleTitle: String = "",
    onReady: () -> Unit = {},
) {
    val prepared by key(documentId) {
        produceState<List<ReaderTextBlock>?>(null, html, text, fallback, documentBaseUrl, articleTitle, preparer) {
            value = preparer.text(html, text, fallback, documentBaseUrl, articleTitle)
        }
    }
    val blocks = prepared
    var readyReported by remember(documentId, blocks) { mutableStateOf(false) }
    val latestOnReady by rememberUpdatedState(onReady)
    LaunchedEffect(documentId, blocks) {
        if (blocks == null) return@LaunchedEffect
        snapshotFlow { readyReported }.first { it }
        latestOnReady()
    }
    val paragraphStyle = MaterialTheme.typography.bodyLarge.copy(
        fontFamily = appearance.font.composeFontFamily,
        fontSize = appearance.boundedTextSizeSp.sp,
        lineHeight = (appearance.boundedTextSizeSp * 1.72f).sp,
        letterSpacing = 0.1.sp,
    )
    val headingStyle = MaterialTheme.typography.titleLarge.copy(
        fontFamily = appearance.font.composeFontFamily,
        fontSize = (appearance.boundedTextSizeSp * 1.18f).coerceIn(18f, 30f).sp,
        lineHeight = (appearance.boundedTextSizeSp * 1.34f).coerceIn(24f, 40f).sp,
        fontWeight = FontWeight.SemiBold,
    )
    val context = LocalContext.current
    val customTabsPrewarmer = LocalCustomTabsPrewarmer.current
    val linkColor = MaterialTheme.colorScheme.primary
    val linkStyles = remember(linkColor) {
        TextLinkStyles(
            style = SpanStyle(
                color = linkColor,
                textDecoration = TextDecoration.Underline,
            ),
        )
    }
    val linkInteractionListener = remember(context, customTabsPrewarmer) {
        LinkInteractionListener { link ->
            val url = (link as? LinkAnnotation.Url)?.url ?: return@LinkInteractionListener
            openExternalUrl(context, url, session = customTabsPrewarmer?.session)
        }
    }

    // Keep the body layout present during preparation. Returning no node here
    // leaves the Rich-to-Text transition without a replacement layout child.
    SelectionContainer {
        Column(
            modifier = modifier
                .fillMaxWidth()
                .then(if (blocks != null) Modifier.testTag("reader-text-content") else Modifier)
                .onGloballyPositioned {
                    if (blocks != null && !readyReported) {
                        readyReported = true
                    }
                },
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            if (blocks == null) return@Column
            if (blocks.isEmpty()) {
                Text(
                    text = stringResource(R.string.reader_no_text_content),
                    style = paragraphStyle,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            blocks.forEach { block ->
                when (block) {
                    is ReaderTextBlock.Heading -> ReaderBlockText(
                        block = block,
                        style = headingStyle,
                        color = MaterialTheme.colorScheme.onSurface,
                        linkStyles = linkStyles,
                        linkInteractionListener = linkInteractionListener,
                    )

                    is ReaderTextBlock.Paragraph -> ReaderBlockText(
                        block = block,
                        style = paragraphStyle,
                        color = MaterialTheme.colorScheme.onSurface,
                        linkStyles = linkStyles,
                        linkInteractionListener = linkInteractionListener,
                    )

                    is ReaderTextBlock.Bullet -> Row(
                        verticalAlignment = Alignment.Top,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        DisableSelection {
                            Text(
                                text = "•",
                                style = paragraphStyle,
                                color = MaterialTheme.colorScheme.primary,
                            )
                            Spacer(modifier = Modifier.width(10.dp))
                        }
                        ReaderBlockText(
                            block = block,
                            style = paragraphStyle,
                            color = MaterialTheme.colorScheme.onSurface,
                            linkStyles = linkStyles,
                            linkInteractionListener = linkInteractionListener,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ReaderBlockText(
    block: ReaderTextBlock,
    style: TextStyle,
    color: Color,
    linkStyles: TextLinkStyles,
    linkInteractionListener: LinkInteractionListener,
    modifier: Modifier = Modifier,
) {
    val inlineHtml = block.inlineHtml
    if (inlineHtml == null) {
        Text(
            text = block.text,
            style = style,
            color = color,
            modifier = modifier,
        )
    } else {
        val annotated = remember(inlineHtml, linkStyles, linkInteractionListener) {
            AnnotatedString.fromHtml(
                htmlString = inlineHtml,
                linkStyles = linkStyles,
                linkInteractionListener = linkInteractionListener,
            )
        }
        Text(
            text = annotated,
            style = style,
            color = color,
            modifier = modifier,
        )
    }
}

private const val BLOCK_NONE = 0
private const val BLOCK_PARAGRAPH = 1
private const val BLOCK_HEADING = 2
private const val BLOCK_BULLET = 3

private const val TAG_OTHER = 0
private const val TAG_VOID_MEDIA = 1
private const val TAG_HEADING = 2
private const val TAG_LI = 3
private const val TAG_BR = 4
private const val TAG_BLOCK_BREAK = 5
private const val TAG_A = 6
private const val TAG_CODE = 7
private const val TAG_SKIP_BASE = 100
private const val TAG_INLINE_BASE = 200

private val SKIP_TAG_NAMES = arrayOf(
    "figure", "picture", "video", "audio", "iframe", "object", "embed",
    "svg", "canvas", "script", "style", "template", "noscript",
)

private val INLINE_OPEN_TAGS = arrayOf(
    "<b>", "<strong>", "<i>", "<em>", "<u>", "<s>", "<del>", "<tt>", "<sub>", "<sup>",
)

private val INLINE_CLOSE_TAGS = arrayOf(
    "</b>", "</strong>", "</i>", "</em>", "</u>", "</s>", "</del>", "</tt>", "</sub>", "</sup>",
)

private fun asciiLower(ch: Char): Char = if (ch in 'A'..'Z') (ch.code + 32).toChar() else ch

/** Zero-allocation tag classifier over `html[start..end)`. */
private fun classifyTag(html: String, start: Int, end: Int): Int {
    val len = end - start
    if (len <= 0) return TAG_OTHER
    val c0 = asciiLower(html[start])
    return when (len) {
        1 -> when (c0) {
            'p' -> TAG_BLOCK_BREAK
            'a' -> TAG_A
            'b' -> TAG_INLINE_BASE + 0
            'i' -> TAG_INLINE_BASE + 2
            'u' -> TAG_INLINE_BASE + 4
            's' -> TAG_INLINE_BASE + 5
            else -> TAG_OTHER
        }
        2 -> {
            val c1 = asciiLower(html[start + 1])
            when (c0) {
                'h' -> when {
                    c1 in '1'..'6' -> TAG_HEADING
                    c1 == 'r' -> TAG_BLOCK_BREAK
                    else -> TAG_OTHER
                }
                'l' -> if (c1 == 'i') TAG_LI else TAG_OTHER
                'b' -> if (c1 == 'r') TAG_BR else TAG_OTHER
                'd' -> if (c1 == 'd' || c1 == 'l' || c1 == 't') TAG_BLOCK_BREAK else TAG_OTHER
                'o' -> if (c1 == 'l') TAG_BLOCK_BREAK else TAG_OTHER
                'u' -> if (c1 == 'l') TAG_BLOCK_BREAK else TAG_OTHER
                't' -> when (c1) {
                    'd', 'h', 'r' -> TAG_BLOCK_BREAK
                    't' -> TAG_INLINE_BASE + 7
                    else -> TAG_OTHER
                }
                'e' -> if (c1 == 'm') TAG_INLINE_BASE + 3 else TAG_OTHER
                else -> TAG_OTHER
            }
        }
        3 -> when (c0) {
            'd' -> when {
                html.regionMatches(start, "div", 0, 3, ignoreCase = true) -> TAG_BLOCK_BREAK
                html.regionMatches(start, "del", 0, 3, ignoreCase = true) -> TAG_INLINE_BASE + 6
                else -> TAG_OTHER
            }
            'i' -> if (html.regionMatches(start, "img", 0, 3, ignoreCase = true)) TAG_VOID_MEDIA else TAG_OTHER
            'p' -> if (html.regionMatches(start, "pre", 0, 3, ignoreCase = true)) TAG_BLOCK_BREAK else TAG_OTHER
            's' -> when {
                html.regionMatches(start, "svg", 0, 3, ignoreCase = true) -> TAG_SKIP_BASE + 7
                html.regionMatches(start, "sub", 0, 3, ignoreCase = true) -> TAG_INLINE_BASE + 8
                html.regionMatches(start, "sup", 0, 3, ignoreCase = true) -> TAG_INLINE_BASE + 9
                else -> TAG_OTHER
            }
            else -> TAG_OTHER
        }
        4 -> when (c0) {
            'c' -> if (html.regionMatches(start, "code", 0, 4, ignoreCase = true)) TAG_CODE else TAG_OTHER
            'm' -> if (html.regionMatches(start, "main", 0, 4, ignoreCase = true)) TAG_BLOCK_BREAK else TAG_OTHER
            else -> TAG_OTHER
        }
        5 -> when (c0) {
            'a' -> when {
                html.regionMatches(start, "aside", 0, 5, ignoreCase = true) -> TAG_BLOCK_BREAK
                html.regionMatches(start, "audio", 0, 5, ignoreCase = true) -> TAG_SKIP_BASE + 3
                else -> TAG_OTHER
            }
            'e' -> if (html.regionMatches(start, "embed", 0, 5, ignoreCase = true)) TAG_SKIP_BASE + 6 else TAG_OTHER
            's' -> if (html.regionMatches(start, "style", 0, 5, ignoreCase = true)) TAG_SKIP_BASE + 10 else TAG_OTHER
            't' -> when {
                html.regionMatches(start, "table", 0, 5, ignoreCase = true) -> TAG_BLOCK_BREAK
                html.regionMatches(start, "tbody", 0, 5, ignoreCase = true) -> TAG_BLOCK_BREAK
                html.regionMatches(start, "tfoot", 0, 5, ignoreCase = true) -> TAG_BLOCK_BREAK
                html.regionMatches(start, "thead", 0, 5, ignoreCase = true) -> TAG_BLOCK_BREAK
                html.regionMatches(start, "track", 0, 5, ignoreCase = true) -> TAG_VOID_MEDIA
                else -> TAG_OTHER
            }
            'v' -> if (html.regionMatches(start, "video", 0, 5, ignoreCase = true)) TAG_SKIP_BASE + 2 else TAG_OTHER
            else -> TAG_OTHER
        }
        6 -> when (c0) {
            'c' -> if (html.regionMatches(start, "canvas", 0, 6, ignoreCase = true)) TAG_SKIP_BASE + 8 else TAG_OTHER
            'f' -> when {
                html.regionMatches(start, "figure", 0, 6, ignoreCase = true) -> TAG_SKIP_BASE + 0
                html.regionMatches(start, "footer", 0, 6, ignoreCase = true) -> TAG_BLOCK_BREAK
                else -> TAG_OTHER
            }
            'h' -> if (html.regionMatches(start, "header", 0, 6, ignoreCase = true)) TAG_BLOCK_BREAK else TAG_OTHER
            'i' -> if (html.regionMatches(start, "iframe", 0, 6, ignoreCase = true)) TAG_SKIP_BASE + 4 else TAG_OTHER
            'o' -> if (html.regionMatches(start, "object", 0, 6, ignoreCase = true)) TAG_SKIP_BASE + 5 else TAG_OTHER
            's' -> when {
                html.regionMatches(start, "strong", 0, 6, ignoreCase = true) -> TAG_INLINE_BASE + 1
                html.regionMatches(start, "script", 0, 6, ignoreCase = true) -> TAG_SKIP_BASE + 9
                html.regionMatches(start, "source", 0, 6, ignoreCase = true) -> TAG_VOID_MEDIA
                else -> TAG_OTHER
            }
            else -> TAG_OTHER
        }
        7 -> when (c0) {
            'a' -> when {
                html.regionMatches(start, "article", 0, 7, ignoreCase = true) -> TAG_BLOCK_BREAK
                html.regionMatches(start, "address", 0, 7, ignoreCase = true) -> TAG_BLOCK_BREAK
                else -> TAG_OTHER
            }
            'c' -> if (html.regionMatches(start, "caption", 0, 7, ignoreCase = true)) TAG_BLOCK_BREAK else TAG_OTHER
            'p' -> if (html.regionMatches(start, "picture", 0, 7, ignoreCase = true)) TAG_SKIP_BASE + 1 else TAG_OTHER
            's' -> if (html.regionMatches(start, "section", 0, 7, ignoreCase = true)) TAG_BLOCK_BREAK else TAG_OTHER
            else -> TAG_OTHER
        }
        8 -> when (c0) {
            'n' -> if (html.regionMatches(start, "noscript", 0, 8, ignoreCase = true)) TAG_SKIP_BASE + 12 else TAG_OTHER
            't' -> if (html.regionMatches(start, "template", 0, 8, ignoreCase = true)) TAG_SKIP_BASE + 11 else TAG_OTHER
            else -> TAG_OTHER
        }
        10 -> if (c0 == 'b' && html.regionMatches(start, "blockquote", 0, 10, ignoreCase = true)) TAG_BLOCK_BREAK else TAG_OTHER
        else -> TAG_OTHER
    }
}

private fun isReaderWhitespace(ch: Char): Boolean =
    if (ch <= ' ') {
        ch == ' ' || ch == '\n' || ch == '\r' || ch == '\t' || ch == '\u000C'
    } else if (ch < '\u007F') {
        false
    } else {
        ch == '\u00A0' || ch.isWhitespace()
    }

/**
 * Single-pass streaming HTML-to-blocks parser using `indexOf('<')` scanning,
 * zero-allocation tag classification, bulk ASCII run copying, and lazy inline HTML buffering.
 */
private fun parseReaderHtmlBlocks(html: String, baseUrl: String?): List<ReaderTextBlock> {
    val baseUri = baseUrl?.takeIf(String::isNotBlank)?.let { runCatching { URI(it) }.getOrNull() }
    val len = html.length
    val blocks = ArrayList<ReaderTextBlock>(32)
    val plainBuf = StringBuilder(256)
    val inlineBuf = StringBuilder(256)
    val openAnchorStack = ArrayDeque<Boolean>()

    var blockKind = BLOCK_NONE
    var hasInlineTags = false
    var plainHasEscapable = false
    var plainTrailingSpace = false
    var inlineTrailingSpace = false
    var skipTag: String? = null
    var skipDepth = 0

    fun trimEndSpace(sb: StringBuilder) {
        while (sb.isNotEmpty() && sb[sb.length - 1] == ' ') {
            sb.setLength(sb.length - 1)
        }
    }

    fun ensureInlineMode() {
        if (hasInlineTags) return
        hasInlineTags = true
        if (!plainHasEscapable) {
            inlineBuf.append(plainBuf)
        } else {
            for (idx in 0 until plainBuf.length) {
                when (val c = plainBuf[idx]) {
                    '&' -> inlineBuf.append("&amp;")
                    '<' -> inlineBuf.append("&lt;")
                    '>' -> inlineBuf.append("&gt;")
                    else -> inlineBuf.append(c)
                }
            }
        }
        inlineTrailingSpace = plainTrailingSpace
    }

    fun appendTextRange(start: Int, end: Int) {
        if (start >= end) return
        var i = start
        while (i < end) {
            val runStart = i
            while (i < end) {
                val c = html[i]
                if (c > ' ' && c != '&' && c != '>' && c < '\u007F') {
                    i += 1
                } else {
                    break
                }
            }
            if (i > runStart) {
                plainBuf.append(html, runStart, i)
                plainTrailingSpace = false
                if (hasInlineTags) {
                    inlineBuf.append(html, runStart, i)
                    inlineTrailingSpace = false
                }
                if (i >= end) break
            }
            val ch = html[i]
            if (ch == '\uFFFC') {
                i += 1
                continue
            }
            if (isReaderWhitespace(ch)) {
                if (plainBuf.isNotEmpty() && !plainTrailingSpace) {
                    plainBuf.append(' ')
                    plainTrailingSpace = true
                }
                if (hasInlineTags && inlineBuf.isNotEmpty() && !inlineTrailingSpace) {
                    inlineBuf.append(' ')
                    inlineTrailingSpace = true
                }
                i += 1
                continue
            }
            if (ch == '&') {
                val semi = html.indexOf(';', i + 1)
                if (semi in (i + 2)..minOf(end - 1, i + 12)) {
                    val decoded = decodeHtmlEntity(html, i + 1, semi)
                    if (decoded != null) {
                        for (c in decoded) {
                            if (c == '\uFFFC') continue
                            if (c == ' ' || c == '\u00A0' || isReaderWhitespace(c)) {
                                if (plainBuf.isNotEmpty() && !plainTrailingSpace) {
                                    plainBuf.append(' ')
                                    plainTrailingSpace = true
                                }
                            } else {
                                if (c == '&' || c == '<' || c == '>') plainHasEscapable = true
                                plainBuf.append(c)
                                plainTrailingSpace = false
                            }
                        }
                        if (hasInlineTags) {
                            inlineBuf.append(html, i, semi + 1)
                            inlineTrailingSpace = false
                        }
                        i = semi + 1
                        continue
                    }
                }
                plainHasEscapable = true
            } else if (ch == '>') {
                plainHasEscapable = true
            }
            plainBuf.append(ch)
            plainTrailingSpace = false
            if (hasInlineTags) {
                inlineBuf.append(ch)
                inlineTrailingSpace = false
            }
            i += 1
        }
    }

    fun flushBlock() {
        trimEndSpace(plainBuf)
        if (plainBuf.isEmpty()) {
            if (hasInlineTags) inlineBuf.setLength(0)
            openAnchorStack.clear()
            hasInlineTags = false
            plainHasEscapable = false
            plainTrailingSpace = false
            inlineTrailingSpace = false
            if (blockKind == BLOCK_PARAGRAPH) blockKind = BLOCK_NONE
            return
        }
        if (hasInlineTags) {
            while (openAnchorStack.isNotEmpty()) {
                if (openAnchorStack.removeLast()) inlineBuf.append("</a>")
            }
            trimEndSpace(inlineBuf)
        } else {
            openAnchorStack.clear()
        }
        val plainText = plainBuf.toString()
        val inlineHtml = if (hasInlineTags) inlineBuf.toString() else null
        when (blockKind) {
            BLOCK_HEADING -> blocks += ReaderTextBlock.Heading(plainText, inlineHtml)
            BLOCK_BULLET -> blocks += ReaderTextBlock.Bullet(plainText, inlineHtml)
            else -> {
                if (inlineHtml != null) {
                    blocks += ReaderTextBlock.Paragraph(plainText, inlineHtml)
                } else {
                    splitLongReaderParagraph(plainText).forEach { blocks += ReaderTextBlock.Paragraph(it) }
                }
            }
        }
        plainBuf.setLength(0)
        if (hasInlineTags) inlineBuf.setLength(0)
        openAnchorStack.clear()
        hasInlineTags = false
        plainHasEscapable = false
        plainTrailingSpace = false
        inlineTrailingSpace = false
        blockKind = BLOCK_NONE
    }

    var pos = 0
    while (pos < len) {
        val lt = html.indexOf('<', pos)
        if (lt < 0) {
            if (skipTag == null) appendTextRange(pos, len)
            break
        }
        if (skipTag == null && lt > pos) {
            appendTextRange(pos, lt)
        }
        // HTML comment: <!-- ... -->
        if (lt + 3 < len && html[lt + 1] == '!' && html[lt + 2] == '-' && html[lt + 3] == '-') {
            val endComment = html.indexOf("-->", lt + 4)
            pos = if (endComment >= 0) endComment + 3 else len
            continue
        }
        val gt = html.indexOf('>', lt + 1)
        if (gt < 0) {
            if (skipTag == null) appendTextRange(lt, len)
            break
        }
        pos = gt + 1

        // Parse tag name range in-place without String allocation
        var cursor = lt + 1
        while (cursor < gt && html[cursor] <= ' ') cursor += 1
        var isClosing = false
        if (cursor < gt && html[cursor] == '/') {
            isClosing = true
            cursor += 1
            while (cursor < gt && html[cursor] <= ' ') cursor += 1
        }
        val nameStart = cursor
        while (cursor < gt) {
            val c = html[cursor]
            if ((c in 'a'..'z') || (c in 'A'..'Z') || (c in '0'..'9')) cursor += 1 else break
        }
        if (cursor == nameStart) continue
        val isSelfClosing = !isClosing && gt > cursor && html[gt - 1] == '/'

        val activeSkip = skipTag
        if (activeSkip != null) {
            if (cursor - nameStart == activeSkip.length &&
                html.regionMatches(nameStart, activeSkip, 0, activeSkip.length, ignoreCase = true)
            ) {
                if (isClosing) {
                    skipDepth -= 1
                    if (skipDepth <= 0) {
                        skipTag = null
                        skipDepth = 0
                    }
                } else if (!isSelfClosing) {
                    skipDepth += 1
                }
            }
            continue
        }

        val tagId = classifyTag(html, nameStart, cursor)
        when {
            tagId == TAG_OTHER -> Unit

            tagId in TAG_SKIP_BASE until (TAG_SKIP_BASE + SKIP_TAG_NAMES.size) -> {
                val skipName = SKIP_TAG_NAMES[tagId - TAG_SKIP_BASE]
                flushBlock()
                if (!isClosing && !isSelfClosing && hasClosingTagAhead(html, skipName, pos)) {
                    skipTag = skipName
                    skipDepth = 1
                }
            }

            tagId == TAG_VOID_MEDIA -> {
                flushBlock()
            }

            tagId == TAG_HEADING -> {
                if (isClosing) {
                    flushBlock()
                } else {
                    flushBlock()
                    blockKind = BLOCK_HEADING
                }
            }

            tagId == TAG_LI -> {
                if (isClosing) {
                    flushBlock()
                } else {
                    flushBlock()
                    blockKind = BLOCK_BULLET
                }
            }

            tagId == TAG_BR -> {
                if (blockKind == BLOCK_HEADING || blockKind == BLOCK_BULLET) {
                    flushBlock()
                } else if (plainBuf.isNotEmpty() && !plainTrailingSpace) {
                    plainBuf.append(' ')
                    plainTrailingSpace = true
                    if (hasInlineTags && inlineBuf.isNotEmpty() && !inlineTrailingSpace) {
                        inlineBuf.append(' ')
                        inlineTrailingSpace = true
                    }
                }
            }

            tagId == TAG_BLOCK_BREAK -> {
                // Preserve headings/bullets that wrap inner <p> or <div> elements (e.g. <li><p>...</p></li>).
                if ((blockKind == BLOCK_HEADING || blockKind == BLOCK_BULLET) && plainBuf.isEmpty()) {
                    // Keep active heading/bullet kind until content arrives.
                } else {
                    flushBlock()
                }
            }

            tagId == TAG_A -> {
                if (!isClosing) {
                    val safeHref = extractHrefAttributeRange(html, cursor, gt)
                        ?.let { resolveSafeHttpUrl(it, baseUri) }
                    if (safeHref != null) {
                        openAnchorStack.addLast(true)
                        ensureInlineMode()
                        inlineBuf.append("<a href=\"").append(escapeHtmlAttribute(safeHref)).append("\">")
                    } else {
                        openAnchorStack.addLast(false)
                    }
                } else if (openAnchorStack.isNotEmpty() && openAnchorStack.removeLast()) {
                    inlineBuf.append("</a>")
                }
            }

            tagId == TAG_CODE -> {
                ensureInlineMode()
                inlineBuf.append(if (isClosing) "</tt>" else "<tt>")
            }

            tagId >= TAG_INLINE_BASE -> {
                val idx = tagId - TAG_INLINE_BASE
                ensureInlineMode()
                inlineBuf.append(if (isClosing) INLINE_CLOSE_TAGS[idx] else INLINE_OPEN_TAGS[idx])
            }
        }
    }
    flushBlock()
    return blocks
}

private fun hasClosingTagAhead(html: String, tagName: String, fromIndex: Int): Boolean {
    var search = fromIndex
    val len = html.length
    val tagLen = tagName.length
    while (search < len) {
        val idx = html.indexOf("</", search)
        if (idx < 0) return false
        var c = idx + 2
        while (c < len && html[c].isWhitespace()) c += 1
        if (c + tagLen <= len && html.regionMatches(c, tagName, 0, tagLen, ignoreCase = true)) {
            val after = c + tagLen
            if (after < len && (html[after] == '>' || html[after].isWhitespace())) return true
        }
        search = idx + 2
    }
    return false
}

/** Zero-regex `href` attribute extractor over `html[start..end)`. */
private fun extractHrefAttributeRange(html: String, start: Int, end: Int): String? {
    var i = start
    while (i < end) {
        while (i < end && (html[i].isWhitespace() || html[i] == '/')) i += 1
        if (i >= end) return null
        val nameStart = i
        while (i < end && html[i] != '=' && !html[i].isWhitespace() && html[i] != '/') i += 1
        val nameEnd = i
        while (i < end && html[i].isWhitespace()) i += 1
        if (i >= end || html[i] != '=') continue
        i += 1
        while (i < end && html[i].isWhitespace()) i += 1
        if (i >= end) return null
        val quote = html[i]
        val valStart: Int
        val valEnd: Int
        if (quote == '"' || quote == '\'') {
            i += 1
            valStart = i
            val close = html.indexOf(quote, i)
            valEnd = if (close in i until end) close else end
            i = if (close in i until end) close + 1 else end
        } else {
            valStart = i
            while (i < end && !html[i].isWhitespace() && html[i] != '"' && html[i] != '\'' && html[i] != '`') {
                i += 1
            }
            valEnd = i
        }
        if (nameEnd - nameStart == 4 && html.regionMatches(nameStart, "href", 0, 4, ignoreCase = true)) {
            if (valEnd <= valStart) return null
            val raw = html.substring(valStart, valEnd)
            val decoded = if (raw.contains('&')) decodeEntitiesInText(raw) else raw
            return decoded.trim().takeIf(String::isNotBlank)
        }
    }
    return null
}

private fun decodeEntitiesInText(text: String): String {
    val len = text.length
    val sb = StringBuilder(len)
    var i = 0
    while (i < len) {
        val ch = text[i]
        if (ch == '&') {
            val semi = text.indexOf(';', i + 1)
            if (semi in (i + 2)..minOf(len - 1, i + 12)) {
                val decoded = decodeHtmlEntity(text, i + 1, semi)
                if (decoded != null) {
                    sb.append(decoded)
                    i = semi + 1
                    continue
                }
            }
        }
        sb.append(ch)
        i += 1
    }
    return sb.toString()
}

private fun decodeHtmlEntity(source: String, start: Int, end: Int): String? {
    val len = end - start
    if (len <= 0) return null
    if (source[start] == '#') {
        val codePoint = if (start + 1 < end && (source[start + 1] == 'x' || source[start + 1] == 'X')) {
            source.substring(start + 2, end).toIntOrNull(16)
        } else {
            source.substring(start + 1, end).toIntOrNull(10)
        } ?: return null
        if (codePoint == 0xA0) return " "
        return if (Character.isValidCodePoint(codePoint)) String(Character.toChars(codePoint)) else null
    }
    // Fast zero-allocation lookup for common HTML entities
    when (len) {
        2 -> {
            if (source.regionMatches(start, "lt", 0, 2, ignoreCase = true)) return "<"
            if (source.regionMatches(start, "gt", 0, 2, ignoreCase = true)) return ">"
        }
        3 -> {
            if (source.regionMatches(start, "amp", 0, 3, ignoreCase = true)) return "&"
        }
        4 -> {
            if (source.regionMatches(start, "nbsp", 0, 4, ignoreCase = true)) return " "
            if (source.regionMatches(start, "quot", 0, 4, ignoreCase = true)) return "\""
            if (source.regionMatches(start, "apos", 0, 4, ignoreCase = true)) return "'"
        }
        5 -> {
            if (source.regionMatches(start, "rsquo", 0, 5, ignoreCase = true)) return "\u2019"
            if (source.regionMatches(start, "lsquo", 0, 5, ignoreCase = true)) return "\u2018"
            if (source.regionMatches(start, "ldquo", 0, 5, ignoreCase = true)) return "\u201C"
            if (source.regionMatches(start, "rdquo", 0, 5, ignoreCase = true)) return "\u201D"
            if (source.regionMatches(start, "mdash", 0, 5, ignoreCase = true)) return "\u2014"
            if (source.regionMatches(start, "ndash", 0, 5, ignoreCase = true)) return "\u2013"
        }
        6 -> {
            if (source.regionMatches(start, "hellip", 0, 6, ignoreCase = true)) return "\u2026"
        }
    }
    val name = source.substring(start, end)
    return COMMON_HTML_ENTITIES[name] ?: COMMON_HTML_ENTITIES[name.lowercase()] ?: run {
        val fallback = HtmlCompat.fromHtml("&$name;", HtmlCompat.FROM_HTML_MODE_LEGACY).toString()
        if (fallback == "&$name;") null else fallback
    }
}

private val COMMON_HTML_ENTITIES = mapOf(
    "amp" to "&",
    "lt" to "<",
    "gt" to ">",
    "quot" to "\"",
    "apos" to "'",
    "nbsp" to " ",
    "ndash" to "\u2013",
    "mdash" to "\u2014",
    "lsquo" to "\u2018",
    "rsquo" to "\u2019",
    "ldquo" to "\u201C",
    "rdquo" to "\u201D",
    "hellip" to "\u2026",
    "copy" to "\u00A9",
    "reg" to "\u00AE",
    "trade" to "\u2122",
    "bull" to "\u2022",
    "middot" to "\u00B7",
    "times" to "\u00D7",
    "minus" to "\u2212",
    "laquo" to "\u00AB",
    "raquo" to "\u00BB",
    "ensp" to " ",
    "emsp" to " ",
    "thinsp" to " ",
)

private fun resolveSafeHttpUrl(href: String, baseUri: URI?): String? {
    val resolved = if (
        href.startsWith("http://", ignoreCase = true) ||
        href.startsWith("https://", ignoreCase = true)
    ) {
        href
    } else if (baseUri != null) {
        runCatching { baseUri.resolve(href).toString() }.getOrNull()
    } else {
        null
    } ?: return null
    return resolved.takeIf {
        it.startsWith("http://", ignoreCase = true) || it.startsWith("https://", ignoreCase = true)
    }
}

private fun escapeHtmlAttribute(value: String): String =
    value
        .replace("&", "&amp;")
        .replace("\"", "&quot;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")

private val leadingWrapper = Regex(
    """(?is)[\s\u00a0]+|&nbsp;|<!--.*?-->|</?(?:article|main|section|header|div|p|span|a)(?:\s[^<>]*)?>""",
)
private val leadingHeading = Regex("""(?is)<(h[1-6])(?:\s[^<>]*)?>(.*?)</\1\s*>""")
private val titleFormatting = Regex("""(?i)</?(?:a|span|em|strong|b|i|u|code|small|mark|sup|sub)(?:\s[^<>]*)?>""")

/** Only a leading text heading can duplicate the native title. Leave media and later sections intact. */
internal fun String.withoutLeadingReaderTitle(title: String): String {
    if (title.isBlank()) return this
    var start = 0
    while (true) {
        val wrapper = leadingWrapper.matchAt(this, start) ?: break
        start = wrapper.range.last + 1
    }
    val heading = leadingHeading.matchAt(this, start) ?: return this
    val text = titleFormatting.replace(heading.groupValues[2], "")
    if ('<' in text) return this
    val visible = decodeEntitiesInText(text).normalizeReaderText()
    return if (visible.equals(title.normalizeReaderText(), ignoreCase = true)) removeRange(heading.range) else this
}

private fun parsePlainTextBlocks(source: String): List<ReaderTextBlock> {
    val blocks = mutableListOf<ReaderTextBlock>()
    val paragraphLines = mutableListOf<String>()

    fun flushParagraph() {
        val paragraph = paragraphLines.joinToString(" ").normalizeReaderText()
        paragraphLines.clear()
        if (paragraph.isBlank()) return
        splitLongReaderParagraph(paragraph).forEach { blocks += ReaderTextBlock.Paragraph(it) }
    }

    source.lineSequence().forEach { rawLine ->
        val line = rawLine.trim()
        when {
            line.isBlank() -> flushParagraph()
            else -> paragraphLines += line
        }
    }
    flushParagraph()

    return blocks
}

private fun String.normalizeReaderText(): String {
    if (isEmpty()) return this
    var start = 0
    var end = length
    while (start < end && this[start].isWhitespace()) start += 1
    while (end > start && this[end - 1].isWhitespace()) end -= 1
    if (start == end) return ""
    val sb = StringBuilder(end - start)
    var prevSpace = false
    for (i in start until end) {
        val ch = this[i]
        if (ch.isWhitespace()) {
            if (!prevSpace) {
                sb.append(' ')
                prevSpace = true
            }
        } else {
            sb.append(ch)
            prevSpace = false
        }
    }
    return sb.toString()
}

private fun splitLongReaderParagraph(paragraph: String): List<String> {
    if (paragraph.length <= READER_IDEAL_PARAGRAPH_LENGTH) return listOf(paragraph)

    val chunks = mutableListOf<String>()
    val current = StringBuilder()
    paragraph.split(' ').filter(String::isNotBlank).forEach { word ->
        if (current.isNotEmpty()) current.append(' ')
        current.append(word)

        val canBreakAtSentence = current.length >= READER_MIN_PARAGRAPH_LENGTH &&
            word.lastOrNull() in READER_SENTENCE_ENDINGS
        if (canBreakAtSentence || current.length >= READER_MAX_PARAGRAPH_LENGTH) {
            chunks += current.toString()
            current.clear()
        }
    }
    if (current.isNotEmpty()) chunks += current.toString()

    return chunks
}

private const val READER_MIN_PARAGRAPH_LENGTH = 280
private const val READER_IDEAL_PARAGRAPH_LENGTH = 520
private const val READER_MAX_PARAGRAPH_LENGTH = 640
private val READER_SENTENCE_ENDINGS = setOf('.', '!', '?', '…')
