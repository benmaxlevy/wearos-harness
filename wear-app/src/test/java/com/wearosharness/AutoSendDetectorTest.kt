package com.wearosharness

import com.wearosharness.audio.AutoSendConfig
import com.wearosharness.audio.AutoSendDetector
import com.wearosharness.audio.AutoSendPhase
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AutoSendDetectorTest {

    @Test
    fun emitsSingleCueOnFirstFrameAndGuardsAgainstStartupBuzzWithoutCarryover() {
        val detector = AutoSendDetector()

        val first = detector.onFrame(elapsedMs = 10L, speechProbability = 0.95f)
        assertEquals(AutoSendPhase.HAPTIC_GUARD, first.phase)
        assertTrue(first.shouldTriggerCue)
        assertEquals(0f, first.sendProgress, 0.0001f)
        assertEquals(0f, first.cancelProgress, 0.0001f)

        // Buzz spikes during [10, 160) never trigger cue again or enter SPEAKING.
        val spike1 = detector.onFrame(elapsedMs = 80L, speechProbability = 0.99f)
        assertEquals(AutoSendPhase.HAPTIC_GUARD, spike1.phase)
        assertFalse(spike1.shouldTriggerCue)

        val spike2 = detector.onFrame(elapsedMs = 159L, speechProbability = 0.99f)
        assertEquals(AutoSendPhase.HAPTIC_GUARD, spike2.phase)
        assertFalse(spike2.shouldTriggerCue)

        // First frame after guard ends still needs full startConfirmSamples (no carryover from buzz).
        val firstArmed = detector.onFrame(elapsedMs = 160L, speechProbability = 0.90f)
        assertEquals(AutoSendPhase.ARMED, firstArmed.phase)
        assertFalse(firstArmed.shouldTriggerCue)
        assertEquals(0f, firstArmed.cancelProgress, 0.0001f)

        // Second consecutive frame confirms speech.
        val speaking = detector.onFrame(elapsedMs = 192L, speechProbability = 0.90f)
        assertEquals(AutoSendPhase.SPEAKING, speaking.phase)
        assertFalse(speaking.shouldTriggerCue)
    }

    @Test
    fun zeroHapticGuardTransitionsToArmedOnNextFrame() {
        val detector = AutoSendDetector(AutoSendConfig(hapticGuardMs = 0L))

        val first = detector.onFrame(elapsedMs = 0L, speechProbability = 0.90f)
        assertEquals(AutoSendPhase.HAPTIC_GUARD, first.phase)
        assertTrue(first.shouldTriggerCue)

        val second = detector.onFrame(elapsedMs = 32L, speechProbability = 0.90f)
        assertEquals(AutoSendPhase.ARMED, second.phase)
        assertFalse(second.shouldTriggerCue)

        val third = detector.onFrame(elapsedMs = 64L, speechProbability = 0.90f)
        assertEquals(AutoSendPhase.SPEAKING, third.phase)
    }

    @Test
    fun hapticGuardDoesNotBlockNoSpeechTimeoutIfClockJumpsPastTimeout() {
        val detectorWithLongGuard = AutoSendDetector(
            AutoSendConfig(hapticGuardMs = 5_000L, noSpeechTimeoutMs = 4_000L),
        )
        val first = detectorWithLongGuard.onFrame(elapsedMs = 0L, speechProbability = 0.9f)
        assertTrue(first.shouldTriggerCue)
        val atTimeout = detectorWithLongGuard.onFrame(elapsedMs = 4_000L, speechProbability = 0.9f)
        assertEquals(AutoSendPhase.AUTO_CANCEL, atTimeout.phase)
        assertEquals(1f, atTimeout.cancelProgress, 0.0001f)
    }

    @Test
    fun probabilityHysteresisAndStartConfirmationUseStart060AndHold035() {
        val detector = AutoSendDetector()
        detector.onFrame(elapsedMs = 0L, speechProbability = 0f)

        // Exactly at startProb (0.60f) does NOT count toward starting speech.
        val atStart1 = detector.onFrame(elapsedMs = 150L, speechProbability = 0.60f)
        assertEquals(AutoSendPhase.ARMED, atStart1.phase)
        val atStart2 = detector.onFrame(elapsedMs = 182L, speechProbability = 0.60f)
        assertEquals(AutoSendPhase.ARMED, atStart2.phase)

        // Between holdProb and startProb while ARMED does NOT start speech.
        val between1 = detector.onFrame(elapsedMs = 214L, speechProbability = 0.50f)
        assertEquals(AutoSendPhase.ARMED, between1.phase)
        val between2 = detector.onFrame(elapsedMs = 246L, speechProbability = 0.59f)
        assertEquals(AutoSendPhase.ARMED, between2.phase)

        // Single spike strictly above startProb is rejected.
        val singleSpike = detector.onFrame(elapsedMs = 278L, speechProbability = 0.601f)
        assertEquals(AutoSendPhase.ARMED, singleSpike.phase)

        // Gap resets start confirmation counter.
        val gap = detector.onFrame(elapsedMs = 310L, speechProbability = 0.50f)
        assertEquals(AutoSendPhase.ARMED, gap.phase)
        val spikeAfterGap = detector.onFrame(elapsedMs = 342L, speechProbability = 0.70f)
        assertEquals(AutoSendPhase.ARMED, spikeAfterGap.phase)

        // Second consecutive frame strictly above startProb enters SPEAKING.
        val speechStart = detector.onFrame(elapsedMs = 374L, speechProbability = 0.61f)
        assertEquals(AutoSendPhase.SPEAKING, speechStart.phase)
        assertEquals(0f, speechStart.sendProgress, 0.0001f)

        // Strictly above holdProb (0.35f) holds SPEAKING.
        val holdAbove = detector.onFrame(elapsedMs = 700L, speechProbability = 0.351f)
        assertEquals(AutoSendPhase.SPEAKING, holdAbove.phase)
        assertEquals(0f, holdAbove.sendProgress, 0.0001f)

        // Exactly at holdProb (0.35f) enters TRAILING_SILENCE.
        val atHoldThreshold = detector.onFrame(elapsedMs = 732L, speechProbability = 0.35f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, atHoldThreshold.phase)
        assertEquals(0f, atHoldThreshold.sendProgress, 0.0001f)
    }

    @Test
    fun trailingSilenceRampsAfterDelayIgnoresSingleFrameAndAutoSendsAt2000Ms() {
        val detector = AutoSendDetector()
        detector.onFrame(elapsedMs = 0L, speechProbability = 0f)
        detector.onFrame(elapsedMs = 468L, speechProbability = 0.80f)
        detector.onFrame(elapsedMs = 500L, speechProbability = 0.80f) // lastAboveHoldAtMs = 500

        // First 350 ms of silence stays at 0f.
        val silence350 = detector.onFrame(elapsedMs = 850L, speechProbability = 0.10f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, silence350.phase)
        assertEquals(0f, silence350.sendProgress, 0.0001f)

        // Midpoint of 350..2000 ms is silenceMs = 1175 ms -> elapsedMs = 1675 ms.
        val silenceMid = detector.onFrame(elapsedMs = 1_675L, speechProbability = 0.10f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, silenceMid.phase)
        assertEquals(0.5f, silenceMid.sendProgress, 0.0001f)

        // Single frame above holdProb does NOT interrupt countdown.
        val singleResume = detector.onFrame(elapsedMs = 1_707L, speechProbability = 0.45f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, singleResume.phase)
        assertTrue(singleResume.sendProgress > 0.5f)

        // Quiet frame resets resume confirmation counter.
        val backQuiet = detector.onFrame(elapsedMs = 1_739L, speechProbability = 0.10f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, backQuiet.phase)

        // Two consecutive frames above holdProb confirm resumed speech and reset 2 s timer.
        val resumeFirst = detector.onFrame(elapsedMs = 1_868L, speechProbability = 0.40f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, resumeFirst.phase)
        val resumed = detector.onFrame(elapsedMs = 1_900L, speechProbability = 0.40f)
        assertEquals(AutoSendPhase.SPEAKING, resumed.phase)
        assertEquals(0f, resumed.sendProgress, 0.0001f)

        // Just before 2000 ms since resumed speech (1900 + 1999 = 3899).
        val almostSend = detector.onFrame(elapsedMs = 3_899L, speechProbability = 0.10f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, almostSend.phase)
        assertTrue(almostSend.sendProgress >= 0.99f && almostSend.sendProgress < 1f)

        // Single frame above holdProb right at 2000 ms still triggers AUTO_SEND.
        val autoSend = detector.onFrame(elapsedMs = 3_900L, speechProbability = 0.95f)
        assertEquals(AutoSendPhase.AUTO_SEND, autoSend.phase)
        assertEquals(1f, autoSend.sendProgress, 0.0001f)
        assertEquals(0f, autoSend.cancelProgress, 0.0001f)

        // Terminal state is sticky even if high-probability audio arrives afterward.
        val stickyLoud = detector.onFrame(elapsedMs = 4_200L, speechProbability = 1.0f)
        assertEquals(AutoSendPhase.AUTO_SEND, stickyLoud.phase)
        assertEquals(1f, stickyLoud.sendProgress, 0.0001f)
        assertFalse(stickyLoud.shouldTriggerCue)
    }

    @Test
    fun noSpeechRampsCancelProgressFrom1500MsAndAutoCancelsAt4000Ms() {
        val detector = AutoSendDetector()
        detector.onFrame(elapsedMs = 0L, speechProbability = 0f)

        val beforeStart = detector.onFrame(elapsedMs = 1_499L, speechProbability = 0.10f)
        assertEquals(AutoSendPhase.ARMED, beforeStart.phase)
        assertEquals(0f, beforeStart.cancelProgress, 0.0001f)

        val atStart = detector.onFrame(elapsedMs = 1_500L, speechProbability = 0.10f)
        assertEquals(AutoSendPhase.ARMED, atStart.phase)
        assertEquals(0f, atStart.cancelProgress, 0.0001f)

        // Midpoint of 1500..4000 ms is 2750 ms.
        val midpoint = detector.onFrame(elapsedMs = 2_750L, speechProbability = 0.10f)
        assertEquals(AutoSendPhase.ARMED, midpoint.phase)
        assertEquals(0.5f, midpoint.cancelProgress, 0.0001f)

        val beforeCancel = detector.onFrame(elapsedMs = 3_999L, speechProbability = 0.10f)
        assertEquals(AutoSendPhase.ARMED, beforeCancel.phase)
        assertTrue(beforeCancel.cancelProgress >= 0.99f && beforeCancel.cancelProgress < 1f)

        // Single unconfirmed spike right at 4000 ms still triggers AUTO_CANCEL.
        val autoCancel = detector.onFrame(elapsedMs = 4_000L, speechProbability = 0.90f)
        assertEquals(AutoSendPhase.AUTO_CANCEL, autoCancel.phase)
        assertEquals(1f, autoCancel.cancelProgress, 0.0001f)
        assertEquals(0f, autoCancel.sendProgress, 0.0001f)

        // Terminal state is sticky even if high-probability audio arrives afterward.
        val stickyLoud = detector.onFrame(elapsedMs = 4_500L, speechProbability = 1.0f)
        assertEquals(AutoSendPhase.AUTO_CANCEL, stickyLoud.phase)
        assertEquals(1f, stickyLoud.cancelProgress, 0.0001f)
        assertFalse(stickyLoud.shouldTriggerCue)
    }

    @Test
    fun confirmedSpeechAfterCancelIndicatorStartsClearsCancelProgress() {
        val detector = AutoSendDetector()
        detector.onFrame(elapsedMs = 0L, speechProbability = 0f)

        val ramping = detector.onFrame(elapsedMs = 2_750L, speechProbability = 0.10f)
        assertEquals(0.5f, ramping.cancelProgress, 0.0001f)

        val firstSpeech = detector.onFrame(elapsedMs = 2_968L, speechProbability = 0.80f)
        assertEquals(AutoSendPhase.ARMED, firstSpeech.phase)

        val speaking = detector.onFrame(elapsedMs = 3_000L, speechProbability = 0.80f)
        assertEquals(AutoSendPhase.SPEAKING, speaking.phase)
        assertEquals(0f, speaking.cancelProgress, 0.0001f)
        assertEquals(0f, speaking.sendProgress, 0.0001f)
    }

    @Test
    fun lateFirstFrameAtOrAfterNoSpeechTimeoutAutoCancelsWithoutCue() {
        val atTimeout = AutoSendDetector()
        val cancelAt4000 = atTimeout.onFrame(elapsedMs = 4_000L, speechProbability = 0.20f)
        assertEquals(AutoSendPhase.AUTO_CANCEL, cancelAt4000.phase)
        assertFalse(cancelAt4000.shouldTriggerCue)
        assertEquals(1f, cancelAt4000.cancelProgress, 0.0001f)

        val pastTimeout = AutoSendDetector()
        val cancelPast4000 = pastTimeout.onFrame(elapsedMs = 4_500L, speechProbability = 0.99f)
        assertEquals(AutoSendPhase.AUTO_CANCEL, cancelPast4000.phase)
        assertFalse(cancelPast4000.shouldTriggerCue)
        assertEquals(1f, cancelPast4000.cancelProgress, 0.0001f)
    }

    @Test
    fun nonFiniteAndOutOfRangeProbabilitiesAreSanitizedSafely() {
        val detector = AutoSendDetector()
        detector.onFrame(elapsedMs = 0L, speechProbability = Float.NaN)

        // NaN, +Infinity, -Infinity, and negative values all sanitize to 0f (non-speech).
        assertEquals(AutoSendPhase.ARMED, detector.onFrame(elapsedMs = 200L, speechProbability = Float.NaN).phase)
        assertEquals(AutoSendPhase.ARMED, detector.onFrame(elapsedMs = 232L, speechProbability = Float.POSITIVE_INFINITY).phase)
        assertEquals(AutoSendPhase.ARMED, detector.onFrame(elapsedMs = 264L, speechProbability = Float.NEGATIVE_INFINITY).phase)
        assertEquals(AutoSendPhase.ARMED, detector.onFrame(elapsedMs = 296L, speechProbability = -0.5f).phase)

        // Finite values above 1f clamp to 1f and count as speech.
        val firstHigh = detector.onFrame(elapsedMs = 468L, speechProbability = 1.5f)
        assertEquals(AutoSendPhase.ARMED, firstHigh.phase)
        val speaking = detector.onFrame(elapsedMs = 500L, speechProbability = 1.5f)
        assertEquals(AutoSendPhase.SPEAKING, speaking.phase)

        // Non-finite frames during silence act as non-speech and do not reset silence timer.
        val nanSilence = detector.onFrame(elapsedMs = 1_675L, speechProbability = Float.NaN)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, nanSilence.phase)
        assertEquals(0.5f, nanSilence.sendProgress, 0.0001f)

        val infSilence = detector.onFrame(elapsedMs = 2_000L, speechProbability = Float.POSITIVE_INFINITY)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, infSilence.phase)
        assertTrue(infSilence.sendProgress > 0.5f)

        val autoSend = detector.onFrame(elapsedMs = 2_500L, speechProbability = Float.NEGATIVE_INFINITY)
        assertEquals(AutoSendPhase.AUTO_SEND, autoSend.phase)
        assertEquals(1f, autoSend.sendProgress, 0.0001f)
    }

    @Test
    fun degenerateIndicatorSpansStayAtZeroUntilTimeout() {
        val cancelDetector = AutoSendDetector(
            AutoSendConfig(
                sendIndicatorDelayMs = 2_500L,
                silenceTimeoutMs = 2_000L,
                cancelIndicatorStartMs = 4_000L,
                noSpeechTimeoutMs = 4_000L,
            ),
        )
        cancelDetector.onFrame(elapsedMs = 0L, speechProbability = 0f)

        val armedBeforeTimeout = cancelDetector.onFrame(elapsedMs = 3_999L, speechProbability = 0.10f)
        assertEquals(AutoSendPhase.ARMED, armedBeforeTimeout.phase)
        assertEquals(0f, armedBeforeTimeout.cancelProgress, 0.0001f)

        val cancelAtTimeout = cancelDetector.onFrame(elapsedMs = 4_000L, speechProbability = 0.10f)
        assertEquals(AutoSendPhase.AUTO_CANCEL, cancelAtTimeout.phase)
        assertEquals(1f, cancelAtTimeout.cancelProgress, 0.0001f)

        val sendDetector = AutoSendDetector(
            AutoSendConfig(
                sendIndicatorDelayMs = 2_500L,
                silenceTimeoutMs = 2_000L,
                cancelIndicatorStartMs = 4_500L,
                noSpeechTimeoutMs = 4_000L,
            ),
        )
        sendDetector.onFrame(elapsedMs = 0L, speechProbability = 0f)
        sendDetector.onFrame(elapsedMs = 468L, speechProbability = 0.80f)
        sendDetector.onFrame(elapsedMs = 500L, speechProbability = 0.80f)

        val silenceBeforeTimeout = sendDetector.onFrame(elapsedMs = 2_499L, speechProbability = 0f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, silenceBeforeTimeout.phase)
        assertEquals(0f, silenceBeforeTimeout.sendProgress, 0.0001f)

        val autoSend = sendDetector.onFrame(elapsedMs = 2_500L, speechProbability = 0f)
        assertEquals(AutoSendPhase.AUTO_SEND, autoSend.phase)
        assertEquals(1f, autoSend.sendProgress, 0.0001f)
    }

    @Test
    fun confirmedSpeechTakesPrecedenceAtExactTimeoutBoundaries() {
        val cancelBoundary = AutoSendDetector()
        cancelBoundary.onFrame(elapsedMs = 0L, speechProbability = 0f)
        val firstConfirmCancel = cancelBoundary.onFrame(elapsedMs = 3_968L, speechProbability = 0.80f)
        assertEquals(AutoSendPhase.ARMED, firstConfirmCancel.phase)
        val speechAt4000 = cancelBoundary.onFrame(elapsedMs = 4_000L, speechProbability = 0.80f)
        assertEquals(AutoSendPhase.SPEAKING, speechAt4000.phase)
        assertEquals(0f, speechAt4000.cancelProgress, 0.0001f)

        val sendBoundary = AutoSendDetector()
        sendBoundary.onFrame(elapsedMs = 0L, speechProbability = 0f)
        sendBoundary.onFrame(elapsedMs = 468L, speechProbability = 0.80f)
        sendBoundary.onFrame(elapsedMs = 500L, speechProbability = 0.80f)
        // Enter TRAILING_SILENCE first, then confirm resumed speech on exact 2000 ms boundary.
        val silenceStart = sendBoundary.onFrame(elapsedMs = 900L, speechProbability = 0.10f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, silenceStart.phase)
        val firstConfirmSend = sendBoundary.onFrame(elapsedMs = 2_468L, speechProbability = 0.45f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, firstConfirmSend.phase)
        val holdAt2500 = sendBoundary.onFrame(elapsedMs = 2_500L, speechProbability = 0.45f)
        assertEquals(AutoSendPhase.SPEAKING, holdAt2500.phase)
        assertEquals(0f, holdAt2500.sendProgress, 0.0001f)
    }

    @Test
    fun negativeAndNonMonotonicTimestampsDoNotRegressPhaseOrExtendSilence() {
        val detector = AutoSendDetector()

        // Negative first timestamp clamps to 0 ms.
        val negative = detector.onFrame(elapsedMs = -50L, speechProbability = 0.95f)
        assertEquals(AutoSendPhase.HAPTIC_GUARD, negative.phase)
        assertTrue(negative.shouldTriggerCue)

        // Advance past guard and confirm speech at 500 ms.
        detector.onFrame(elapsedMs = 468L, speechProbability = 0.80f)
        detector.onFrame(elapsedMs = 500L, speechProbability = 0.80f)

        // Regressing timestamp does not revert to HAPTIC_GUARD or trigger cue again.
        val regressedToGuard = detector.onFrame(elapsedMs = 50L, speechProbability = 0.90f)
        assertEquals(AutoSendPhase.SPEAKING, regressedToGuard.phase)
        assertFalse(regressedToGuard.shouldTriggerCue)

        // Silence midpoint at 1675 ms (0.5f progress), then stale 900 ms timestamp.
        val silenceMid = detector.onFrame(elapsedMs = 1_675L, speechProbability = 0.10f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, silenceMid.phase)
        assertEquals(0.5f, silenceMid.sendProgress, 0.0001f)

        val stale = detector.onFrame(elapsedMs = 900L, speechProbability = 0.10f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, stale.phase)
        assertEquals(0.5f, stale.sendProgress, 0.0001f)

        // Reaching 2500 ms triggers AUTO_SEND on schedule.
        val autoSend = detector.onFrame(elapsedMs = 2_500L, speechProbability = 0.10f)
        assertEquals(AutoSendPhase.AUTO_SEND, autoSend.phase)
        assertEquals(1f, autoSend.sendProgress, 0.0001f)
    }

    @Test
    fun frameGapAtOrPastSilenceTimeoutWhileSpeakingTriggersAutoSendOnSingleNoiseFrame() {
        val detector = AutoSendDetector()
        detector.onFrame(elapsedMs = 0L, speechProbability = 0f)
        detector.onFrame(elapsedMs = 468L, speechProbability = 0.80f)
        val speaking = detector.onFrame(elapsedMs = 500L, speechProbability = 0.80f)
        assertEquals(AutoSendPhase.SPEAKING, speaking.phase)

        // Jumping directly to 2500 ms (silenceMs == 2000 ms) with one frame above hold must AUTO_SEND.
        val gapNoise = detector.onFrame(elapsedMs = 2_500L, speechProbability = 0.40f)
        assertEquals(AutoSendPhase.AUTO_SEND, gapNoise.phase)
        assertEquals(1f, gapNoise.sendProgress, 0.0001f)
    }

    @Test
    fun exactHoldProbabilityBoundaryDoesNotCountTowardResumeConfirmation() {
        val detector = AutoSendDetector()
        detector.onFrame(elapsedMs = 0L, speechProbability = 0f)
        detector.onFrame(elapsedMs = 468L, speechProbability = 0.80f)
        detector.onFrame(elapsedMs = 500L, speechProbability = 0.80f)

        val silence = detector.onFrame(elapsedMs = 900L, speechProbability = 0.10f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, silence.phase)

        val exact1 = detector.onFrame(elapsedMs = 1_000L, speechProbability = 0.35f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, exact1.phase)
        val exact2 = detector.onFrame(elapsedMs = 1_032L, speechProbability = 0.35f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, exact2.phase)

        // Strictly above holdProb for two consecutive frames resumes SPEAKING.
        val above1 = detector.onFrame(elapsedMs = 1_100L, speechProbability = 0.351f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, above1.phase)
        val above2 = detector.onFrame(elapsedMs = 1_132L, speechProbability = 0.351f)
        assertEquals(AutoSendPhase.SPEAKING, above2.phase)
        assertEquals(0f, above2.sendProgress, 0.0001f)
    }
}
