package com.wearosharness.audio

import kotlin.math.log10

/**
 * Abstraction over instantaneous microphone level readings in decibels.
 * Allows swapping [MediaRecorderLevelSource] for a PCM `AudioRecord` implementation later.
 */
interface AudioLevelSource {
    fun readLevelDb(): Float
}

/**
 * Converts a linear peak amplitude (`0..32767`) to decibels via `20 * log10(amp + 1)`.
 */
fun amplitudeToDb(amplitude: Int): Float =
    (20.0 * log10(amplitude.coerceAtLeast(0) + 1.0)).toFloat()

/**
 * [AudioLevelSource] backed by an amplitude provider such as [AudioRecorder.maxAmplitude].
 */
class MediaRecorderLevelSource(
    private val amplitudeProvider: () -> Int,
) : AudioLevelSource {
    override fun readLevelDb(): Float = amplitudeToDb(amplitudeProvider())
}
