package com.wearosharness.ui

import android.view.accessibility.AccessibilityManager
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.rememberScrollState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.changedToUpIgnoreConsumed
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Velocity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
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
    val isControlsInteractive: Boolean
        get() = controlsVisible && controlsAlpha >= 1f
    internal var finished by mutableStateOf(false)
    internal var following by mutableStateOf(true)
    var hasStreamed by mutableStateOf(false)
        private set

    fun markStreaming() { hasStreamed = true }

    private var touchExplorationEnabled = false
    internal var fingerDown = false
        private set
    internal var userFlingActive = false
        private set
    private var timer: Job? = null
    private var autoScroll: Job? = null
    private var rotaryJob: Job? = null
    private val rotaryDeltas = Channel<Float>(Channel.UNLIMITED)

    private var answerLayout: TextLayoutResult? = null
    private var answerTop: Float? = null
    private var viewportCenter: Float? = null
    private var contentKey: Triple<String?, String, Boolean>? = null
    internal var pendingAnchor: PendingAnchor? = null
        private set
    private var positionUpdatedForAnchor = false

    internal data class PendingAnchor(
        val charOffset: Int,
        val screenY: Float,
        val expectedText: String,
        val transcriptChanged: Boolean,
    )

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
        positionUpdatedForAnchor = false
        pendingAnchor = PendingAnchor(
            charOffset = layout.getLineStart(line),
            screenY = top + layout.getLineTop(line),
            expectedText = text,
            transcriptChanged = transcriptChanged,
        )
    }

    /** Clears stale anchor metadata when a history turn has no answer text node. */
    fun clearAnswerAnchor() {
        answerLayout = null
        answerTop = null
        positionUpdatedForAnchor = false
        pendingAnchor = null
    }

    fun onViewportPositioned(coordinates: LayoutCoordinates) {
        viewportCenter = coordinates.positionInRoot().y + coordinates.size.height / 2f
    }

    fun onAnswerTextLayout(layout: TextLayoutResult) {
        answerLayout = layout
        tryReconcileAnchor()
    }

    fun onAnswerPositioned(coordinates: LayoutCoordinates) {
        answerTop = coordinates.positionInRoot().y
        positionUpdatedForAnchor = true
        tryReconcileAnchor()
    }

    internal fun tryReconcileAnchor() {
        val anchor = pendingAnchor ?: return
        if (anchor.transcriptChanged && !positionUpdatedForAnchor) return
        val layout = answerLayout ?: return
        val top = answerTop ?: return
        if (layout.layoutInput.text.text != anchor.expectedText) return
        if (layout.lineCount == 0) {
            pendingAnchor = null
            return
        }
        val offset = anchor.charOffset.coerceIn(0, layout.layoutInput.text.length)
        val line = layout.getLineForOffset(offset)
        val displacement = computeAnchorDisplacement(
            charOffset = offset,
            previousLineScreenY = anchor.screenY,
            newAnswerTop = top,
            newLineTop = layout.getLineTop(line),
            newTextLength = layout.layoutInput.text.length,
        )
        pendingAnchor = null
        positionUpdatedForAnchor = false
        if (displacement != 0f) {
            scroll.dispatchRawDelta(displacement)
        }
    }

    /** Test/helper entrypoint for anchor reconciliation using explicit geometry. */
    internal fun computeAnchorDisplacement(
        charOffset: Int,
        previousLineScreenY: Float,
        newAnswerTop: Float,
        newLineTop: Float,
        newTextLength: Int,
    ): Float {
        if (newTextLength < 0 || charOffset < 0) return 0f
        return newAnswerTop + newLineTop - previousLineScreenY
    }

    private fun cancelPendingAnchor() {
        pendingAnchor = null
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
        userFlingActive = false
        timer?.cancel()
    }

    internal fun cancelGesture() {
        fingerDown = false
        scheduleRestore()
    }

    internal fun endGesture(isRelease: Boolean = true, movedBeyondSlop: Boolean = false): Boolean {
        fingerDown = false
        val wasTap = isRelease && !movedBeyondSlop
        val restoringTap = wasTap && !controlsVisible
        if (restoringTap) restoreControls() else scheduleRestore()
        return restoringTap
    }

    internal fun beginUserFling() {
        userFlingActive = true
        timer?.cancel()
        scheduleRestore()
    }

    internal fun endUserFling() {
        userFlingActive = false
        scheduleRestore()
    }

    internal fun beforeUserScroll(availableY: Float) {
        if (availableY != 0f) cancelPendingAnchor()
        if (availableY > 0f) {
            following = false
            stopAutoScroll()
        }
    }

    internal fun onUserScroll(consumedY: Float) {
        if (consumedY == 0f) return
        cancelPendingAnchor()
        timer?.cancel()
        if (finished && scroll.maxValue > 0 && !touchExplorationEnabled) controlsVisible = false
        following = when {
            consumedY > 0f -> false
            scroll.maxValue < Int.MAX_VALUE -> scroll.value >= scroll.maxValue - 1
            else -> false
        }
        if (!fingerDown) scheduleRestore()
    }

    internal fun onFlingScroll(consumedY: Float) {
        if (!userFlingActive || consumedY == 0f) return
        onUserScroll(consumedY)
    }

    /** Delta follows ScrollState convention: positive moves toward newer content. */
    fun onRotaryScroll(deltaConsumed: Float) {
        if (deltaConsumed == 0f) return
        if (deltaConsumed < 0f) beforeUserScroll(-deltaConsumed)
        onUserScroll(-deltaConsumed)
    }

    fun enqueueRotaryScroll(deltaPx: Float) {
        if (deltaPx == 0f) return
        cancelPendingAnchor()
        if (deltaPx < 0f) {
            following = false
            stopAutoScroll()
        }
        ensureRotaryConsumer()
        rotaryDeltas.trySend(deltaPx)
    }

    private fun ensureRotaryConsumer() {
        if (rotaryJob?.isActive == true) return
        rotaryJob = scope.launch {
            while (true) {
                var pending = rotaryDeltas.receive()
                while (true) {
                    val next = rotaryDeltas.tryReceive().getOrNull() ?: break
                    pending += next
                }
                val consumed = scroll.scrollBy(pending)
                onRotaryScroll(consumed)
            }
        }
    }

    fun restoreControls() {
        timer?.cancel()
        controlsVisible = true
    }

    internal fun scheduleRestore() {
        timer?.cancel()
        if (!finished || controlsVisible || fingerDown) return
        timer = scope.launch {
            while (finished && !controlsVisible && !fingerDown) {
                snapshotFlow { scroll.isScrollInProgress }.first { !it }
                userFlingActive = false
                delay(500)
                if (!fingerDown && !scroll.isScrollInProgress) {
                    controlsVisible = true
                    return@launch
                }
            }
        }
    }

    internal fun dispose() {
        timer?.cancel()
        stopAutoScroll()
        rotaryJob?.cancel()
        rotaryJob = null
        cancelPendingAnchor()
        while (rotaryDeltas.tryReceive().isSuccess) { /* drain queued deltas */ }
    }
}

