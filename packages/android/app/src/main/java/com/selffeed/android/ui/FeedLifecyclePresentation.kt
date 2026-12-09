package com.selffeed.android.ui

import com.selffeed.android.R
import com.selffeed.android.network.FeedWithCounts
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

data class FeedLifecyclePresentation(
    val title: PresentationText,
    val detail: PresentationText,
    val refreshBlocked: Boolean,
    val refreshGuidance: PresentationText? = null,
    val discoveryRequired: Boolean = false,
    val canCancelReplacement: Boolean = false,
)

private val localizedDateTimeFormatters = ConcurrentHashMap<Pair<Locale, ZoneId>, DateTimeFormatter>()

private fun localizedShortDateTimeFormatter(): DateTimeFormatter {
    val key = Locale.getDefault() to ZoneId.systemDefault()
    return localizedDateTimeFormatters.computeIfAbsent(key) { (locale, zone) ->
        DateTimeFormatter.ofLocalizedDateTime(FormatStyle.SHORT)
            .withLocale(locale)
            .withZone(zone)
    }
}

fun feedLifecyclePresentation(feed: FeedWithCounts, nowEpochMillis: Long = System.currentTimeMillis()): FeedLifecyclePresentation? {
    val lifecycle = feed.lifecycleStatus ?: feed.syncStatus
    // Fast-path healthy feeds without parsing timestamps or resolving formatters.
    if (lifecycle == "active" || lifecycle == "idle") return null
    return when (lifecycle) {
        "pending" -> FeedLifecyclePresentation(
            title = PresentationText.resource(R.string.feed_lifecycle_validation_queued_title),
            detail = PresentationText.resource(R.string.feed_lifecycle_validation_queued_detail),
            refreshBlocked = true,
            refreshGuidance = PresentationText.resource(R.string.feed_lifecycle_validation_queued_guidance),
        )
        "replacement_pending" -> FeedLifecyclePresentation(
            title = PresentationText.resource(R.string.feed_lifecycle_replacement_title),
            detail = PresentationText.resource(R.string.feed_lifecycle_replacement_detail),
            refreshBlocked = true,
            refreshGuidance = PresentationText.resource(R.string.feed_lifecycle_replacement_guidance),
            canCancelReplacement = true,
        )
        "discovery_required" -> FeedLifecyclePresentation(
            title = PresentationText.resource(R.string.feed_lifecycle_discovery_title),
            detail = PresentationText.resource(R.string.feed_lifecycle_discovery_detail),
            refreshBlocked = true,
            refreshGuidance = PresentationText.resource(R.string.feed_lifecycle_discovery_guidance),
            discoveryRequired = true,
            canCancelReplacement = feed.sourceId != null && feed.pendingSourceId != null,
        )
        "backoff" -> {
            val nextEligible = feed.nextEligibleFetchAt?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() }
            val waiting = nextEligible != null && nextEligible > nowEpochMillis
            val nextEligibleLabel = if (waiting) {
                localizedShortDateTimeFormatter().format(Instant.ofEpochMilli(nextEligible))
            } else {
                null
            }
            FeedLifecyclePresentation(
                title = PresentationText.resource(R.string.feed_lifecycle_backoff_title),
                detail = if (waiting) {
                    PresentationText.resource(
                        R.string.feed_lifecycle_backoff_waiting_detail,
                        nextEligibleLabel.orEmpty(),
                    )
                } else {
                    PresentationText.resource(R.string.feed_lifecycle_backoff_ready_detail)
                },
                refreshBlocked = waiting,
                refreshGuidance = if (waiting) {
                    PresentationText.resource(
                        R.string.feed_lifecycle_available_after,
                        nextEligibleLabel.orEmpty(),
                    )
                } else {
                    null
                },
                canCancelReplacement = feed.pendingSourceId != null,
            )
        }
        "paused" -> {
            val sourceDetail = feed.sourceErrorDetails?.takeIf(String::isNotBlank)
                ?: feed.lastSyncError?.takeIf(String::isNotBlank)
            FeedLifecyclePresentation(
                title = PresentationText.resource(R.string.feed_lifecycle_paused_title),
                detail = sourceDetail?.let {
                    PresentationText.resource(R.string.feed_lifecycle_paused_source_detail, it)
                } ?: PresentationText.resource(R.string.feed_lifecycle_paused_detail),
                refreshBlocked = true,
                refreshGuidance = PresentationText.resource(R.string.feed_lifecycle_paused_guidance),
                canCancelReplacement = feed.pendingSourceId != null,
            )
        }
        "error" -> {
            val nextEligible = feed.nextEligibleFetchAt?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() }
            val waiting = nextEligible != null && nextEligible > nowEpochMillis
            val nextEligibleLabel = if (waiting) {
                localizedShortDateTimeFormatter().format(Instant.ofEpochMilli(nextEligible))
            } else {
                null
            }
            val sourceDetail = feed.sourceErrorDetails?.takeIf(String::isNotBlank)
                ?: feed.lastSyncError?.takeIf(String::isNotBlank)
            FeedLifecyclePresentation(
                title = PresentationText.resource(R.string.feed_lifecycle_error_title),
                detail = sourceDetail?.let(PresentationText::dynamic)
                    ?: PresentationText.resource(R.string.feed_lifecycle_error_detail),
                refreshBlocked = waiting,
                refreshGuidance = if (waiting) {
                    PresentationText.resource(
                        R.string.feed_lifecycle_available_after,
                        nextEligibleLabel.orEmpty(),
                    )
                } else {
                    null
                },
                canCancelReplacement = feed.pendingSourceId != null,
            )
        }
        else -> null
    }
}
