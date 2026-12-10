package com.selffeed.android.network

import android.content.Context
import android.os.Looper
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** Verifies [AndroidNetworkMonitor] can be constructed safely from a background startup thread. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class AndroidNetworkMonitorTest {
    @Test
    fun `off-main-thread construction defers lifecycle observer registration to the main looper`() {
        val context: Context = ApplicationProvider.getApplicationContext()
        val owner = object : LifecycleOwner {
            val registry = LifecycleRegistry(this)
            override val lifecycle: Lifecycle get() = registry
        }
        val failure = AtomicReference<Throwable?>(null)
        val latch = CountDownLatch(1)

        val worker = Thread {
            try {
                AndroidNetworkMonitor(context, owner)
            } catch (error: Throwable) {
                failure.set(error)
            } finally {
                latch.countDown()
            }
        }
        worker.start()
        latch.await(5, TimeUnit.SECONDS)

        assertNull("Constructing AndroidNetworkMonitor off the main thread should not throw", failure.get())
        assertEquals(0, owner.registry.observerCount)

        Shadows.shadowOf(Looper.getMainLooper()).idle()
        assertEquals(1, owner.registry.observerCount)
    }
}
