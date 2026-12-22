package com.wearosharness.ui

import com.wearosharness.network.HistoryResult
import com.wearosharness.network.NotificationMemory
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

internal data class MemoryReviewState(
    val rows: List<NotificationMemory> = emptyList(),
    val status: String = "Loading…",
    val busy: Boolean = false,
)

/** Owns review requests and prevents stale responses from changing the visible state. */
internal class MemoryReviewController(
    private val scope: CoroutineScope,
    private val authorized: () -> Boolean,
    private val fetch: suspend () -> HistoryResult<List<NotificationMemory>>,
    private val forget: suspend (NotificationMemory) -> HistoryResult<Unit>,
) {
    private val mutableState = MutableStateFlow(MemoryReviewState())
    val state = mutableState.asStateFlow()
    private var request: Job? = null
    private var generation = 0L

    fun invalidate() {
        generation++
        request?.cancel()
        request = null
        mutableState.value = MemoryReviewState(status = "Notification unavailable")
    }

    fun refresh() {
        if (!authorized()) { invalidate(); return }
        start("Loading…") { version ->
            val result = try { fetch() } catch (error: CancellationException) { throw error }
                catch (_: Exception) { HistoryResult.Unavailable }
            if (!canPublish(version)) return@start
            mutableState.value = when (result) {
                is HistoryResult.Success -> MemoryReviewState(result.value, if (result.value.isEmpty()) "No memories available" else "Saved memories")
                HistoryResult.Unauthorized -> MemoryReviewState(status = "Link watch again to review")
                HistoryResult.NotFound -> MemoryReviewState(status = "Notification expired or unavailable")
                HistoryResult.Unavailable -> MemoryReviewState(status = "Could not load. Try again.")
            }
        }
    }

    fun forget(memory: NotificationMemory) {
        if (!authorized()) { invalidate(); return }
        start(mutableState.value.status) { version ->
            val result = try { forget.invoke(memory) } catch (error: CancellationException) { throw error }
                catch (_: Exception) { HistoryResult.Unavailable }
            if (!canPublish(version)) return@start
            when (result) {
                is HistoryResult.Success -> {
                    val rows = mutableState.value.rows.filterNot { it.id == memory.id }
                    mutableState.value = MemoryReviewState(rows, if (rows.isEmpty()) "No memories available" else "Saved memories")
                }
                HistoryResult.NotFound -> refresh() // Includes version conflicts; reload authoritative rows.
                HistoryResult.Unauthorized -> mutableState.value = MemoryReviewState(status = "Link watch again to review")
                HistoryResult.Unavailable -> mutableState.value = mutableState.value.copy(status = "Could not forget. Try again.", busy = false)
            }
        }
    }

    private fun canPublish(version: Long): Boolean {
        if (version != generation) return false
        if (!authorized()) { invalidate(); return false }
        return true
    }

    private fun start(status: String, block: suspend (Long) -> Unit) {
        val version = ++generation
        request?.cancel()
        mutableState.value = mutableState.value.copy(status = status, busy = true)
        val job = scope.launch(start = CoroutineStart.LAZY) {
            try { block(version) } finally {
                if (version == generation) mutableState.value = mutableState.value.copy(busy = false)
            }
        }
        request = job
        job.start()
    }
}
