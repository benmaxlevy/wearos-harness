package com.wearosharness

import com.wearosharness.audio.AutoSendConfig
import com.wearosharness.audio.AutoSendDetector
import com.wearosharness.audio.AutoSendPhase
import com.wearosharness.audio.MediaRecorderLevelSource
import com.wearosharness.audio.amplitudeToDb
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.log10

class AutoSendDetectorTest {

    @Test
    fun amplitudeToDbAndMediaRecorderLevelSourceConvertLinearPeak() {
        assertEquals(0f, amplitudeToDb(-10), 0.0001f)
        assertEquals(0f, amplitudeToDb(0), 0.0001f)
        assertEquals((20.0 * log10(32768.0)).toFloat(), amplitudeToDb(32767), 0.0001f)

        var currentAmp = 0
        val source = MediaRecorderLevelSource { currentAmp }
        assertEquals(0f, source.readLevelDb(), 0.0001f)

        currentAmp = 999
        assertEquals(60f, source.readLevelDb(), 0.0001f)
    }

    @Test
    fun warmupDiscardsReadingsAndCalibratesSingleClampedBaselineWithOneCue() {
        val detector = AutoSendDetector()

        val warmup0 = detector.onSample(elapsedMs = 0L, levelDb = 95f)
        assertEquals(AutoSendPhase.WARMUP, warmup0.phase)
        assertTrue(warmup0.isCalibrating)
        assertFalse(warmup0.shouldTriggerCue)
        assertNull(warmup0.baselineDb)

        val warmup149 = detector.onSample(elapsedMs = 149L, levelDb = 95f)
        assertEquals(AutoSendPhase.WARMUP, warmup149.phase)
        assertTrue(warmup149.isCalibrating)
        assertFalse(warmup149.shouldTriggerCue)
        assertNull(warmup149.baselineDb)

        val calibrating150 = detector.onSample(elapsedMs = 150L, levelDb = 80f)
        assertEquals(AutoSendPhase.CALIBRATING, calibrating150.phase)
        assertTrue(calibrating150.isCalibrating)
        assertFalse(calibrating150.shouldTriggerCue)
        assertNull(calibrating150.baselineDb)

        val calibrating199 = detector.onSample(elapsedMs = 199L, levelDb = 80f)
        assertEquals(AutoSendPhase.CALIBRATING, calibrating199.phase)
        assertTrue(calibrating199.isCalibrating)
        assertFalse(calibrating199.shouldTriggerCue)
        assertNull(calibrating199.baselineDb)

        val calibrated = detector.onSample(elapsedMs = 200L, levelDb = 50f)
        assertEquals(AutoSendPhase.HAPTIC_GUARD, calibrated.phase)
        assertFalse(calibrated.isCalibrating)
        assertTrue(calibrated.shouldTriggerCue)
        assertEquals(50f, calibrated.baselineDb)

        // Subsequent reads never re-lock baseline or emit cue again.
        val next = detector.onSample(elapsedMs = 240L, levelDb = 90f)
        assertEquals(AutoSendPhase.HAPTIC_GUARD, next.phase)
        assertFalse(next.isCalibrating)
        assertFalse(next.shouldTriggerCue)
        assertEquals(50f, next.baselineDb)
    }

    @Test
    fun baselineClampsToConfiguredBounds() {
        val lowDetector = AutoSendDetector()
        val lowCal = lowDetector.onSample(elapsedMs = 200L, levelDb = 10f)
        assertEquals(44f, lowCal.baselineDb)
        assertTrue(lowCal.shouldTriggerCue)

        val highDetector = AutoSendDetector()
        val highCal = highDetector.onSample(elapsedMs = 200L, levelDb = 92f)
        assertEquals(66f, highCal.baselineDb)
        assertTrue(highCal.shouldTriggerCue)
    }

