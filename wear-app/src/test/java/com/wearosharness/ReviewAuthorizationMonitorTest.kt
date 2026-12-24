package com.wearosharness

import com.wearosharness.network.HistoryResult
import com.wearosharness.network.NotificationMemory
import com.wearosharness.ui.MemoryReviewController
import com.wearosharness.ui.observeReviewAuthorization
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class ReviewAuthorizationMonitorTest {
    @Test fun lossCancelsReviewAndRestorationRefreshesWithoutTimer() = runTest {
        val changes = MutableSharedFlow<Unit>(extraBufferCapacity = 1)
        val pending = CompletableDeferred<HistoryResult<List<NotificationMemory>>>()
        val memory = NotificationMemory("m", "visible only when authorized", 1)
        var allowed = true
        var fetches = 0
        var confirmationsCleared = 0
        val controller = MemoryReviewController(this, { allowed }, {
            if (++fetches == 1) withContext(NonCancellable) { pending.await() }
            else HistoryResult.Success(listOf(memory))
        }, { HistoryResult.Success(Unit) })
        backgroundScope.launch {
            observeReviewAuthorization(changes, { allowed }, {
                controller.invalidate()
                confirmationsCleared++
            }, controller::refresh, {})
        }
        runCurrent()
        changes.emit(Unit)
        controller.refresh()
        runCurrent()
        allowed = false
        changes.emit(Unit)
        runCurrent()
        pending.complete(HistoryResult.Success(listOf(memory)))
        runCurrent()
        assertEquals(1, confirmationsCleared)
        assertTrue(controller.state.value.rows.isEmpty())
        assertFalse(controller.state.value.busy)

        allowed = true
        changes.emit(Unit)
        runCurrent()
        assertEquals(2, fetches)
        assertEquals(listOf(memory), controller.state.value.rows)
    }
}
