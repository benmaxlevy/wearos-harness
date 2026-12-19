package com.wearosharness.audio

data class AutoSendConfig(
    val warmupMs: Long = 150L,
    val baselineWindowMs: Long = 50L,
    val hapticGuardMs: Long = 150L,
    val sampleIntervalMs: Long = 40L,
    val baselineMinDb: Float = 44f,
    val baselineMaxDb: Float = 66f,
    val startCushionDb: Float = 15f,
    val holdCushionDb: Float = 10f,
    val resumeConfirmSamples: Int = 2,
    val silenceTimeoutMs: Long = 2_000L,
    val noSpeechTimeoutMs: Long = 4_000L,
    val sendIndicatorDelayMs: Long = 350L,
    val cancelIndicatorStartMs: Long = 1_500L,
)

enum class AutoSendPhase {
    WARMUP,
    CALIBRATING,
    HAPTIC_GUARD,
    ARMED,
    SPEAKING,
    TRAILING_SILENCE,
    AUTO_SEND,
    AUTO_CANCEL,
}

data class AutoSendSnapshot(
    val phase: AutoSendPhase,
    val isCalibrating: Boolean,
    val shouldTriggerCue: Boolean,
    val sendProgress: Float,
    val cancelProgress: Float,
    val baselineDb: Float? = null,
)

/**
 * Pure Kotlin state machine that calibrates a single baseline dB reading,
 * guards against startup haptic buzz, applies dual-cushion hysteresis on raw dB readings,
 * and signals [AutoSendPhase.AUTO_SEND] or [AutoSendPhase.AUTO_CANCEL].
 */
class AutoSendDetector(
    private val config: AutoSendConfig = AutoSendConfig(),
) {
    private var phase: AutoSendPhase = AutoSendPhase.WARMUP
    private var lastElapsedMs: Long = 0L
    private var baselineDb: Float? = null
    private var calibratedAtMs: Long = -1L
    private var lastAboveHoldAtMs: Long? = null
    private var consecutiveAboveHold: Int = 0

    fun onSample(elapsedMs: Long, levelDb: Float): AutoSendSnapshot {
        val t = maxOf(elapsedMs, lastElapsedMs)
        lastElapsedMs = t

        if (phase == AutoSendPhase.AUTO_SEND) {
            return snapshot(AutoSendPhase.AUTO_SEND, sendProgress = 1f)
        }
        if (phase == AutoSendPhase.AUTO_CANCEL) {
            return snapshot(AutoSendPhase.AUTO_CANCEL, cancelProgress = 1f)
        }

        val currentBaseline = baselineDb
        if (currentBaseline == null) {
            val calibrationEndMs = config.warmupMs + config.baselineWindowMs
            return when {
                t < config.warmupMs -> {
                    phase = AutoSendPhase.WARMUP
                    snapshot(AutoSendPhase.WARMUP, isCalibrating = true)
                }

                t < calibrationEndMs -> {
                    phase = AutoSendPhase.CALIBRATING
                    snapshot(AutoSendPhase.CALIBRATING, isCalibrating = true)
                }

                t >= config.noSpeechTimeoutMs -> {
                    phase = AutoSendPhase.AUTO_CANCEL
                    snapshot(AutoSendPhase.AUTO_CANCEL, cancelProgress = 1f)
                }

                else -> {
                    val safeLevelDb = if (levelDb.isFinite()) levelDb else config.baselineMinDb
                    baselineDb = safeLevelDb.coerceIn(config.baselineMinDb, config.baselineMaxDb)
                    calibratedAtMs = t
                    phase = AutoSendPhase.HAPTIC_GUARD
                    snapshot(AutoSendPhase.HAPTIC_GUARD, shouldTriggerCue = true)
                }
            }
        }

        if (t < calibratedAtMs + config.hapticGuardMs) {
            phase = AutoSendPhase.HAPTIC_GUARD
            return snapshot(AutoSendPhase.HAPTIC_GUARD)
        }

        val lastSpeechMs = lastAboveHoldAtMs
        if (lastSpeechMs == null) {
            return when {
                levelDb > currentBaseline + config.startCushionDb -> {
                    phase = AutoSendPhase.SPEAKING
                    lastAboveHoldAtMs = t
                    snapshot(AutoSendPhase.SPEAKING)
                }

                t >= config.noSpeechTimeoutMs -> {
                    phase = AutoSendPhase.AUTO_CANCEL
                    snapshot(AutoSendPhase.AUTO_CANCEL, cancelProgress = 1f)
                }

                else -> {
                    phase = AutoSendPhase.ARMED
                    val cancelProgress = rampProgress(
                        valueMs = t,
                        startMs = config.cancelIndicatorStartMs,
                        endMs = config.noSpeechTimeoutMs,
                    )
                    snapshot(AutoSendPhase.ARMED, cancelProgress = cancelProgress)
                }
            }
        }

        if (levelDb > currentBaseline + config.holdCushionDb) {
            if (phase == AutoSendPhase.SPEAKING) {
                lastAboveHoldAtMs = t
                consecutiveAboveHold = 0
                return snapshot(AutoSendPhase.SPEAKING)
            }
            consecutiveAboveHold++
            if (consecutiveAboveHold >= config.resumeConfirmSamples.coerceAtLeast(1)) {
                phase = AutoSendPhase.SPEAKING
                lastAboveHoldAtMs = t
                consecutiveAboveHold = 0
                return snapshot(AutoSendPhase.SPEAKING)
            }
        } else {
            consecutiveAboveHold = 0
        }

        val silenceMs = t - lastSpeechMs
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
        isCalibrating: Boolean = false,
        shouldTriggerCue: Boolean = false,
        sendProgress: Float = 0f,
        cancelProgress: Float = 0f,
    ): AutoSendSnapshot = AutoSendSnapshot(
        phase = phase,
        isCalibrating = isCalibrating,
        shouldTriggerCue = shouldTriggerCue,
        sendProgress = sendProgress,
        cancelProgress = cancelProgress,
        baselineDb = baselineDb,
    )

    private fun rampProgress(valueMs: Long, startMs: Long, endMs: Long): Float {
        val span = endMs - startMs
        if (span <= 0L) return if (valueMs >= endMs) 1f else 0f
        return ((valueMs - startMs).coerceAtLeast(0L).toFloat() / span.toFloat()).coerceIn(0f, 1f)
    }
}