    @Test
    fun hapticGuardIgnoresStartupBuzzSpikesUntilGuardEnd() {
        val detector = AutoSendDetector()
        // Calibrate slightly late at 210 ms -> guard active while elapsedMs < 360 ms.
        val cal = detector.onSample(elapsedMs = 210L, levelDb = 40f)
        assertTrue(cal.shouldTriggerCue)
        assertEquals(AutoSendPhase.HAPTIC_GUARD, cal.phase)

        val spike1 = detector.onSample(elapsedMs = 250L, levelDb = 90f)
        assertEquals(AutoSendPhase.HAPTIC_GUARD, spike1.phase)
        assertFalse(spike1.shouldTriggerCue)

        val spike2 = detector.onSample(elapsedMs = 359L, levelDb = 90f)
        assertEquals(AutoSendPhase.HAPTIC_GUARD, spike2.phase)

        val armed = detector.onSample(elapsedMs = 360L, levelDb = 45f)
        assertEquals(AutoSendPhase.ARMED, armed.phase)
        assertEquals(0f, armed.cancelProgress, 0.0001f)
    }

    @Test
    fun dualCushionHysteresisUsesStart15DbAndHold10Db() {
        val detector = AutoSendDetector()
        detector.onSample(elapsedMs = 200L, levelDb = 45f)

        // Exactly at +15 dB (60f) does NOT enter SPEAKING.
        val atStartThreshold = detector.onSample(elapsedMs = 350L, levelDb = 60f)
        assertEquals(AutoSendPhase.ARMED, atStartThreshold.phase)

        // Between +10 and +15 dB while armed does NOT enter SPEAKING.
        val betweenCushions = detector.onSample(elapsedMs = 400L, levelDb = 57f)
        assertEquals(AutoSendPhase.ARMED, betweenCushions.phase)

        // Strictly above +15 dB enters SPEAKING.
        val speechStart = detector.onSample(elapsedMs = 500L, levelDb = 60.1f)
        assertEquals(AutoSendPhase.SPEAKING, speechStart.phase)
        assertEquals(0f, speechStart.sendProgress, 0.0001f)

        // Strictly above +10 dB holds SPEAKING.
        val holdAbove = detector.onSample(elapsedMs = 900L, levelDb = 55.1f)
        assertEquals(AutoSendPhase.SPEAKING, holdAbove.phase)
        assertEquals(0f, holdAbove.sendProgress, 0.0001f)

        // Exactly at +10 dB (55f) enters TRAILING_SILENCE.
        val atHoldThreshold = detector.onSample(elapsedMs = 1_000L, levelDb = 55f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, atHoldThreshold.phase)
        assertEquals(0f, atHoldThreshold.sendProgress, 0.0001f)
    }

