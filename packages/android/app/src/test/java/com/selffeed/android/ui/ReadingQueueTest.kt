package com.selffeed.android.ui

import com.selffeed.android.network.ArticleListItem
import com.selffeed.android.network.ReadingPosition
import com.selffeed.android.network.ReadingSettings
import com.selffeed.android.ui.components.ParagraphAnchors
import org.junit.Assert.assertEquals
import org.junit.Test

class ReadingQueueTest {
    private val first = ArticleListItem(
        id = "a", feedId = "one", feedTitle = "Feed", title = "Headline",
        excerpt = "Report", isRead = false,
    )

    @Test
    fun `only matching stories across feeds collapse and muted rows never enter the reader queue`() {
        val second = first.copy(id = "b", feedId = "two")
        val third = first.copy(id = "c", excerpt = "Other")
        val items = listOf(
            first, second, third, first.copy(id = "d", author = "Muted"),
            third.copy(id = "e", excerpt = "A sponsored report"),
        )
        val settings = ReadingSettings(mutedKeywords = listOf("SPONSORED"), mutedAuthors = listOf("muted"))
        assertEquals(StoryProjection(listOf(first, third), mapOf("a" to 2)), projectStories(items, settings, emptySet()))
        val together = settings.copy(readGroupedCopies = true)
        assertEquals(mapOf("a" to listOf("b")), projectStories(items, together, emptySet()).copies)
        assertEquals(emptyMap<String, List<String>>(), projectStories(items, together, setOf("a")).copies)
        assertEquals(listOf(first, second, third), projectStories(items, settings, setOf("a")).items)
        assertEquals(listOf(first, second, third), projectStories(items, settings.copy(groupDuplicates = false), emptySet()).items)
        assertEquals(2, projectStories(listOf(first, first.copy(id = "repeat")), settings, emptySet()).items.size)
    }

    @Test
    fun `tracked links match without excerpts but repeated headlines within one feed stay visible`() {
        val a = first.copy(canonicalUrl = "https://example.org/story?utm_source=a#top", excerpt = null)
        val b = a.copy(id = "b", feedId = "two", canonicalUrl = "https://example.org/story")
        val different = b.copy(id = "c", title = "New report")
        val repeated = a.copy(id = "d")
        val result = projectStories(listOf(a, b, different, repeated), ReadingSettings(), emptySet())
        assertEquals(listOf(a, different, repeated), result.items)
        assertEquals(mapOf("a" to 2), result.counts)
    }

    @Test
    fun `timed mutes expire at their deadline and leave permanent mutes intact`() {
        val settings = ReadingSettings(
            mutedKeywords = listOf("noise", "draft"), mutedAuthors = listOf("Ada"),
            muteUntil = mapOf("keyword:noise" to 100L, "author:Ada" to 105L),
        )
        assertEquals(settings, settings.activeAt(99))
        assertEquals(listOf("draft"), settings.activeAt(100).mutedKeywords)
        assertEquals(listOf("Ada"), settings.activeAt(100).mutedAuthors)
        assertEquals(emptyList<String>(), settings.activeAt(105).mutedAuthors)
        assertEquals(emptyMap<String, Long>(), settings.activeAt(105).muteUntil)
    }

    @Test
    fun `paragraph anchors survive reflow with fraction fallback for text only`() {
        val layout = ParagraphAnchors().apply { bodyTop = 100; tops = intArrayOf(0, 120, 250) }
        val saved = layout.position(250, 500)
        assertEquals(ReadingPosition(0.5, "android", 1), saved)
        layout.tops = intArrayOf(0, 350, 600)
        assertEquals(450, layout.offset(saved, 1200))
        layout.tops = intArrayOf()
        assertEquals(600, layout.offset(saved, 1200))
    }
}
