package com.wearosharness.ui

import android.view.accessibility.AccessibilityManager
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.rememberScrollState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.composed
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.ui.unit.Velocity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/** Owns the scroll position across the live and completed states of one capture. */
internal class AnswerReadingState(
    val scroll: ScrollState,
    private val scope: CoroutineScope,
) {
    var controlsVisible by mutableStateOf(true)
        private set
    var controlsAlpha by mutableFloatStateOf(1f)
        internal set
    internal var finished by mutableStateOf(false)
    internal var following by mutableStateOf(true)
    var hasStreamed by mutableStateOf(false)
        private set

    fun markStreaming() { hasStreamed = true }
    private var touchExplorationEnabled = false
    private var fingerDown = false
    private var moved = false
    private var timer: Job? = null
    private var autoScroll: Job? = null
    private var anchorJob: Job? = null
    private var answerLayout: TextLayoutResult? = null
    private var answerTop: Float? = null
    private var viewportCenter: Float? = null
    private var contentKey: Triple<String?, String, Boolean>? = null
    private var pendingAnchor: Pair<Int, Float>? = null

    /** Capture the text nearest the viewport center before content is remeasured. */
    fun prepareAnchor(transcript: String?, text: String, complete: Boolean) {
        val nextKey = Triple(transcript, text, complete)
        val previous = contentKey
        contentKey = nextKey
        if (previous == null || previous == nextKey) return
        val transcriptChanged = previous.first != transcript
        val justCompleted = !previous.third && complete
        if (!transcriptChanged && !justCompleted) return
        if (following && !complete) return
        val layout = answerLayout ?: return
        val top = answerTop ?: return
        val center = viewportCenter ?: return
        if (layout.lineCount == 0) return
        val line = layout.getLineForVerticalPosition((center - top).coerceIn(0f, layout.size.height.toFloat()))
        pendingAnchor = layout.getLineStart(line) to (top + layout.getLineTop(line))
        scheduleAnchorRestore()
    }

    fun onViewportPositioned(coordinates: LayoutCoordinates) {
        viewportCenter = coordinates.positionInRoot().y + coordinates.size.height / 2f
    }

    fun onAnswerTextLayout(layout: TextLayoutResult) {
        answerLayout = layout
    }

    fun onAnswerPositioned(coordinates: LayoutCoordinates) {
        answerTop = coordinates.positionInRoot().y
        scheduleAnchorRestore()
    }

    private fun scheduleAnchorRestore() {
        if (pendingAnchor == null) return
        anchorJob?.cancel()
        anchorJob = scope.launch {
            withFrameNanos { }
            val anchor = pendingAnchor ?: return@launch
            val layout = answerLayout ?: return@launch
            val top = answerTop ?: return@launch
            val offset = anchor.first.coerceIn(0, layout.layoutInput.text.length)
            val line = layout.getLineForOffset(offset)
            val displacement = top + layout.getLineTop(line) - anchor.second
            pendingAnchor = null
            scroll.scrollBy(displacement)
        }
    }

    internal fun setTouchExplorationEnabled(enabled: Boolean) {
        touchExplorationEnabled = enabled
        if (enabled) restoreControls()
    }

    internal fun setAutoScroll(job: Job?) { autoScroll = job }

    internal fun stopAutoScroll() {
        autoScroll?.cancel()
        autoScroll = null
    }

    internal fun beginGesture() {
        fingerDown = true
        moved = false
        timer?.cancel()
    }

    internal fun endGesture(): Boolean {
        fingerDown = false
        val restoringTap = !moved && !controlsVisible
        if (restoringTap) restoreControls() else scheduleRestore()
        return restoringTap
    }

    internal fun beforeUserScroll(availableY: Float) {
        if (availableY > 0f) {
            following = false
            autoScroll?.cancel()
        }
    }

    internal fun onUserScroll(consumedY: Float) {
        if (consumedY == 0f) return
        moved = true
        timer?.cancel()
        if (finished && scroll.maxValue > 0 && !touchExplorationEnabled) controlsVisible = false
        following = scroll.value >= scroll.maxValue - 1
        if (!fingerDown) scheduleRestore()
    }

    /** Delta follows ScrollState convention: positive moves toward newer content. */
    fun onRotaryScroll(deltaConsumed: Float) {
        if (deltaConsumed < 0f) beforeUserScroll(-deltaConsumed)
        onUserScroll(-deltaConsumed)
    }

    fun restoreControls() {
        timer?.cancel()
        controlsVisible = true
    }

    internal fun scheduleRestore() {
        timer?.cancel()
        if (!finished || controlsVisible || fingerDown) return
        timer = scope.launch {
            snapshotFlow { scroll.isScrollInProgress }.first { !it }
            delay(500)
            if (!fingerDown && !scroll.isScrollInProgress) controlsVisible = true
        }
    }

    internal fun dispose() {
        timer?.cancel()
        autoScroll?.cancel()
        anchorJob?.cancel()
        pendingAnchor = null
    }
}

