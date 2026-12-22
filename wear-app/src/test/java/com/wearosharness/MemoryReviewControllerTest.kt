package com.wearosharness

import com.wearosharness.network.HistoryResult
import com.wearosharness.network.NotificationMemory
import com.wearosharness.ui.MemoryReviewController
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import org.junit.Assert.*
import org.junit.Test

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class MemoryReviewControllerTest {
    private val memory = NotificationMemory("id", "fact", 1)

    @Test fun newerRefreshWinsWhenCancelledRequestStillReturns() = runTest {
        val first = CompletableDeferred<HistoryResult<List<NotificationMemory>>>()
        var calls = 0
        val controller = MemoryReviewController(this, { true }, {
            if (++calls == 1) withContext(NonCancellable) { first.await() }
            else HistoryResult.Success(listOf(memory))
        }, { HistoryResult.Success(Unit) })
        controller.refresh(); runCurrent()
        controller.refresh(); runCurrent()
        first.complete(HistoryResult.Success(emptyList())); runCurrent()
        assertEquals(listOf(memory), controller.state.value.rows)
        assertFalse(controller.state.value.busy)
    }

    @Test fun invalidationClearsRowsAndRejectsLateResponse() = runTest {
        var authorized = true
        val result = CompletableDeferred<HistoryResult<List<NotificationMemory>>>()
        val controller = MemoryReviewController(this, { authorized }, {
            withContext(NonCancellable) { result.await() }
        }, { HistoryResult.Success(Unit) })
        controller.refresh(); runCurrent()
        authorized = false
        controller.invalidate()
        result.complete(HistoryResult.Success(listOf(memory))); runCurrent()
        assertTrue(controller.state.value.rows.isEmpty())
        assertEquals("Notification unavailable", controller.state.value.status)
        assertFalse(controller.state.value.busy)
    }

    @Test fun authorizationLossWhileRequestIsOutstandingInvalidatesBeforePublishing() = runTest {
        var authorized = true
        val result = CompletableDeferred<HistoryResult<List<NotificationMemory>>>()
        val controller = MemoryReviewController(this, { authorized }, {
            withContext(NonCancellable) { result.await() }
        }, { HistoryResult.Success(Unit) })
        controller.refresh(); runCurrent()
        authorized = false
        result.complete(HistoryResult.Success(listOf(memory))); runCurrent()
        assertTrue(controller.state.value.rows.isEmpty())
        assertEquals("Notification unavailable", controller.state.value.status)
        assertFalse(controller.state.value.busy)
    }

    @Test fun forgetConflictReloadsCurrentRows() = runTest {
        var fetches = 0
        var forgets = 0
        val newer = memory.copy(content = "updated", version = 2)
        val controller = MemoryReviewController(this, { true }, {
            fetches++
            HistoryResult.Success(if (fetches == 1) listOf(memory) else listOf(newer))
        }, { forgets++; HistoryResult.NotFound })
        controller.refresh(); runCurrent()
        controller.forget(memory); runCurrent()
        assertEquals(1, forgets)
        assertEquals(2, fetches)
        assertEquals(listOf(newer), controller.state.value.rows)
        assertFalse(controller.state.value.busy)
    }

    @Test fun forgetConflictReloadsAndFailureAllowsRetry() = runTest {
        var fetches = 0
        var fail = false
        val controller = MemoryReviewController(this, { true }, {
            fetches++
            if (fail) error("offline") else HistoryResult.Success(listOf(memory))
        }, { HistoryResult.NotFound })
        controller.refresh(); runCurrent()
        controller.forget(memory); runCurrent()
        assertEquals(2, fetches)
        assertEquals(listOf(memory), controller.state.value.rows)
        assertFalse(controller.state.value.busy)
        fail = true
        controller.refresh(); runCurrent()
        assertEquals("Could not load. Try again.", controller.state.value.status)
        assertFalse(controller.state.value.busy)
    }
}
