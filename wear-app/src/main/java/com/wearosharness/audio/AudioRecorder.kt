package com.wearosharness.audio

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.MediaMuxer
import android.media.MediaRecorder
import android.os.Process
import android.os.SystemClock
import java.io.File
import java.io.IOException
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Records mono AAC-LC `.m4a` clips under `filesDir/captures/<client_capture_id>.m4a`
 * matching the Worker upload contract (`audio/mp4`, 16 kHz, mono, 32 kbps, max 60 s).
 *
 * Uses a single [AudioRecord] feeding both a [MediaCodec] + [MediaMuxer] encoder and an
 * optional [onFrame] callback with fixed 512-sample PCM16 frames on the capture thread.
 */
class AudioRecorder(private val context: Context) {

    private val startLock = Any()
    private val recorderLock = Any()
    private var activeSession: RecordingSession? = null

    /**
     * Starts capturing immediately to `filesDir/captures/<clientCaptureId>.m4a`.
     *
     * Any previously active session is stopped and finalized before the microphone is reopened.
     * [onFrame] runs on the dedicated capture thread without holding [recorderLock] and receives
     * a fresh copy of each 512-sample PCM16 frame alongside monotonic `elapsedMs`; keep it fast.
     * [onMaxDurationReached] is invoked without holding [recorderLock] once [MAX_DURATION_MS]
     * of audio has been captured and finalized.
     */
    fun start(
        clientCaptureId: String,
        onMaxDurationReached: () -> Unit,
        onFrame: (pcm16: ShortArray, elapsedMs: Long) -> Unit = { _, _ -> },
        onCaptureEnded: () -> Unit = {},
        maxDurationSeconds: Int = 60,
    ): File = synchronized(startLock) {
        takeActiveSession()?.let { previous ->
            finishSession(previous, cancel = false)
        }

        val capturesDir = File(context.filesDir, CAPTURES_DIR).apply { mkdirs() }
        val outputFile = File(capturesDir, "$clientCaptureId.m4a")
        if (outputFile.exists()) {
            outputFile.delete()
        }

        var audioRecord: AudioRecord? = null
        var audioRecordStarted = false
        var codec: MediaCodec? = null
        var codecStarted = false
        var muxer: MediaMuxer? = null

        try {
            val createdRecord = createInitializedAudioRecord()
            audioRecord = createdRecord

            val format = MediaFormat.createAudioFormat(
                MediaFormat.MIMETYPE_AUDIO_AAC,
                SAMPLE_RATE_HZ,
                CHANNEL_COUNT,
            ).apply {
                setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
                setInteger(MediaFormat.KEY_BIT_RATE, BIT_RATE_BPS)
                setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, FRAME_BUFFER_BYTES)
            }

            val createdCodec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC)
            codec = createdCodec
            createdCodec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            createdCodec.start()
            codecStarted = true

            val createdMuxer = MediaMuxer(
                outputFile.absolutePath,
                MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4,
            )
            muxer = createdMuxer

            try {
                createdRecord.startRecording()
                audioRecordStarted = true
            } catch (e: SecurityException) {
                throw IOException("Missing audio recording permission", e)
            }
            if (createdRecord.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                throw IOException("AudioRecord failed to enter recording state")
            }

            val session = RecordingSession(
                outputFile = outputFile,
                audioRecord = createdRecord,
                codec = createdCodec,
                muxer = createdMuxer,
                onMaxDurationReached = onMaxDurationReached,
                maxSamples = SAMPLE_RATE_HZ.toLong() * maxDurationSeconds.coerceIn(15, 60) / 1L,
                onFrame = onFrame,
                onCaptureEnded = onCaptureEnded,
            )
            val thread = Thread({ runCaptureLoop(session) }, "AudioRecorderThread")
            session.thread = thread

