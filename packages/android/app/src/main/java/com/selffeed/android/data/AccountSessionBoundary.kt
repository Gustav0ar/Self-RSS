package com.selffeed.android.data

import com.selffeed.android.data.local.LocalOwnerEntity
import com.selffeed.android.data.local.LocalStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.job
import kotlinx.coroutines.withContext

/**
 * Serializes local commits with account replacement. Network work runs outside
 * the boundary, in a child scope cancelled when its durable owner changes.
 *
 * Uses a writer-preferring coroutine reader-writer lock so concurrent UI reads
 * and WAL commits for the active session execute in parallel while account
 * switches (`replace`, `clearIfCurrent`, owner reconciliation) wait for all
 * active session work to drain exclusively.
 */
internal class AccountSessionBoundary(
    private val sessionStore: SessionStore,
    private val localStore: LocalStore,
    private val onReplaced: () -> Unit,
) {
    private val lock = AsyncReadWriteLock()
    private val calls = mutableSetOf<Job>()
    @Volatile private var preparedOwner: ApiSession? = null

    suspend fun prepare(): ApiSession {
        val loaded = sessionStore.loadedSession()
        if (loaded != null && preparedOwner == loaded && sessionStore.isCurrentSession(loaded)) {
            return loaded
        }
        return lock.withWriteLock {
            sessionStore.preload()
            reconcileLocked()
        }
    }

    suspend fun <T> withSession(
        expected: ApiSession? = sessionStore.loadedSession(),
        block: suspend (ApiSession) -> T,
    ): T = coroutineScope {
        val job = currentCoroutineContext().job
        val loaded = sessionStore.loadedSession()
        val owner = if (loaded != null && preparedOwner == loaded) {
            lock.withReadLock {
                if (preparedOwner == loaded && sessionStore.isCurrentSession(loaded)) {
                    expected?.let(::requireCurrent)
                    synchronized(calls) { calls.add(job) }
                    loaded
                } else {
                    null
                }
            }
        } else {
            null
        } ?: lock.withWriteLock {
            sessionStore.preload()
            expected?.let(::requireCurrent)
            reconcileLocked().also { synchronized(calls) { calls.add(job) } }
        }
        job.invokeOnCompletion { synchronized(calls) { calls.remove(job) } }
        currentCoroutineContext().ensureActive()
        block(owner).also { requireCurrent(owner) }
    }

    suspend fun <T> commit(owner: ApiSession, block: suspend () -> T): T = lock.withReadLock {
        currentCoroutineContext().ensureActive()
        requireCurrent(owner)
        check(preparedOwner == owner) { "Account storage has not been prepared" }
        block()
    }

    /** Only local SessionStore mutations belong here. Never pass network work. */
    suspend fun <T> replace(block: suspend () -> T): T = lock.withWriteLock {
        currentCoroutineContext().ensureActive()
        // Once replacement starts, complete the short two-store handoff even if
        // its UI caller disappears. A process crash is repaired by prepare().
        withContext(NonCancellable) {
            sessionStore.preload()
            reconcileLocked()
            try { block() } finally { reconcileLocked() }
        }
    }

    suspend fun clearIfCurrent(owner: ApiSession): ApiSession? = lock.withWriteLock {
        if (!sessionStore.isCurrentSession(owner)) return@withWriteLock null
        withContext(NonCancellable) {
            reconcileLocked()
            sessionStore.clear()
            reconcileLocked()
        }
    }

    fun <T> readCurrentMemory(block: () -> T?): T? {
        val owner = preparedOwner ?: return null
        if (!sessionStore.isCurrentSession(owner)) return null
        val value = block()
        return value.takeIf { sessionStore.isCurrentSession(owner) }
    }

    fun requireCurrent(owner: ApiSession) {
        if (!sessionStore.isCurrentSession(owner)) throw SessionChangedException()
    }

    private suspend fun reconcileLocked(): ApiSession {
        val owner = sessionStore.currentSession()
        if (preparedOwner == owner) return owner
        val replaced = localStore.switchOwner(LocalOwnerEntity(ownerId = owner.ownerId, apiBaseUrl = owner.apiBaseUrl))
        if (replaced || (preparedOwner != null && preparedOwner != owner)) {
            val oldCalls = synchronized(calls) { calls.toList().also { calls.clear() } }
            oldCalls.forEach { it.cancel(SessionChangedException()) }
            onReplaced()
        }
        preparedOwner = owner
        return owner
    }
}