@Composable
internal fun rememberAnswerReadingState(captureId: Any?, finished: Boolean): AnswerReadingState {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val accessibilityManager = remember(context) {
        context.getSystemService(AccessibilityManager::class.java)
    }
    val scroll = androidx.compose.runtime.key(captureId) { rememberScrollState() }
    val reading = remember(captureId, scroll) { AnswerReadingState(scroll, scope) }
    val alpha by animateFloatAsState(
        targetValue = if (reading.controlsVisible) 1f else 0f,
        animationSpec = tween(durationMillis = 150, easing = LinearOutSlowInEasing),
        label = "answer_controls",
    )
    SideEffect {
        reading.finished = finished
        reading.controlsAlpha = alpha
    }
    LaunchedEffect(reading, finished) {
        if (!finished) reading.restoreControls()
        else reading.stopAutoScroll()
    }
    LaunchedEffect(reading, finished) {
        if (!finished) {
            snapshotFlow { scroll.maxValue }.collectLatest { maximum ->
                if (maximum > 0 && reading.following) {
                    val job = launch { scroll.animateScrollTo(maximum) }
                    reading.setAutoScroll(job)
                    job.join()
                }
            }
        }
    }
    androidx.compose.runtime.DisposableEffect(reading, accessibilityManager) {
        val listener = AccessibilityManager.TouchExplorationStateChangeListener { enabled ->
            reading.setTouchExplorationEnabled(enabled)
        }
        reading.setTouchExplorationEnabled(accessibilityManager?.isTouchExplorationEnabled == true)
        accessibilityManager?.addTouchExplorationStateChangeListener(listener)
        onDispose {
            accessibilityManager?.removeTouchExplorationStateChangeListener(listener)
            reading.dispose()
        }
    }
    return reading
}

/** Observes consumed touch movement while leaving the normal scroll and fling handling intact. */
internal fun Modifier.answerReadingInput(reading: AnswerReadingState): Modifier = composed {
    val connection = remember(reading) { object : NestedScrollConnection {
        override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
            if (source == NestedScrollSource.UserInput) reading.beforeUserScroll(available.y)
            return Offset.Zero
        }
        override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
            if (source == NestedScrollSource.UserInput) reading.onUserScroll(consumed.y)
            return Offset.Zero
        }
        override suspend fun onPostFling(consumed: Velocity, available: Velocity): Velocity {
            reading.scheduleRestore()
            return Velocity.Zero
        }
    } }
    this.nestedScroll(connection).pointerInput(reading) {
        awaitEachGesture {
            awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            reading.beginGesture()
            do {
                val event = awaitPointerEvent(PointerEventPass.Initial)
                if (event.changes.none { it.pressed } && reading.endGesture()) {
                    event.changes.forEach { it.consume() }
                }
            } while (event.changes.any { it.pressed })
        }
    }

}