            synchronized(recorderLock) {
                activeSession = session
                try {
                    thread.start()
                } catch (t: Throwable) {
                    activeSession = null
                    throw t
                }
            }
            outputFile
        } catch (e: IOException) {
            releaseSetupResources(audioRecord, audioRecordStarted, codec, codecStarted, muxer, outputFile)
            throw e
        } catch (e: RuntimeException) {
            releaseSetupResources(audioRecord, audioRecordStarted, codec, codecStarted, muxer, outputFile)
            throw IOException("Failed to start audio recording", e)
        } catch (t: Throwable) {
            releaseSetupResources(audioRecord, audioRecordStarted, codec, codecStarted, muxer, outputFile)
            throw t
        }
    }

    /**
     * Stops the active recording, waits for EOS flush and muxer finalization (unless invoked
     * from the capture thread itself), and returns the `.m4a` file if non-empty.
     */
    fun stop(): File? {
        val session = takeActiveSession() ?: return null
        return finishSession(session, cancel = false)
    }

    /**
     * Cancels the active recording, stops capture without waiting for EOS encoding,
     * joins the capture thread, and deletes the partial `.m4a` file.
     */
    fun cancel() {
        val session = takeActiveSession() ?: return
        finishSession(session, cancel = true)
    }

    private fun takeActiveSession(): RecordingSession? = synchronized(recorderLock) {
        val session = activeSession
        activeSession = null
        session
    }

    private fun finishSession(session: RecordingSession, cancel: Boolean): File? {
        session.stopRequested.set(true)
        if (cancel) {
            session.cancelled.set(true)
        }
        stopAudioRecordSafely(session)

        val thread = session.thread
        if (thread != null && Thread.currentThread() !== thread) {
            var interrupted = false
            while (true) {
                try {
                    thread.join()
                    break
                } catch (_: InterruptedException) {
                    interrupted = true
                }
            }
            if (interrupted) {
                Thread.currentThread().interrupt()
            }
        }

        return if (cancel) {
            session.outputFile.delete()
            session.finalizedFile = null
            null
        } else {
            session.finalizedFile?.takeIf { it.exists() && it.length() > 0L }
        }
    }

    private fun runCaptureLoop(session: RecordingSession) {
        Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO)

        val encoder = AacMuxerEncoder(session)
        val readBuffer = ShortArray(FRAME_SAMPLES)
        val frameBuffer = ShortArray(FRAME_SAMPLES)
        var frameFilled = 0
        var totalSamplesRead = 0L
        var maxDurationReached = false
        var readError = false
        var codecError = false
        var muxerStopFailed = false

        val startElapsedMs = SystemClock.elapsedRealtime()

        try {
            while (!session.stopRequested.get() && !session.cancelled.get() && totalSamplesRead < session.maxSamples) {
                val maxToRead = minOf(readBuffer.size.toLong(), session.maxSamples - totalSamplesRead).toInt()
                val samplesRead = try {
                    session.audioRecord.read(readBuffer, 0, maxToRead)
                } catch (_: RuntimeException) {
                    if (!session.stopRequested.get() && !session.cancelled.get()) {
                        readError = true
                    }
                    break
                }

                if (session.stopRequested.get() || session.cancelled.get()) {
                    break
                }
                if (samplesRead < 0) {
                    readError = true
                    break
                }
                if (samplesRead == 0) {
                    Thread.yield()
                    continue
                }

                var readOffset = 0
                while (readOffset < samplesRead && !session.stopRequested.get() && !session.cancelled.get()) {
                    val toCopy = minOf(FRAME_SAMPLES - frameFilled, samplesRead - readOffset)
                    System.arraycopy(readBuffer, readOffset, frameBuffer, frameFilled, toCopy)
                    frameFilled += toCopy
                    readOffset += toCopy
                    totalSamplesRead += toCopy

                    if (frameFilled == FRAME_SAMPLES) {
                        val frameCopy = frameBuffer.copyOf()
                        frameFilled = 0
                        val elapsedMs = (SystemClock.elapsedRealtime() - startElapsedMs).coerceAtLeast(0L)
                        try {
                            encoder.encodeSamples(frameCopy, FRAME_SAMPLES)
                        } catch (_: RuntimeException) {
                            codecError = true
                            break
                        }
                        session.onFrame(frameCopy, elapsedMs)
                    }
                }

                if (codecError) {
                    break
                }
                if (totalSamplesRead >= session.maxSamples) {
                    maxDurationReached = true
                    break
                }
            }

            if (!session.cancelled.get() && !readError && !codecError && (totalSamplesRead > 0L || frameFilled > 0)) {
                try {
                    if (frameFilled > 0) {
                        encoder.encodeSamples(frameBuffer, frameFilled)
                        frameFilled = 0
                    }
                    if (encoder.totalSamplesQueued > 0L) {
                        encoder.finishWithEos()
                    }
                } catch (_: RuntimeException) {
                    codecError = true
                }
            }
        } finally {
            releaseAudioRecordSafely(session)
            try {
                session.codec.stop()
            } catch (_: RuntimeException) {
                // Ignore stop failures when closing a short or failed codec session.
            } finally {
                try {
                    session.codec.release()
                } catch (_: RuntimeException) {
                    // Best-effort release.
                }
            }
            if (encoder.muxerStarted && encoder.wroteAnySample) {
                try {
                    session.muxer.stop()
                } catch (_: RuntimeException) {
                    muxerStopFailed = true
                }
            }
            try {
                session.muxer.release()
            } catch (_: RuntimeException) {
                // Best-effort release.
            }

            val valid = !session.cancelled.get() &&
                !readError &&
                !codecError &&
                !muxerStopFailed &&
                encoder.muxerStarted &&
                encoder.wroteAnySample &&
                session.outputFile.exists() &&
                session.outputFile.length() > 0L

            if (valid) {
                session.finalizedFile = session.outputFile
            } else {
                session.outputFile.delete()
                session.finalizedFile = null
            }
            session.onCaptureEnded()
        }

        if (maxDurationReached &&
            !readError &&
            !codecError &&
            !muxerStopFailed &&
            session.finalizedFile != null &&
            !session.cancelled.get() &&
            !session.stopRequested.get()
        ) {
            session.onMaxDurationReached()
        }
    }

    private fun createInitializedAudioRecord(): AudioRecord {
        val minBuf = AudioRecord.getMinBufferSize(
            SAMPLE_RATE_HZ,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBuf == AudioRecord.ERROR_BAD_VALUE || minBuf == AudioRecord.ERROR || minBuf <= 0) {
            throw IOException("Invalid AudioRecord min buffer size: $minBuf")
        }
        val bufferSizeBytes = maxOf(minBuf * 2, AUDIO_RECORD_MIN_BUFFER_BYTES)

        val voiceRecognitionRecord = tryCreateAudioRecord(
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            bufferSizeBytes,
        )
        if (voiceRecognitionRecord != null) {
            return voiceRecognitionRecord
        }

        val micRecord = tryCreateAudioRecord(
            MediaRecorder.AudioSource.MIC,
            bufferSizeBytes,
        )
        if (micRecord != null) {
            return micRecord
        }

        throw IOException("Failed to initialize AudioRecord with VOICE_RECOGNITION or MIC")
    }

    // Callers verify RECORD_AUDIO before calling start(); SecurityException is still caught and wrapped.
    @SuppressLint("MissingPermission")
    private fun tryCreateAudioRecord(audioSource: Int, bufferSizeBytes: Int): AudioRecord? {
        val candidate = try {
            AudioRecord(
                audioSource,
                SAMPLE_RATE_HZ,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                bufferSizeBytes,
            )
        } catch (e: SecurityException) {
            throw IOException("Missing audio recording permission", e)
        } catch (_: IllegalArgumentException) {
            return null
        } catch (_: UnsupportedOperationException) {
            return null
        } catch (_: IllegalStateException) {
            return null
        }

        if (candidate.state == AudioRecord.STATE_INITIALIZED) {
            return candidate
        }
        try {
            candidate.release()
        } catch (_: RuntimeException) {
            // Best-effort cleanup of failed candidate.
        }
        return null
    }

    private fun stopAudioRecordSafely(session: RecordingSession) = synchronized(session.audioRecordLock) {
        if (session.audioRecordReleased) return@synchronized
        try {
            session.audioRecord.stop()
        } catch (_: IllegalStateException) {
            // Ignore stop failures if recording has already stopped or failed.
        }
    }

    private fun releaseAudioRecordSafely(session: RecordingSession) = synchronized(session.audioRecordLock) {
        if (session.audioRecordReleased) return@synchronized
        session.audioRecordReleased = true
        try {
            session.audioRecord.stop()
        } catch (_: IllegalStateException) {
            // Ignore stop failures if recording has already stopped.
        } finally {
            try {
                session.audioRecord.release()
            } catch (_: RuntimeException) {
                // Best-effort release.
            }
        }
    }

    private fun releaseSetupResources(
        audioRecord: AudioRecord?,
        audioRecordStarted: Boolean,
        codec: MediaCodec?,
        codecStarted: Boolean,
        muxer: MediaMuxer?,
        outputFile: File,
    ) {
        if (audioRecord != null) {
            try {
                if (audioRecordStarted) {
                    audioRecord.stop()
                }
            } catch (_: IllegalStateException) {
                // May not have started yet.
            } finally {
                try {
                    audioRecord.release()
                } catch (_: RuntimeException) {
                    // Best-effort release.
                }
            }
        }
        if (codec != null) {
            if (codecStarted) {
                try {
                    codec.stop()
                } catch (_: RuntimeException) {
                    // Best-effort stop.
                }
            }
            try {
                codec.release()
            } catch (_: RuntimeException) {
                // Best-effort release.
            }
        }
        if (muxer != null) {
            try {
                muxer.release()
            } catch (_: RuntimeException) {
                // Best-effort release.
            }
        }
        outputFile.delete()
    }

    private class RecordingSession(
        val outputFile: File,
        val audioRecord: AudioRecord,
        val codec: MediaCodec,
        val muxer: MediaMuxer,
        val onMaxDurationReached: () -> Unit,
        val maxSamples: Long,
        val onFrame: (pcm16: ShortArray, elapsedMs: Long) -> Unit,
        val onCaptureEnded: () -> Unit,
    ) {
        val stopRequested = AtomicBoolean(false)
        val cancelled = AtomicBoolean(false)
        val audioRecordLock = Any()
        var audioRecordReleased = false
        @Volatile var thread: Thread? = null
        @Volatile var finalizedFile: File? = null
    }

    private class AacMuxerEncoder(private val session: RecordingSession) {
        private val bufferInfo = MediaCodec.BufferInfo()
        var totalSamplesQueued = 0L
            private set
        private var trackIndex = -1
        private var lastPtsUs = -1L

        var muxerStarted = false
            private set
        var wroteAnySample = false
            private set

        fun encodeSamples(samples: ShortArray, sampleCount: Int) {
            var sampleOffset = 0
            while (sampleOffset < sampleCount && !session.cancelled.get()) {
                val inputIndex = dequeueInputIndex(maxRetries = MAX_INPUT_RETRIES, deadlineMs = Long.MAX_VALUE)
                if (inputIndex < 0) {
                    if (session.cancelled.get()) return
                    throw IllegalStateException("Timed out waiting for MediaCodec input buffer")
                }
                val inputBuffer = session.codec.getInputBuffer(inputIndex)
                    ?: throw IllegalStateException("MediaCodec returned null input buffer")
                inputBuffer.clear()
                inputBuffer.order(ByteOrder.LITTLE_ENDIAN)

                val maxSamplesInBuffer = inputBuffer.remaining() / BYTES_PER_SAMPLE
                if (maxSamplesInBuffer <= 0) {
                    throw IllegalStateException("MediaCodec input buffer too small for PCM16 sample")
                }
                val chunkSamples = minOf(sampleCount - sampleOffset, maxSamplesInBuffer)
                for (i in 0 until chunkSamples) {
                    inputBuffer.putShort(samples[sampleOffset + i])
                }

                val ptsUs = currentPtsUs()
                session.codec.queueInputBuffer(
                    inputIndex,
                    0,
                    chunkSamples * BYTES_PER_SAMPLE,
                    ptsUs,
                    0,
                )
                sampleOffset += chunkSamples
                totalSamplesQueued += chunkSamples
                drainOutput(endOfStream = false, deadlineMs = Long.MAX_VALUE)
            }
        }

        fun finishWithEos() {
            val deadlineMs = SystemClock.elapsedRealtime() + EOS_DRAIN_TIMEOUT_MS
            val eosInputIndex = dequeueInputIndex(maxRetries = Int.MAX_VALUE, deadlineMs = deadlineMs)
            if (eosInputIndex >= 0 && !session.cancelled.get()) {
                session.codec.queueInputBuffer(
                    eosInputIndex,
                    0,
                    0,
                    currentPtsUs(),
                    MediaCodec.BUFFER_FLAG_END_OF_STREAM,
                )
                drainOutput(endOfStream = true, deadlineMs = deadlineMs)
            } else {
                drainOutput(endOfStream = false, deadlineMs = deadlineMs)
            }
        }

        private fun dequeueInputIndex(maxRetries: Int, deadlineMs: Long): Int {
            var attempts = 0
            while (!session.cancelled.get() && attempts < maxRetries && SystemClock.elapsedRealtime() < deadlineMs) {
                val inputIndex = session.codec.dequeueInputBuffer(INPUT_TIMEOUT_US)
                if (inputIndex >= 0) {
                    return inputIndex
                }
                drainOutput(endOfStream = false, deadlineMs = deadlineMs)
                attempts++
            }
            return MediaCodec.INFO_TRY_AGAIN_LATER
        }

        private fun drainOutput(endOfStream: Boolean, deadlineMs: Long) {
            val timeoutUs = if (endOfStream) OUTPUT_TIMEOUT_US else 0L
            while (!session.cancelled.get()) {
                if (endOfStream && SystemClock.elapsedRealtime() >= deadlineMs) {
                    return
                }
                val outputIndex = session.codec.dequeueOutputBuffer(bufferInfo, timeoutUs)
                when {
                    outputIndex == MediaCodec.INFO_TRY_AGAIN_LATER -> {
                        if (!endOfStream || SystemClock.elapsedRealtime() >= deadlineMs) {
                            return
                        }
                    }
                    outputIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                        if (!muxerStarted) {
                            trackIndex = session.muxer.addTrack(session.codec.outputFormat)
                            session.muxer.start()
                            muxerStarted = true
                        }
                    }
                    @Suppress("DEPRECATION")
                    outputIndex == MediaCodec.INFO_OUTPUT_BUFFERS_CHANGED -> {
                        // Deprecated on API 21+; continue draining.
                    }
                    outputIndex >= 0 -> {
                        val isConfig = (bufferInfo.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0
                        val isEos = (bufferInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0
                        val outputBuffer = session.codec.getOutputBuffer(outputIndex)
                        try {
                            if (!isConfig && bufferInfo.size > 0 && outputBuffer != null && muxerStarted && !session.cancelled.get()) {
                                outputBuffer.position(bufferInfo.offset)
                                outputBuffer.limit(bufferInfo.offset + bufferInfo.size)
                                var ptsUs = bufferInfo.presentationTimeUs
                                if (ptsUs < lastPtsUs) {
                                    ptsUs = lastPtsUs
                                }
                                bufferInfo.presentationTimeUs = ptsUs
                                lastPtsUs = ptsUs
                                session.muxer.writeSampleData(trackIndex, outputBuffer, bufferInfo)
                                wroteAnySample = true
                            }
                        } finally {
                            session.codec.releaseOutputBuffer(outputIndex, false)
                        }
                        if (isEos) {
                            return
                        }
                    }
                    else -> return
                }
            }
        }

        private fun currentPtsUs(): Long = totalSamplesQueued * 1_000_000L / SAMPLE_RATE_HZ
    }

    companion object {
        const val MIME_TYPE = "audio/mp4"
        const val MAX_DURATION_MS = 60_000
        const val SAMPLE_RATE_HZ = 16_000
        const val FRAME_SAMPLES = 512
        const val CHANNEL_COUNT = 1
        const val BIT_RATE_BPS = 32_000
        const val CAPTURES_DIR = "captures"

        private const val BYTES_PER_SAMPLE = 2
        private const val BUFFER_MULTIPLIER = 4
        private const val FRAME_BUFFER_BYTES = FRAME_SAMPLES * BYTES_PER_SAMPLE * BUFFER_MULTIPLIER
        private const val AUDIO_RECORD_MIN_BUFFER_BYTES = FRAME_SAMPLES * BYTES_PER_SAMPLE * 16
        private const val INPUT_TIMEOUT_US = 10_000L
        private const val OUTPUT_TIMEOUT_US = 10_000L
        private const val MAX_INPUT_RETRIES = 20
        private const val EOS_DRAIN_TIMEOUT_MS = 2_000L
    }
}
