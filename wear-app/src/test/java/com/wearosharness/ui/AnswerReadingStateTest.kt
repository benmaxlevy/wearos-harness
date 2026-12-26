package com.wearosharness.ui

import androidx.compose.foundation.ScrollState
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class AnswerReadingStateTest {
    @Test
    fun movementTowardEarlierTextStopsFollowingEvenBeforeItIsConsumed() = runTest {
        val reading = AnswerReadingState(ScrollState(0), this)
        assertTrue(reading.following)
        reading.beforeUserScroll(1f)
        assertFalse(reading.following)
        reading.onUserScroll(0f)
        assertFalse(reading.following)
        reading.dispose()
    }

    @Test
    fun onePixelDragUpFromBottomDoesNotImmediatelyResumeFollowing() = runTest {
        val scroll = ScrollState(99)
        val reading = AnswerReadingState(scroll, this)
        reading.beforeUserScroll(1f)
        reading.onUserScroll(1f)
        assertFalse(reading.following)
        reading.dispose()
    }

    @Test
    fun userFlingScrollUpdatesFollowingOnlyWhenActiveAndNeverSticksIfPostFlingSkipped() = runTest {
        val scroll = ScrollState(100)
        val reading = AnswerReadingState(scroll, this).apply { finished = true }
        reading.following = false
        // Without userFlingActive, SideEffect scroll is ignored (e.g. programmatic animation)
        reading.onFlingScroll(-10f)
        assertFalse(reading.following)
        assertTrue(reading.controlsVisible)
        // Even if onPostFling is skipped (e.g. interrupted fling cancelled in Scrollable),
        // controls still auto-restore after 500ms of non-scrolling idle.
        reading.beginUserFling()
        reading.onFlingScroll(-10f)
        assertFalse(reading.controlsVisible)
        advanceTimeBy(499)
        runCurrent()
        assertFalse(reading.controlsVisible)
        advanceTimeBy(1)
        runCurrent()
        assertTrue(reading.controlsVisible)
        assertFalse(reading.userFlingActive)
        reading.dispose()
    }

    @Test
    fun finishedScrollRestoresControlsAfterFiveHundredMillisecondsOfIdle() = runTest {
        val reading = AnswerReadingState(ScrollState(0), this).apply { finished = true }
        reading.onUserScroll(1f)
        runCurrent()
        assertFalse(reading.controlsVisible)
        advanceTimeBy(499)
        runCurrent()
        assertFalse(reading.controlsVisible)
        advanceTimeBy(1)
        runCurrent()
        assertTrue(reading.controlsVisible)
        reading.dispose()
    }

    @Test
    fun renewedMovementRestartsIdleTimer() = runTest {
        val reading = AnswerReadingState(ScrollState(0), this).apply { finished = true }
        reading.onUserScroll(1f)
        runCurrent()
        advanceTimeBy(499)
        reading.onUserScroll(1f)
        runCurrent()
        advanceTimeBy(499)
        runCurrent()
        assertFalse(reading.controlsVisible)
        advanceTimeBy(1)
        runCurrent()
        assertTrue(reading.controlsVisible)
        reading.dispose()
    }

    @Test
    fun rotaryMovementRestartsIdleTimerAndStopsFollowing() = runTest {
        val reading = AnswerReadingState(ScrollState(0), this).apply { finished = true }
        reading.onRotaryScroll(10f)
        runCurrent()
        assertFalse(reading.controlsVisible)
        advanceTimeBy(499)
        reading.onRotaryScroll(-5f)
        assertFalse(reading.following)
        runCurrent()
        advanceTimeBy(499)
        runCurrent()
        assertFalse(reading.controlsVisible)
        advanceTimeBy(1)
        runCurrent()
        assertTrue(reading.controlsVisible)
        // Zero delta is a no-op
        reading.onRotaryScroll(0f)
        assertTrue(reading.controlsVisible)
        reading.dispose()
    }

    @Test
    fun tapRestoresControlsOnlyOnActualReleaseAndConsumesFirstTapOnly() = runTest {
        val reading = AnswerReadingState(ScrollState(0), this).apply { finished = true }
        reading.onUserScroll(1f)
        runCurrent()
        assertFalse(reading.controlsVisible)
        // Cancelled pointer does not restore
        reading.beginGesture()
        assertFalse(reading.endGesture(isRelease = false))
        assertFalse(reading.controlsVisible)
        // Slop-exceeded boundary drag does not restore as a tap
        reading.beginGesture()
        assertFalse(reading.endGesture(isRelease = true, movedBeyondSlop = true))
        assertFalse(reading.controlsVisible)
        // Clean tap consumes and restores
        reading.beginGesture()
        assertTrue(reading.endGesture(isRelease = true, movedBeyondSlop = false))
        assertTrue(reading.controlsVisible)
        // Second tap does not consume
        reading.beginGesture()
        assertFalse(reading.endGesture(isRelease = true, movedBeyondSlop = false))
        assertTrue(reading.controlsVisible)
        reading.dispose()
    }

    @Test
    fun disposalCancelsPendingRestoreAndAutoScroll() = runTest {
        val reading = AnswerReadingState(ScrollState(0), this).apply { finished = true }
        val fakeAutoScroll = launch { kotlinx.coroutines.delay(10_000) }
        reading.setAutoScroll(fakeAutoScroll)
        reading.onUserScroll(1f)
        runCurrent()
        reading.dispose()
        assertTrue(fakeAutoScroll.isCancelled)
        advanceTimeBy(500)
        runCurrent()
        assertFalse(reading.controlsVisible)
    }

    @Test
    fun generationAndBoundaryGesturesKeepControlsVisible() = runTest {
        val reading = AnswerReadingState(ScrollState(0), this)
        reading.onUserScroll(1f)
        assertTrue(reading.controlsVisible)
        reading.finished = true
        reading.onUserScroll(0f)
        assertTrue(reading.controlsVisible)
        reading.dispose()
    }

    @Test
    fun touchExplorationRestoresAndKeepsControlsVisible() = runTest {
        val reading = AnswerReadingState(ScrollState(0), this).apply { finished = true }
        reading.onUserScroll(1f)
        assertFalse(reading.controlsVisible)
        reading.setTouchExplorationEnabled(true)
        assertTrue(reading.controlsVisible)
        reading.onUserScroll(10f)
        assertTrue(reading.controlsVisible)
        reading.dispose()
    }

    @Test
    fun computeAnchorDisplacementCalculatesExactShift() = runTest {
        val reading = AnswerReadingState(ScrollState(0), this)
        assertEquals(14f, reading.computeAnchorDisplacement(12, 100f, 94f, 20f, 50), 0.001f)
        assertEquals(0f, reading.computeAnchorDisplacement(12, 100f, 80f, 20f, 50), 0.001f)
        reading.dispose()
    }
}
