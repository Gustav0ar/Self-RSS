package com.selffeed.android.data

import android.content.Context
import androidx.hilt.work.HiltWorker
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.WorkInfo
import androidx.work.WorkQuery
import androidx.work.await
import androidx.work.workDataOf
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.flow.first
import java.util.concurrent.TimeUnit

/** Delivers Room-backed changes and saved text in independent, durable work queues. */
@HiltWorker
class ArticleStateSyncWorker @AssistedInject constructor(
    @Assisted appContext: Context,
    @Assisted workerParams: WorkerParameters,
    private val repository: RssRepository,
) : CoroutineWorker(appContext, workerParams) {
    override suspend fun doWork(): Result = try {
        repository.withAuthenticatedAccount {
            val complete = if (inputData.getBoolean(POSITIONS, false)) {
                repository.flushReadingActivity()
            } else if (inputData.getBoolean(DOWNLOAD_SAVED, false)) {
                repository.downloadMissingSavedArticles(retryFailed = inputData.getBoolean(RETRY_FAILED, false))
            } else repository.flushPendingArticleStateMutations()
            if (complete) Result.success() else Result.retry()
        } ?: Result.success()
    } catch (_: SessionChangedException) {
        Result.success()
    }

    companion object {
        private const val RETRY_FAILED = "manual-retry"
        private const val POSITIONS = "reading-activity"
        private const val WORK_NAME = "article-state-outbox"
        internal const val DOWNLOAD_SAVED = "download-saved-text"
        private val scheduling = Mutex()

        /** Coalesce pending attempts and retain one successor when delivery is already running. */
        suspend fun kickOnce(context: Context, downloadSaved: Boolean = false, retryFailed: Boolean = false, positions: Boolean = false) = scheduling.withLock {
            if (downloadSaved && retryFailed) {
                enqueue(context, ExistingWorkPolicy.REPLACE, downloadSaved = true, retryFailed = true).await()
                return@withLock
            }
            val workManager = WorkManager.getInstance(context)
            val query = WorkQuery.Builder.fromUniqueWorkNames(listOf(workName(downloadSaved, positions)))
                .addStates(listOf(WorkInfo.State.ENQUEUED, WorkInfo.State.RUNNING, WorkInfo.State.BLOCKED))
                .build()
            val unfinished = workManager.getWorkInfosFlow(query).first()
            // Intent is committed before this query. An unstarted attempt will
            // see it; a running attempt may already have observed an empty queue.
            if (unfinished.any { it.state == WorkInfo.State.ENQUEUED || it.state == WorkInfo.State.BLOCKED }) {
                return@withLock
            }
            val policy = if (unfinished.isEmpty()) ExistingWorkPolicy.KEEP else ExistingWorkPolicy.APPEND_OR_REPLACE
            enqueue(context, policy, downloadSaved, positions = positions).await()
        }

        /** Restore durable work on process start without resetting retry backoff. */
        fun ensureScheduled(context: Context, downloadSaved: Boolean = false, positions: Boolean = false) = enqueue(context, ExistingWorkPolicy.KEEP, downloadSaved, positions = positions)

        private fun workName(downloadSaved: Boolean, positions: Boolean) = when {
            positions -> POSITIONS
            downloadSaved -> DOWNLOAD_SAVED
            else -> WORK_NAME
        }

        private fun enqueue(context: Context, policy: ExistingWorkPolicy, downloadSaved: Boolean, retryFailed: Boolean = false, positions: Boolean = false): androidx.work.Operation {
            val request = OneTimeWorkRequestBuilder<ArticleStateSyncWorker>()
                .setInputData(workDataOf(DOWNLOAD_SAVED to downloadSaved, RETRY_FAILED to retryFailed, POSITIONS to positions))
                .setConstraints(
                    Constraints.Builder()
                        .setRequiredNetworkType(NetworkType.CONNECTED)
                        .build(),
                )
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
                .build()
            return WorkManager.getInstance(context).enqueueUniqueWork(
                workName(downloadSaved, positions),
                policy,
                request,
            )
        }
    }
}
