package com.wearosharness.audio

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtException
import ai.onnxruntime.OrtSession
import android.content.Context
import java.io.Closeable
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.FloatBuffer
import java.nio.LongBuffer

/**
 * Single-threaded CPU wrapper around the bundled Silero VAD ONNX model.
 *
 * Bundled model license attribution:
 * - Source: https://github.com/snakers4/silero-vad (MIT License, tag `v6.3`)
 * - Asset: `src/silero_vad/data/silero_vad.onnx` (2,204,103 bytes, opset 16)
 * - SHA-256: `f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31`
 *
 * Verified 16 kHz tensor contract:
 * - Inputs: `input` float32 `[1, 576]` (64 context + 512 frame), `state` float32 `[2, 1, 128]`,
 *   `sr` int64 scalar `[]` (`16000L`).
 * - Outputs: `output` float32 `[1, 1]` (speech probability), `stateN` float32 `[2, 1, 128]`.
 *
 * Note: [OrtEnvironment.getEnvironment] is a process-wide singleton in ONNX Runtime Java, so
 * [close] releases only the [OrtSession] and leaves the shared environment open for recreated
 * instances (for example, a new Activity).
 */
class SileroVad(context: Context) : Closeable {

    private val appContext: Context = context.applicationContext ?: context
    private val lock = Any()

    @Volatile
    private var ready = false

    @Volatile
    private var closed = false

    private var ortEnvironment: OrtEnvironment? = null
    private var session: OrtSession? = null

    private val state = FloatArray(STATE_ELEMENT_COUNT)
    private val nextState = FloatArray(STATE_ELEMENT_COUNT)
    private val prevContext = FloatArray(CONTEXT_SAMPLES)
    private val inputFrame = FloatArray(INPUT_SAMPLES)

    private val inputBuffer: FloatBuffer = ByteBuffer
        .allocateDirect(INPUT_SAMPLES * Float.SIZE_BYTES)
        .order(ByteOrder.nativeOrder())
        .asFloatBuffer()
    private val stateBuffer: FloatBuffer = ByteBuffer
        .allocateDirect(STATE_ELEMENT_COUNT * Float.SIZE_BYTES)
        .order(ByteOrder.nativeOrder())
        .asFloatBuffer()
    private val srBuffer: LongBuffer = ByteBuffer
        .allocateDirect(Long.SIZE_BYTES)
        .order(ByteOrder.nativeOrder())
        .asLongBuffer()
        .apply { put(0, SAMPLE_RATE_HZ.toLong()) }

    val isReady: Boolean
        get() = ready && !closed

    val isClosed: Boolean
        get() = closed

    /**
     * Initializes the cached [OrtEnvironment] and single-threaded [OrtSession] if not yet loaded.
     * Call off the main thread.
     */
    fun ensureInitialized() {
        synchronized(lock) {
            check(!closed) { "SileroVad is closed" }
            ensureInitializedLocked()
        }
    }

    /** Clears recurrent hidden state and trailing audio context between recordings. */
    fun reset() {
        synchronized(lock) {
            check(!closed) { "SileroVad is closed" }
            state.fill(0f)
            prevContext.fill(0f)
        }
    }

