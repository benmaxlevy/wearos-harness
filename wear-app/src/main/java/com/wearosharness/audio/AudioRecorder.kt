package com.wearosharness.audio

import android.content.Context
import android.media.MediaRecorder
import android.os.Build
import java.io.File
import java.io.IOException

/**
 * Records mono AAC `.m4a` clips under `filesDir/captures/<client_capture_id>.m4a`
 * matching the Design Doc Section 4.3 audio profile (16 kHz, 32 kbps, max 60 s).
 */
class AudioRecorder(private val context: Context) {

    private val recorderLock = Any()
    private var recorder: MediaRecorder? = null
    private var currentFile: File? = null

    fun start(clientCaptureId: String, onMaxDurationReached: () -> Unit): File =
        synchronized(recorderLock) {
            stopSilently()

            val capturesDir = File(context.filesDir, CAPTURES_DIR).apply { mkdirs() }
            val outputFile = File(capturesDir, "$clientCaptureId.m4a")
            if (outputFile.exists()) {
                outputFile.delete()
            }

            val mediaRecorder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                MediaRecorder(context)
            } else {
                @Suppress("DEPRECATION")
                MediaRecorder()
            }

            try {
                mediaRecorder.apply {
                    setAudioSource(MediaRecorder.AudioSource.MIC)
                    setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
                    setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
                    setAudioSamplingRate(SAMPLE_RATE_HZ)
                    setAudioChannels(CHANNEL_COUNT)
                    setAudioEncodingBitRate(BIT_RATE_BPS)
                    setMaxDuration(MAX_DURATION_MS)
                    setOutputFile(outputFile.absolutePath)
                    setOnInfoListener { _, what, _ ->
                        if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED) {
                            onMaxDurationReached()
                        }
                    }
                    prepare()
                    start()
                }
                recorder = mediaRecorder
                currentFile = outputFile
                outputFile
            } catch (e: RuntimeException) {
                mediaRecorder.release()
                outputFile.delete()
                throw IOException("Failed to start audio recording", e)
            } catch (e: IOException) {
                mediaRecorder.release()
                outputFile.delete()
                throw e
            }
        }

    fun maxAmplitude(): Int = synchronized(recorderLock) {
        val active = recorder ?: return 0
        try {
            active.maxAmplitude
        } catch (_: RuntimeException) {
            0
        }
    }

    fun stop(): File? = synchronized(recorderLock) {
        val active = recorder ?: return null
        val file = currentFile
        recorder = null
        currentFile = null

        try {
            active.stop()
            file?.takeIf { it.exists() && it.length() > 0L }
        } catch (_: RuntimeException) {
            file?.delete()
            null
        } finally {
            active.release()
        }
    }

    fun cancel() = synchronized(recorderLock) {
        val file = currentFile
        stopSilently()
        file?.delete()
    }

    private fun stopSilently() = synchronized(recorderLock) {
        val active = recorder ?: return
        recorder = null
        currentFile = null
        try {
            active.stop()
        } catch (_: RuntimeException) {
            // Ignore stop failures when cancelling an unstarted/short clip.
        } finally {
            active.release()
        }
    }

    companion object {
        const val MIME_TYPE = "audio/mp4"
        const val MAX_DURATION_MS = 60_000
        private const val CAPTURES_DIR = "captures"
        private const val SAMPLE_RATE_HZ = 16_000
        private const val CHANNEL_COUNT = 1
        private const val BIT_RATE_BPS = 32_000
    }
}
