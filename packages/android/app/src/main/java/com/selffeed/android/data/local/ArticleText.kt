package com.selffeed.android.data.local

import com.selffeed.android.network.ArticleDetail
import kotlinx.serialization.json.Json

enum class TextState { READABLE, FAILED, MISSING }

internal fun ArticleDetail.textState() = when {
    hasReadableText() -> TextState.READABLE
    contentStatus == "failed" -> TextState.FAILED
    else -> TextState.MISSING
}

private val storedJson = Json { ignoreUnknownKeys = true }
internal fun storedTextState(payload: String): TextState = runCatching {
    storedJson.decodeFromString(ArticleDetail.serializer(), payload).textState()
}.getOrDefault(TextState.MISSING)

private val NON_TEXT_BLOCK_HINT_REGEX = Regex(
    "<\\s*(?:iframe|video|audio|embed|object|svg|script|style|noscript)\\b",
    RegexOption.IGNORE_CASE,
)
private val NON_TEXT_HTML_BLOCK_REGEX = Regex(
    "<\\s*(iframe|video|audio|embed|object|svg|script|style|noscript)\\b[^>]*>.*?<\\s*/\\s*\\1\\s*>",
    setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL),
)

internal fun ArticleDetail.hasReadableText(): Boolean {
    if (!contentText.isNullOrBlank()) return true
    val html = contentHtml?.takeIf(String::isNotBlank) ?: return false
    return hasReadableHtmlText(html)
}

/** Fast non-Spannable check for visible non-whitespace text outside non-text/media HTML elements. */
private fun hasReadableHtmlText(html: String): Boolean {
    val strippedBlocks = if (NON_TEXT_BLOCK_HINT_REGEX.containsMatchIn(html)) {
        NON_TEXT_HTML_BLOCK_REGEX.replace(html, " ")
    } else {
        html
    }
    var inTag = false
    var i = 0
    val len = strippedBlocks.length
    while (i < len) {
        val ch = strippedBlocks[i]
        if (inTag) {
            if (ch == '>') inTag = false
            i += 1
            continue
        }
        if (ch == '<') {
            inTag = true
            i += 1
            continue
        }
        if (ch == '&') {
            val semi = strippedBlocks.indexOf(';', i + 1)
            if (semi in (i + 2)..(i + 12)) {
                val entity = strippedBlocks.substring(i + 1, semi)
                if (entity.equals("nbsp", ignoreCase = true) ||
                    entity == "#160" ||
                    entity.equals("#xa0", ignoreCase = true) ||
                    entity.equals("ensp", ignoreCase = true) ||
                    entity.equals("emsp", ignoreCase = true) ||
                    entity.equals("thinsp", ignoreCase = true)
                ) {
                    i = semi + 1
                    continue
                }
                // Any other named/numeric entity (e.g. &amp;, &#39;, &mdash;) represents visible text.
                return true
            }
        }
        if (!ch.isWhitespace() && ch != '\u00A0' && ch != '\uFFFC') {
            return true
        }
        i += 1
    }
    return false
}