    /**
     * Runs one 512-sample (32 ms) 16 kHz PCM16 frame through Silero VAD and returns the speech
     * probability clamped to `[0f, 1f]` (or `0f` if the model returns a non-finite value).
     */
    fun processFrame(pcm16: ShortArray): Float {
        require(pcm16.size == FRAME_SAMPLES) {
            "Expected $FRAME_SAMPLES PCM16 samples, got ${pcm16.size}"
        }

        synchronized(lock) {
            check(!closed) { "SileroVad is closed" }
            val activeSession = ensureInitializedLocked()
            val env = ortEnvironment ?: OrtEnvironment.getEnvironment()

            System.arraycopy(prevContext, 0, inputFrame, 0, CONTEXT_SAMPLES)
            for (i in 0 until FRAME_SAMPLES) {
                inputFrame[CONTEXT_SAMPLES + i] = pcm16[i] / PCM16_SCALE
            }

            inputBuffer.clear()
            inputBuffer.put(inputFrame)
            inputBuffer.rewind()

            stateBuffer.clear()
            stateBuffer.put(state)
            stateBuffer.rewind()

            srBuffer.clear()

            var inputTensor: OnnxTensor? = null
            var stateTensor: OnnxTensor? = null
            var srTensor: OnnxTensor? = null
            var result: OrtSession.Result? = null
            try {
                inputTensor = OnnxTensor.createTensor(env, inputBuffer, INPUT_SHAPE)
                stateTensor = OnnxTensor.createTensor(env, stateBuffer, STATE_SHAPE)
                srTensor = OnnxTensor.createTensor(env, srBuffer, SR_SHAPE)

                val inputs = mapOf(
                    INPUT_NAME to inputTensor,
                    STATE_NAME to stateTensor,
                    SR_NAME to srTensor,
                )
                result = activeSession.run(inputs)

                val outputTensor = result.get(OUTPUT_NAME).orElse(null) as? OnnxTensor
                    ?: throw IllegalStateException("Missing '$OUTPUT_NAME' tensor in Silero VAD output")
                val stateNTensor = result.get(STATE_N_NAME).orElse(null) as? OnnxTensor
                    ?: throw IllegalStateException("Missing '$STATE_N_NAME' tensor in Silero VAD output")

                val outputBuf = outputTensor.floatBuffer
                val stateNBuf = stateNTensor.floatBuffer
                check(outputBuf.remaining() == 1) {
                    "Expected 1 element in '$OUTPUT_NAME', got ${outputBuf.remaining()}"
                }
                check(stateNBuf.remaining() == STATE_ELEMENT_COUNT) {
                    "Expected $STATE_ELEMENT_COUNT elements in '$STATE_N_NAME', got ${stateNBuf.remaining()}"
                }

                val rawProbability = outputBuf.get(outputBuf.position())
                val probability = if (rawProbability.isFinite()) {
                    rawProbability.coerceIn(0f, 1f)
                } else {
                    0f
                }

                stateNBuf.get(nextState)
                System.arraycopy(nextState, 0, state, 0, STATE_ELEMENT_COUNT)
                System.arraycopy(inputFrame, FRAME_SAMPLES, prevContext, 0, CONTEXT_SAMPLES)
                return probability
            } finally {
                runCatching { result?.close() }
                runCatching { srTensor?.close() }
                runCatching { stateTensor?.close() }
                runCatching { inputTensor?.close() }
            }
        }
    }

    override fun close() {
        synchronized(lock) {
            if (closed) return
            closed = true
            ready = false
            val activeSession = session
            session = null
            ortEnvironment = null
            try {
                activeSession?.close()
            } catch (_: OrtException) {
                // Best-effort native release during teardown.
            } catch (_: RuntimeException) {
                // Best-effort native release during teardown.
            }
        }
    }

    private fun ensureInitializedLocked(): OrtSession {
        check(!closed) { "SileroVad is closed" }
        session?.let { return it }
        val env = OrtEnvironment.getEnvironment()
        val modelBytes = appContext.assets.open(MODEL_ASSET_NAME).use { it.readBytes() }
        check(!closed) { "SileroVad is closed" }
        val createdSession = OrtSession.SessionOptions().use { options ->
            options.setIntraOpNumThreads(1)
            options.setInterOpNumThreads(1)
            env.createSession(modelBytes, options)
        }
        ortEnvironment = env
        session = createdSession
        ready = true
        return createdSession
    }

    companion object {
        const val SAMPLE_RATE_HZ = 16_000
        const val FRAME_SAMPLES = 512
        const val CONTEXT_SAMPLES = 64

        private const val INPUT_SAMPLES = CONTEXT_SAMPLES + FRAME_SAMPLES
        private const val STATE_LAYERS = 2
        private const val STATE_BATCH = 1
        private const val STATE_HIDDEN = 128
        private const val STATE_ELEMENT_COUNT = STATE_LAYERS * STATE_BATCH * STATE_HIDDEN
        private const val PCM16_SCALE = 32768f

        private const val MODEL_ASSET_NAME = "silero_vad.onnx"
        private const val INPUT_NAME = "input"
        private const val STATE_NAME = "state"
        private const val SR_NAME = "sr"
        private const val OUTPUT_NAME = "output"
        private const val STATE_N_NAME = "stateN"

        private val INPUT_SHAPE = longArrayOf(1L, INPUT_SAMPLES.toLong())
        private val STATE_SHAPE = longArrayOf(
            STATE_LAYERS.toLong(),
            STATE_BATCH.toLong(),
            STATE_HIDDEN.toLong(),
        )
        private val SR_SHAPE = longArrayOf()
    }
}
