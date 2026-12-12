package com.selffeed.android.ui.components

import com.selffeed.android.ui.ReaderAppearance
import androidx.compose.runtime.staticCompositionLocalOf
import kotlinx.coroutines.withContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers

internal data class ReaderHtmlInput(
    val html: String,
    val colors: ReaderHtmlColors,
    val appearance: ReaderAppearance,
    val textScale: Float,
    val baseUrl: String,
    val backgroundColor: Int,
    val articleTitle: String = "",
)

internal data class PreparedReaderHtml(val input: ReaderHtmlInput, val document: String)

private data class ReaderTextCacheKey(
    val html: String?,
    val text: String?,
    val fallback: String?,
    val baseUrl: String?,
    val articleTitle: String,
)

/** Prepares immutable render input without retaining an Activity or renderer. */
internal class ReaderContentPreparer(
    private val dispatcher: CoroutineDispatcher = Dispatchers.Default,
) {
    private val htmlCacheLock = Any()
    private val htmlCache = object : LinkedHashMap<ReaderHtmlInput, PreparedReaderHtml>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<ReaderHtmlInput, PreparedReaderHtml>?): Boolean =
            size > MAX_CACHE_ENTRIES
    }
    private val textCacheLock = Any()
    private val textCache = object : LinkedHashMap<ReaderTextCacheKey, List<ReaderTextBlock>>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<ReaderTextCacheKey, List<ReaderTextBlock>>?): Boolean =
            size > MAX_CACHE_ENTRIES
    }

    suspend fun html(input: ReaderHtmlInput): PreparedReaderHtml = withContext(dispatcher) {
        currentCoroutineContext().ensureActive()
        synchronized(htmlCacheLock) { htmlCache[input] }?.let { return@withContext it }
        val html = input.html.withoutLeadingReaderTitle(input.articleTitle)
        val document = buildReaderHtmlDocument(html, input.colors, input.appearance, input.textScale)
        currentCoroutineContext().ensureActive()
        PreparedReaderHtml(input, document).also { prepared ->
            synchronized(htmlCacheLock) { htmlCache[input] = prepared }
        }
    }

    suspend fun text(
        html: String?,
        text: String?,
        fallback: String?,
        baseUrl: String? = null,
        articleTitle: String = "",
    ): List<ReaderTextBlock> = withContext(dispatcher) {
        currentCoroutineContext().ensureActive()
        val key = ReaderTextCacheKey(html, text, fallback, baseUrl, articleTitle)
        synchronized(textCacheLock) { textCache[key] }?.let { return@withContext it }
        val blocks = readerTextBlocks(html?.withoutLeadingReaderTitle(articleTitle), text, fallback, baseUrl)
        currentCoroutineContext().ensureActive()
        synchronized(textCacheLock) { textCache[key] = blocks }
        blocks
    }

    private companion object {
        const val MAX_CACHE_ENTRIES = 16
    }
}

internal val LocalReaderContentPreparer = staticCompositionLocalOf { ReaderContentPreparer() }