    @Test
    fun trailingSilenceRampsAfterDelayIgnoresSingleBreathAndAutoSendsAt2000Ms() {
        val detector = AutoSendDetector()
        detector.onSample(elapsedMs = 200L, levelDb = 45f)
        detector.onSample(elapsedMs = 500L, levelDb = 65f) // lastAboveHoldAtMs = 500

        // First 350 ms of silence stays at 0f.
        val silence350 = detector.onSample(elapsedMs = 850L, levelDb = 45f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, silence350.phase)
        assertEquals(0f, silence350.sendProgress, 0.0001f)

        // Midpoint of 350..2000 ms is silenceMs = 1175 ms -> elapsedMs = 1675 ms.
        val silenceMid = detector.onSample(elapsedMs = 1_675L, levelDb = 45f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, silenceMid.phase)
        assertEquals(0.5f, silenceMid.sendProgress, 0.0001f)

        // Single 40 ms breath/spike above hold does NOT interrupt countdown.
        val singleSpike = detector.onSample(elapsedMs = 1_715L, levelDb = 58f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, singleSpike.phase)
        assertTrue(singleSpike.sendProgress > 0.5f)

        // Quiet poll resets consecutive confirmation count.
        val backQuiet = detector.onSample(elapsedMs = 1_755L, levelDb = 45f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, backQuiet.phase)

        // Two consecutive polls above hold confirm resumed speech and reset timer.
        val resumeFirst = detector.onSample(elapsedMs = 1_860L, levelDb = 56f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, resumeFirst.phase)
        val resumed = detector.onSample(elapsedMs = 1_900L, levelDb = 56f)
        assertEquals(AutoSendPhase.SPEAKING, resumed.phase)
        assertEquals(0f, resumed.sendProgress, 0.0001f)

        // Just before 2000 ms since resumed speech (1900 + 1999 = 3899).
        val almostSend = detector.onSample(elapsedMs = 3_899L, levelDb = 45f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, almostSend.phase)
        assertTrue(almostSend.sendProgress >= 0.99f && almostSend.sendProgress < 1f)

        // Single spike right at 2000 ms still triggers AUTO_SEND.
        val autoSend = detector.onSample(elapsedMs = 3_900L, levelDb = 60f)
        assertEquals(AutoSendPhase.AUTO_SEND, autoSend.phase)
        assertEquals(1f, autoSend.sendProgress, 0.0001f)
        assertEquals(0f, autoSend.cancelProgress, 0.0001f)

        // Terminal state is sticky even if loud audio arrives afterward.
        val stickyLoud = detector.onSample(elapsedMs = 4_200L, levelDb = 90f)
        assertEquals(AutoSendPhase.AUTO_SEND, stickyLoud.phase)
        assertEquals(1f, stickyLoud.sendProgress, 0.0001f)
        assertFalse(stickyLoud.shouldTriggerCue)
    }

    @Test
    fun noSpeechRampsCancelProgressFrom1500MsAndAutoCancelsAt4000Ms() {
        val detector = AutoSendDetector()
        detector.onSample(elapsedMs = 200L, levelDb = 40f)

        val beforeStart = detector.onSample(elapsedMs = 1_499L, levelDb = 42f)
        assertEquals(AutoSendPhase.ARMED, beforeStart.phase)
        assertEquals(0f, beforeStart.cancelProgress, 0.0001f)

        val atStart = detector.onSample(elapsedMs = 1_500L, levelDb = 42f)
        assertEquals(AutoSendPhase.ARMED, atStart.phase)
        assertEquals(0f, atStart.cancelProgress, 0.0001f)

        // Midpoint of 1500..4000 ms is 2750 ms.
        val midpoint = detector.onSample(elapsedMs = 2_750L, levelDb = 42f)
        assertEquals(AutoSendPhase.ARMED, midpoint.phase)
        assertEquals(0.5f, midpoint.cancelProgress, 0.0001f)

        val beforeCancel = detector.onSample(elapsedMs = 3_999L, levelDb = 42f)
        assertEquals(AutoSendPhase.ARMED, beforeCancel.phase)
        assertTrue(beforeCancel.cancelProgress >= 0.99f && beforeCancel.cancelProgress < 1f)

        val autoCancel = detector.onSample(elapsedMs = 4_000L, levelDb = 42f)
        assertEquals(AutoSendPhase.AUTO_CANCEL, autoCancel.phase)
        assertEquals(1f, autoCancel.cancelProgress, 0.0001f)
        assertEquals(0f, autoCancel.sendProgress, 0.0001f)

        // Terminal state is sticky even if loud audio arrives afterward.
        val stickyLoud = detector.onSample(elapsedMs = 4_500L, levelDb = 90f)
        assertEquals(AutoSendPhase.AUTO_CANCEL, stickyLoud.phase)
        assertEquals(1f, stickyLoud.cancelProgress, 0.0001f)
        assertFalse(stickyLoud.shouldTriggerCue)
    }

