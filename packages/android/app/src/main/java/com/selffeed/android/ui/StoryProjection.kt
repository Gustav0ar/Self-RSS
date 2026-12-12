package com.selffeed.android.ui

import com.selffeed.android.network.ArticleListItem
import com.selffeed.android.network.ReadingSettings
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

internal data class StoryProjection(val items: List<ArticleListItem>, val counts: Map<String, Int>, val copies: Map<String, List<String>> = emptyMap())

internal fun List<ArticleListItem>.withoutMuted(settings: ReadingSettings): List<ArticleListItem> {
    val active = settings.activeAt(System.currentTimeMillis())
    if (active.mutedAuthors.isEmpty() && active.mutedKeywords.isEmpty()) return this
    val authors = active.mutedAuthors.map { it.lowercase() }.toSet()
    return filterNot { item ->
        item.author?.trim()?.lowercase() in authors ||
            active.mutedKeywords.any { term ->
                item.title.contains(term, true) || item.excerpt.orEmpty().contains(term, true) ||
                    item.feedTitle.contains(term, true)
            }
    }
}

internal fun projectStories(
    items: List<ArticleListItem>,
    settings: ReadingSettings,
    expanded: Set<String>,
): StoryProjection {
    val filtered = items.withoutMuted(settings)
    if (!settings.groupDuplicates) return StoryProjection(filtered, emptyMap())
    val repeats = filtered.groupingBy { it.title.trim().lowercase() }.eachCount().filterValues { it > 1 }
    if (repeats.isEmpty()) return StoryProjection(filtered, emptyMap())

    // Same identity rule as the web inbox. A reused URL alone is insufficient.
    val links = mutableMapOf<Pair<String, String>, MutableList<ArticleListItem>>()
    val texts = mutableMapOf<Pair<String, String>, MutableList<ArticleListItem>>()
    val groups = mutableListOf<MutableList<ArticleListItem>>()
    for (item in filtered) {
        val title = item.title.trim().lowercase()
        if (title.isEmpty() || title !in repeats) {
            groups.add(mutableListOf(item))
            continue
        }
        val link = item.canonicalUrl?.let(::storyLink)?.let { title to it }
        val text = item.excerpt?.trim()?.takeIf { it.isNotBlank() }?.let { title to it.lowercase() }
        val group = link?.let(links::get) ?: text?.let(texts::get)
        if (group != null && group.none { it.feedId == item.feedId }) {
            group.add(item)
        } else {
            val next = mutableListOf(item)
            groups.add(next)
            if (link != null) links.putIfAbsent(link, next)
            if (text != null) texts.putIfAbsent(text, next)
        }
    }
    val counts = mutableMapOf<String, Int>()
    val copies = mutableMapOf<String, List<String>>()
    val result = buildList {
        for (group in groups) {
            val first = group.first()
            if (group.size > 1) counts[first.id] = group.size
            if (first.id in expanded) addAll(group) else {
                add(first)
                if (settings.readGroupedCopies && group.size > 1) {
                    copies[first.id] = group.drop(1).filterNot { it.isRead }.map { it.id }
                }
            }
        }
    }
    return StoryProjection(if (counts.isEmpty()) filtered else result, counts, copies)
}

private fun storyLink(raw: String): String? {
    val url = raw.toHttpUrlOrNull() ?: return null
    val builder = url.newBuilder().fragment(null)
    for (key in url.queryParameterNames) {
        if (key.startsWith("utm_", true) || key.equals("fbclid", true) || key.equals("gclid", true)) {
            builder.removeAllQueryParameters(key)
        }
    }
    val clean = builder.build()
    return clean.takeIf { it.encodedPath != "/" || !it.query.isNullOrEmpty() }?.toString()
}