@Composable
internal fun rememberAnswerReadingState(captureId: Any?, finished: Boolean): AnswerReadingState {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val accessibilityManager = remember(context) {
        context.getSystemService(AccessibilityManager::class.java)
    }
    val scroll = key(captureId) { rememberScrollState() }
    val reading = remember(captureId, scroll) { AnswerReadingState(scroll, scope) }
    val controlsAlphaAnim = remember(captureId) { Animatable(1f) }
    SideEffect {
        reading.finished = finished
    }
    LaunchedEffect(reading, reading.controlsVisible) {
        val target = if (reading.controlsVisible) 1f else 0f
        val motionScale = coroutineContext[androidx.compose.ui.MotionDurationScale]?.scaleFactor ?: 1f
        if (motionScale <= 0f) {
            controlsAlphaAnim.snapTo(target)
            reading.controlsAlpha = target
        } else {
            controlsAlphaAnim.animateTo(
                targetValue = target,
                animationSpec = tween(durationMillis = 150, easing = LinearOutSlowInEasing),
            ) {
                reading.controlsAlpha = value
            }
        }
    }
    LaunchedEffect(reading, finished) {
        if (!finished) reading.restoreControls()
        else reading.stopAutoScroll()
    }
    LaunchedEffect(reading, finished) {
        if (!finished) {
            snapshotFlow { scroll.maxValue }.collectLatest { maximum ->
                if (maximum > 0 && maximum < Int.MAX_VALUE && reading.following) {
                    val job = launch { scroll.animateScrollTo(maximum) }
                    reading.setAutoScroll(job)
                    job.join()
                }
            }
        }
    }
    DisposableEffect(reading, accessibilityManager) {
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
            when (source) {
                NestedScrollSource.UserInput -> reading.onUserScroll(consumed.y)
                NestedScrollSource.SideEffect -> reading.onFlingScroll(consumed.y)
            }
            return Offset.Zero
        }
        override suspend fun onPreFling(available: Velocity): Velocity {
            reading.beginUserFling()
            return Velocity.Zero
        }
        override suspend fun onPostFling(consumed: Velocity, available: Velocity): Velocity {
            reading.endUserFling()
            return Velocity.Zero
        }
    } }
    this.nestedScroll(connection).pointerInput(reading) {
        val touchSlop = viewConfiguration.touchSlop
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            val start = down.position
            var movedBeyondSlop = false
            var ended = false
            reading.beginGesture()
            try {
                do {
                    val event = awaitPointerEvent(PointerEventPass.Initial)
                    if (!movedBeyondSlop && event.changes.any { (it.position - start).getDistance() > touchSlop }) {
                        movedBeyondSlop = true
                    }
                    if (event.changes.none { it.pressed }) {
                        val isRelease = event.changes.any { it.changedToUpIgnoreConsumed() }
                        ended = true
                        if (reading.endGesture(isRelease = isRelease, movedBeyondSlop = movedBeyondSlop)) {
                            event.changes.forEach { it.consume() }
                        }
                    }
                } while (event.changes.any { it.pressed })
            } finally {
                if (!ended) reading.cancelGesture()
            }
        }
    }
}