    @Test
    fun speechAfterCancelIndicatorStartsClearsCancelProgress() {
        val detector = AutoSendDetector()
        detector.onSample(elapsedMs = 200L, levelDb = 40f)

        val ramping = detector.onSample(elapsedMs = 2_750L, levelDb = 42f)
        assertEquals(0.5f, ramping.cancelProgress, 0.0001f)

        val speaking = detector.onSample(elapsedMs = 3_000L, levelDb = 65f)
        assertEquals(AutoSendPhase.SPEAKING, speaking.phase)
        assertEquals(0f, speaking.cancelProgress, 0.0001f)
        assertEquals(0f, speaking.sendProgress, 0.0001f)
    }

    @Test
    fun nonFiniteReadingsSanitizeBaselineAndStayNonSpeechWhenActive() {
        val detector = AutoSendDetector()

        val calibrated = detector.onSample(elapsedMs = 200L, levelDb = Float.NaN)
        assertEquals(AutoSendPhase.HAPTIC_GUARD, calibrated.phase)
        assertTrue(calibrated.shouldTriggerCue)
        assertEquals(44f, calibrated.baselineDb)

        val nanArmed = detector.onSample(elapsedMs = 350L, levelDb = Float.NaN)
        assertEquals(AutoSendPhase.ARMED, nanArmed.phase)

        // Speech above 44 + 15 = 59 dB still detected cleanly.
        val speaking = detector.onSample(elapsedMs = 500L, levelDb = 65f)
        assertEquals(AutoSendPhase.SPEAKING, speaking.phase)

        // NaN during speech/silence acts as non-speech and does not reset silence timer.
        val nanSilence = detector.onSample(elapsedMs = 1_675L, levelDb = Float.NaN)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, nanSilence.phase)
        assertEquals(0.5f, nanSilence.sendProgress, 0.0001f)

