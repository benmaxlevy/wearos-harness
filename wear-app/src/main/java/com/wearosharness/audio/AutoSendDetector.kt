package com.wearosharness.audio

data class AutoSendConfig(
    val hapticGuardMs: Long = 150L,
    val startProb: Float = 0.60f,
    val holdProb: Float = 0.35f,
    val startConfirmSamples: Int = 2,
    val resumeConfirmSamples: Int = 2,
    val silenceTimeoutMs: Long = 2_000L,
    val noSpeechTimeoutMs: Long = 4_000L,
    val sendIndicatorDelayMs: Long = 350L,
    val cancelIndicatorStartMs: Long = 1_500L,
)

enum class AutoSendPhase {
    HAPTIC_GUARD,
    ARMED,
    SPEAKING,
    TRAILING_SILENCE,
    AUTO_SEND,
    AUTO_CANCEL,
}

data class AutoSendSnapshot(
    val phase: AutoSendPhase,
    val shouldTriggerCue: Boolean,
    val sendProgress: Float,
    val cancelProgress: Float,
)

/**
 * Pure Kotlin state machine that guards against startup haptic buzz, applies probability
 * hysteresis with consecutive-frame confirmation on Silero VAD speech probabilities,
 * and signals [AutoSendPhase.AUTO_SEND] or [AutoSendPhase.AUTO_CANCEL].
 */
class AutoSendDetector(
    private val config: AutoSendConfig = AutoSendConfig(),
) {
    private var phase: AutoSendPhase = AutoSendPhase.HAPTIC_GUARD
    private var lastElapsedMs: Long = 0L
    private var cueEmitted: Boolean = false
    private var armedStartMs: Long = -1L
    private var lastAboveHoldAtMs: Long? = null
    private var consecutiveStart: Int = 0
    private var consecutiveResume: Int = 0

    fun onFrame(elapsedMs: Long, speechProbability: Float): AutoSendSnapshot {
        val t = maxOf(elapsedMs, lastElapsedMs)
        lastElapsedMs = t

        if (phase == AutoSendPhase.AUTO_SEND) {
            return snapshot(AutoSendPhase.AUTO_SEND, sendProgress = 1f)
        }
        if (phase == AutoSendPhase.AUTO_CANCEL) {
            return snapshot(AutoSendPhase.AUTO_CANCEL, cancelProgress = 1f)
        }

        val prob = if (speechProbability.isFinite()) speechProbability.coerceIn(0f, 1f) else 0f

        if (!cueEmitted) {
            return if (t >= config.noSpeechTimeoutMs) {
                phase = AutoSendPhase.AUTO_CANCEL
                snapshot(AutoSendPhase.AUTO_CANCEL, cancelProgress = 1f)
            } else {
                cueEmitted = true
                armedStartMs = t
                consecutiveStart = 0
                phase = AutoSendPhase.HAPTIC_GUARD
                snapshot(AutoSendPhase.HAPTIC_GUARD, shouldTriggerCue = true)
            }
        }

        if (t < armedStartMs + config.hapticGuardMs) {
            consecutiveStart = 0
            if (t >= config.noSpeechTimeoutMs) {
                phase = AutoSendPhase.AUTO_CANCEL
                return snapshot(AutoSendPhase.AUTO_CANCEL, cancelProgress = 1f)
            }
            phase = AutoSendPhase.HAPTIC_GUARD
            return snapshot(AutoSendPhase.HAPTIC_GUARD)
        }

        val lastSpeechMs = lastAboveHoldAtMs
        if (lastSpeechMs == null) {
            if (prob > config.startProb) {
                consecutiveStart++
                if (consecutiveStart >= config.startConfirmSamples.coerceAtLeast(1)) {
                    phase = AutoSendPhase.SPEAKING
                    lastAboveHoldAtMs = t
                    consecutiveStart = 0
                    return snapshot(AutoSendPhase.SPEAKING)
                }
            } else {
                consecutiveStart = 0
            }

            return if (t >= config.noSpeechTimeoutMs) {
                phase = AutoSendPhase.AUTO_CANCEL
                snapshot(AutoSendPhase.AUTO_CANCEL, cancelProgress = 1f)
            } else {
                phase = AutoSendPhase.ARMED
                val cancelProgress = rampProgress(
                    valueMs = t,
                    startMs = config.cancelIndicatorStartMs,
                    endMs = config.noSpeechTimeoutMs,
                )
                snapshot(AutoSendPhase.ARMED, cancelProgress = cancelProgress)
            }
        }

        val silenceMs = t - lastSpeechMs
        if (prob > config.holdProb) {
            if (phase == AutoSendPhase.SPEAKING && silenceMs < config.silenceTimeoutMs) {
                lastAboveHoldAtMs = t
                consecutiveResume = 0
                return snapshot(AutoSendPhase.SPEAKING)
            }
            consecutiveResume++
            if (consecutiveResume >= config.resumeConfirmSamples.coerceAtLeast(1)) {
                phase = AutoSendPhase.SPEAKING
                lastAboveHoldAtMs = t
                consecutiveResume = 0
                return snapshot(AutoSendPhase.SPEAKING)
            }
        } else {
            consecutiveResume = 0
        }

        if (silenceMs >= config.silenceTimeoutMs) {
            phase = AutoSendPhase.AUTO_SEND
            return snapshot(AutoSendPhase.AUTO_SEND, sendProgress = 1f)
        }

        phase = AutoSendPhase.TRAILING_SILENCE
        val sendProgress = rampProgress(
            valueMs = silenceMs,
            startMs = config.sendIndicatorDelayMs,
            endMs = config.silenceTimeoutMs,
        )
        return snapshot(AutoSendPhase.TRAILING_SILENCE, sendProgress = sendProgress)
    }

    private fun snapshot(
        phase: AutoSendPhase,
        shouldTriggerCue: Boolean = false,
        sendProgress: Float = 0f,
        cancelProgress: Float = 0f,
    ): AutoSendSnapshot = AutoSendSnapshot(
        phase = phase,
        shouldTriggerCue = shouldTriggerCue,
        sendProgress = sendProgress,
        cancelProgress = cancelProgress,
    )

    private fun rampProgress(valueMs: Long, startMs: Long, endMs: Long): Float {
        val span = endMs - startMs
        if (span <= 0L) return if (valueMs >= endMs) 1f else 0f
        return ((valueMs - startMs).coerceAtLeast(0L).toFloat() / span.toFloat()).coerceIn(0f, 1f)
    }
}
