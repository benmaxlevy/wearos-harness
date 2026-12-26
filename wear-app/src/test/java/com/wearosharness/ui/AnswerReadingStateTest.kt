package com.wearosharness.ui

import androidx.compose.foundation.ScrollState
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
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
    fun tapRestoresControlsAndDisposalCancelsPendingRestore() = runTest {
        val reading = AnswerReadingState(ScrollState(0), this).apply { finished = true }
        reading.onUserScroll(1f)
        runCurrent()
        reading.beginGesture()
        reading.endGesture()
        assertTrue(reading.controlsVisible)
        reading.onUserScroll(1f)
        runCurrent()
        reading.dispose()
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
}