        val autoSend = detector.onSample(elapsedMs = 2_500L, levelDb = Float.NaN)
        assertEquals(AutoSendPhase.AUTO_SEND, autoSend.phase)
        assertEquals(1f, autoSend.sendProgress, 0.0001f)
    }

    @Test
    fun lateCalibrationAtOrAfterNoSpeechTimeoutAutoCancelsWithoutCue() {
        val atTimeout = AutoSendDetector()
        val cancelAt4000 = atTimeout.onSample(elapsedMs = 4_000L, levelDb = 45f)
        assertEquals(AutoSendPhase.AUTO_CANCEL, cancelAt4000.phase)
        assertFalse(cancelAt4000.isCalibrating)
        assertFalse(cancelAt4000.shouldTriggerCue)
        assertEquals(1f, cancelAt4000.cancelProgress, 0.0001f)
        assertNull(cancelAt4000.baselineDb)

        val pastTimeout = AutoSendDetector()
        val cancelPast4000 = pastTimeout.onSample(elapsedMs = 4_500L, levelDb = 90f)
        assertEquals(AutoSendPhase.AUTO_CANCEL, cancelPast4000.phase)
        assertFalse(cancelPast4000.shouldTriggerCue)
        assertEquals(1f, cancelPast4000.cancelProgress, 0.0001f)
    }

    @Test
    fun degenerateIndicatorSpansStayAtZeroUntilTimeout() {
        val detector = AutoSendDetector(
            AutoSendConfig(
                sendIndicatorDelayMs = 2_500L,
                silenceTimeoutMs = 2_000L,
                cancelIndicatorStartMs = 4_000L,
                noSpeechTimeoutMs = 4_000L,
            ),
        )
        detector.onSample(elapsedMs = 200L, levelDb = 40f)

        val armedBeforeTimeout = detector.onSample(elapsedMs = 3_999L, levelDb = 42f)
        assertEquals(AutoSendPhase.ARMED, armedBeforeTimeout.phase)
        assertEquals(0f, armedBeforeTimeout.cancelProgress, 0.0001f)

        // Start speaking at 3_999 ms is still allowed before timeout.
        val detector2 = AutoSendDetector(
            AutoSendConfig(
                sendIndicatorDelayMs = 2_500L,
                silenceTimeoutMs = 2_000L,
                cancelIndicatorStartMs = 4_500L,
                noSpeechTimeoutMs = 4_000L,
            ),
        )
        detector2.onSample(elapsedMs = 200L, levelDb = 40f)
        detector2.onSample(elapsedMs = 500L, levelDb = 60f)

        val silenceBeforeTimeout = detector2.onSample(elapsedMs = 2_499L, levelDb = 40f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, silenceBeforeTimeout.phase)
        assertEquals(0f, silenceBeforeTimeout.sendProgress, 0.0001f)

        val autoSend = detector2.onSample(elapsedMs = 2_500L, levelDb = 40f)
        assertEquals(AutoSendPhase.AUTO_SEND, autoSend.phase)
        assertEquals(1f, autoSend.sendProgress, 0.0001f)
    }

    @Test
    fun speechTakesPrecedenceAtExactTimeoutBoundaries() {
        val cancelBoundary = AutoSendDetector()
        cancelBoundary.onSample(elapsedMs = 200L, levelDb = 45f)
        val speechAt4000 = cancelBoundary.onSample(elapsedMs = 4_000L, levelDb = 65f)
        assertEquals(AutoSendPhase.SPEAKING, speechAt4000.phase)
        assertEquals(0f, speechAt4000.cancelProgress, 0.0001f)

        val sendBoundary = AutoSendDetector()
        sendBoundary.onSample(elapsedMs = 200L, levelDb = 45f)
        sendBoundary.onSample(elapsedMs = 500L, levelDb = 65f)
        // Enter TRAILING_SILENCE first, then require two consecutive polls above hold to confirm resumed speech.
        val silenceStart = sendBoundary.onSample(elapsedMs = 900L, levelDb = 45f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, silenceStart.phase)
        val firstConfirm = sendBoundary.onSample(elapsedMs = 2_460L, levelDb = 56f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, firstConfirm.phase)
        val holdAt2500 = sendBoundary.onSample(elapsedMs = 2_500L, levelDb = 56f)
        assertEquals(AutoSendPhase.SPEAKING, holdAt2500.phase)
        assertEquals(0f, holdAt2500.sendProgress, 0.0001f)
    }

    @Test
    fun negativeAndNonMonotonicTimestampsDoNotRegressPhaseOrExtendSilence() {
        val detector = AutoSendDetector()

        val negative = detector.onSample(elapsedMs = -50L, levelDb = 90f)
        assertEquals(AutoSendPhase.WARMUP, negative.phase)
        assertTrue(negative.isCalibrating)

        val calibrated = detector.onSample(elapsedMs = 200L, levelDb = 45f)
        assertEquals(AutoSendPhase.HAPTIC_GUARD, calibrated.phase)
        assertTrue(calibrated.shouldTriggerCue)

        // Regressing back into warmup does not reset phase or baseline.
        val regressedToWarmup = detector.onSample(elapsedMs = 100L, levelDb = 90f)
        assertEquals(AutoSendPhase.HAPTIC_GUARD, regressedToWarmup.phase)
        assertFalse(regressedToWarmup.shouldTriggerCue)
        assertEquals(45f, regressedToWarmup.baselineDb)

        // Speech at 500 ms, silence at 1675 ms (0.5f progress), then stale 900 ms.
        detector.onSample(elapsedMs = 500L, levelDb = 65f)
        val silenceMid = detector.onSample(elapsedMs = 1_675L, levelDb = 45f)
        assertEquals(0.5f, silenceMid.sendProgress, 0.0001f)

        val stale = detector.onSample(elapsedMs = 900L, levelDb = 45f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, stale.phase)
        assertEquals(0.5f, stale.sendProgress, 0.0001f)

        // Reaching 2500 ms triggers AUTO_SEND on schedule.
        val autoSend = detector.onSample(elapsedMs = 2_500L, levelDb = 45f)
        assertEquals(AutoSendPhase.AUTO_SEND, autoSend.phase)
        assertEquals(1f, autoSend.sendProgress, 0.0001f)
    }
}