/**
 * Writer-preferring suspendable reader-writer lock.
 * Multiple readers proceed concurrently; writers wait for active readers to finish
 * and block new readers until the write completes so account switches never starve.
 */
private class AsyncReadWriteLock {
    private val stateLock = Any()
    private var activeReaders = 0
    private var writerActive = false
    private val waitingReaders = ArrayDeque<CompletableDeferred<Unit>>()
    private val waitingWriters = ArrayDeque<CompletableDeferred<Unit>>()

    suspend inline fun <T> withReadLock(block: () -> T): T {
        acquireRead()
        try {
            return block()
        } finally {
            releaseRead()
        }
    }

    suspend inline fun <T> withWriteLock(block: () -> T): T {
        acquireWrite()
        try {
            return block()
        } finally {
            releaseWrite()
        }
    }

    suspend fun acquireRead() {
        val waiter: CompletableDeferred<Unit>? = synchronized(stateLock) {
            if (!writerActive && waitingWriters.isEmpty()) {
                activeReaders += 1
                null
            } else {
                CompletableDeferred<Unit>().also(waitingReaders::addLast)
            }
        }
        if (waiter != null) {
            try {
                waiter.await()
            } catch (cancelled: CancellationException) {
                var needsRelease = false
                synchronized(stateLock) {
                    if (!waitingReaders.remove(waiter)) {
                        // Already granted ownership before cancellation observed.
                        needsRelease = waiter.isCompleted && !waiter.isCancelled
                    }
                }
                if (needsRelease) releaseRead()
                throw cancelled
            }
        }
    }

    fun releaseRead() {
        val nextWriter: CompletableDeferred<Unit>? = synchronized(stateLock) {
            activeReaders -= 1
            if (activeReaders == 0 && waitingWriters.isNotEmpty()) {
                writerActive = true
                waitingWriters.removeFirst()
            } else {
                null
            }
        }
        nextWriter?.complete(Unit)
    }

    suspend fun acquireWrite() {
        val waiter: CompletableDeferred<Unit>? = synchronized(stateLock) {
            if (!writerActive && activeReaders == 0) {
                writerActive = true
                null
            } else {
                CompletableDeferred<Unit>().also(waitingWriters::addLast)
            }
        }
        if (waiter != null) {
            try {
                waiter.await()
            } catch (cancelled: CancellationException) {
                var needsRelease = false
                val readersToWake = mutableListOf<CompletableDeferred<Unit>>()
                synchronized(stateLock) {
                    if (!waitingWriters.remove(waiter)) {
                        needsRelease = waiter.isCompleted && !waiter.isCancelled
                    } else if (!writerActive && waitingWriters.isEmpty()) {
                        while (waitingReaders.isNotEmpty()) {
                            activeReaders += 1
                            readersToWake += waitingReaders.removeFirst()
                        }
                    }
                }
                readersToWake.forEach { it.complete(Unit) }
                if (needsRelease) releaseWrite()
                throw cancelled
            }
        }
    }

    fun releaseWrite() {
        var nextWriter: CompletableDeferred<Unit>? = null
        val nextReaders = mutableListOf<CompletableDeferred<Unit>>()
        synchronized(stateLock) {
            if (waitingWriters.isNotEmpty()) {
                nextWriter = waitingWriters.removeFirst()
            } else {
                writerActive = false
                while (waitingReaders.isNotEmpty()) {
                    activeReaders += 1
                    nextReaders += waitingReaders.removeFirst()
                }
            }
        }
        nextWriter?.complete(Unit)
        nextReaders.forEach { it.complete(Unit) }
    }
}

internal class SessionChangedException : CancellationException("Account session changed")
