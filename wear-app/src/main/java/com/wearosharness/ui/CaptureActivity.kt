package com.wearosharness.ui

import androidx.compose.runtime.SideEffect
import androidx.compose.ui.layout.onGloballyPositioned
import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Bundle
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.contentDescription
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.focusable
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.input.rotary.onRotaryScrollEvent
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.offset
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import androidx.wear.compose.material.CircularProgressIndicator
import androidx.wear.compose.material.Icon
import androidx.wear.compose.material.MaterialTheme
import androidx.wear.compose.material.Text
import com.wearosharness.audio.AudioRecorder
import com.wearosharness.audio.AutoSendConfig
import com.wearosharness.audio.AutoSendDetector
import com.wearosharness.audio.AutoSendPhase
import com.wearosharness.audio.SileroVad
import com.wearosharness.data.UploadCaptureWorker
import com.wearosharness.network.WorkerApiClient
import com.wearosharness.settings.SettingsStore
import com.wearosharness.data.RuntimeEndpointFactory
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException
import kotlin.math.abs

/**
 * Main Wear OS launcher activity handling first-run pairing, voice capture,
 * offline queueing, and integration reconnect prompts.
 */
class CaptureActivity : ComponentActivity() {

    private lateinit var controller: CaptureController
    private lateinit var audioRecorder: AudioRecorder
    private lateinit var sileroVad: SileroVad
    private var activeRecordingPath: String? = null
    private var activeRecordingId: String? = null
    private var pendingFreshRecording = false
    private var autoSendJob: Job? = null
    private var elapsedJob: Job? = null
    private var activeFrameChannel: Channel<Pair<Long, ShortArray>>? = null
    private lateinit var settingsStore: SettingsStore
    private var memoryReview by mutableStateOf<Pair<String, String>?>(null)
    private var currentSettings = com.wearosharness.settings.AppSettings()

    private val requestMicPermission = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        val fresh = pendingFreshRecording
        pendingFreshRecording = false
        if (granted) {
            beginAudioCapture(fresh = fresh)
        } else {
            controller.cancelRecording()
        }
    }

    private val requestNotificationPermission = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) com.wearosharness.push.PushRegistrationWorker.enqueue(applicationContext)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        settingsStore = SettingsStore(applicationContext)
        currentSettings = settingsStore.current
        requestNotificationPermissionIfNeeded()
        openMemoryReview(intent)
        com.wearosharness.push.PushRegistrationWorker.enqueue(applicationContext)
        val endpoint = RuntimeEndpointFactory(applicationContext).forSettings(currentSettings)
        val credentialStore = endpoint.credentialStore
        val apiClient = endpoint.apiClient
        val queueManager = endpoint.queueManager
        audioRecorder = AudioRecorder(applicationContext)
        sileroVad = SileroVad(applicationContext)
        lifecycleScope.launch(Dispatchers.IO) {
            try {
                sileroVad.ensureInitialized()
            } catch (e: CancellationException) {
                throw e
            } catch (t: Throwable) {
                if (!sileroVad.isClosed) {
                    Log.w(TAG, "Silero VAD warm-up failed; manual send remains available", t)
                }
            }
        }

        controller = CaptureController(
            apiClient = apiClient,
            credentialStore = credentialStore,
            queueManager = queueManager,
            scope = lifecycleScope,
            isOnlineProvider = ::isNetworkValidated,
            enqueueBackgroundSync = { UploadCaptureWorker.enqueue(applicationContext) },
            autoStartPairingOnUnauthorized = true,
        )

        val startRecordingOnCreate = memoryReview == null && !intent.getBooleanExtra(EXTRA_SKIP_AUTO_RECORD, false) && currentSettings.autoRecordOnLaunch && isHomeButtonLaunchIntent(
            action = intent?.action,
            categories = intent?.categories,
            flags = intent?.flags ?: 0,
        )

        lifecycleScope.launch {
            queueManager.syncStateFlow.collect { sync ->
                controller.onBackgroundSyncStateChanged(sync)
            }
        }

        lifecycleScope.launch {
            val initial = controller.initialize(resumeInteractive = !startRecordingOnCreate)
            when (initial) {
                is CaptureState.LinkRequired -> controller.startPairingInBackground(initial.errorMessage)
                is CaptureState.Ready -> {
                    if (startRecordingOnCreate) {
                        startOrRequestMicPermission(fresh = true)
                    }
                }
                else -> Unit
            }
        }

        setContent {
            WearHarnessTheme {
                val state by controller.state.collectAsState()
                val settings by settingsStore.settings.collectAsState(initial = currentSettings)

                LaunchedEffect(state, settings.memoryNotifications, settings.workerEndpoint) {
                    if (state is CaptureState.Ready || state is CaptureState.LinkRequired) {
                        com.wearosharness.push.PushRegistrationWorker.enqueue(applicationContext)
                    }
                }

                DisposableEffect(state is CaptureState.Recording) {
                    if (state is CaptureState.Recording) {
                        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    } else {
                        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    }
                    onDispose {
                        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    }
                }

                var settingsOpen by rememberSaveable { mutableStateOf(false) }
                LaunchedEffect(state) {
                    if (state !is CaptureState.Ready && state !is CaptureState.LinkRequired) settingsOpen = false
                }
                val review = memoryReview
                if (review != null && state !is CaptureState.Recording) {
                    MemoryReviewScreen(review.first, review.second) { memoryReview = null }
                } else CaptureScreenContent(
                    state = state,
                    onRequestNewCode = { controller.startPairingInBackground() },
                    onStartRecording = { startOrRequestMicPermission() },
                    onStopAndSendRecording = { stopAndSubmitRecording() },
                    onCancelRecording = { cancelActiveRecording() },
                    onApprove = { choice ->
                        lifecycleScope.launch { controller.submitApprovalDecision(choice) }
                    },
                    onRetryGoogle = {
                        lifecycleScope.launch { controller.retryAfterGoogleReconnect() }
                    },
                    onDismissReconnect = { controller.dismissReconnect() },
                    onOpenPausedReconnect = {
                        lifecycleScope.launch { controller.openNextPausedReconnect() }
                    },
                    onRetryQueued = {
                        lifecycleScope.launch { controller.retryQueuedCaptures() }
                    },
                    onRelinkWatch = { controller.requestRelink() },
                    onClose = { finish() },
                    onCancelStreaming = { controller.cancelStreamingCapture() },
                    onStopCapture = { lifecycleScope.launch { controller.stopActiveCapture() } },
                    onStopDismiss = { controller.dismissStop() },
                    onStoppedHistory = { lifecycleScope.launch { controller.openStoppedHistory() } },
                    onAnswerBack = { controller.dismissAnswer() },
                    onHistory = { lifecycleScope.launch { controller.openHistory() } },
                    onHistoryBack = { controller.dismissHistory() },
                    onHistoryMore = { lifecycleScope.launch { controller.openHistory(true) } },
                    onConversation = { id -> lifecycleScope.launch { controller.openConversation(id) } },
                    onVibrate = ::vibratePattern,
                    settings = settings,
                    settingsOpen = settingsOpen,
                    onSettings = { settingsOpen = true },
                    onSettingsBack = { settingsOpen = false },
                    onSettingsUpdate = { change ->
                        val previous = currentSettings
                        currentSettings = settingsStore.update(change)
                        if (previous.memoryNotifications != currentSettings.memoryNotifications || previous.workerEndpoint != currentSettings.workerEndpoint)
                            com.wearosharness.push.PushRegistrationWorker.invalidate(applicationContext)
                    },
                    onEndpointTest = { value, result -> lifecycleScope.launch(Dispatchers.IO) {
                        val outcome = runCatching { WorkerApiClient(com.wearosharness.settings.normalizeEndpoint(value)).checkHealth() }
                        withContext(Dispatchers.Main) { result(outcome.getOrDefault(false), outcome.exceptionOrNull()?.message ?: if (outcome.getOrDefault(false)) "Connected" else "Could not connect; check the endpoint and network") }
                    } },
                    onEndpointSave = { value ->
                        val normalized = com.wearosharness.settings.normalizeEndpoint(value)
                        if (normalized != currentSettings.workerEndpoint) {
                            RuntimeEndpointFactory(applicationContext).forSettings(currentSettings.copy(workerEndpoint = normalized)).credentialStore.clearAll()
                            currentSettings = settingsStore.setWorkerEndpoint(normalized)
                            com.wearosharness.push.PushRegistrationWorker.invalidate(applicationContext)
                            finish(); startActivity(Intent(this@CaptureActivity, CaptureActivity::class.java).putExtra(EXTRA_SKIP_AUTO_RECORD, true))
                        }
                    },
                    onRestoreDefaults = {
                        val defaults = com.wearosharness.settings.AppSettings().copy(legacyWorkerEndpoint = currentSettings.legacyWorkerEndpoint)
                        val changed = defaults.workerEndpoint != currentSettings.workerEndpoint
                        if (changed) RuntimeEndpointFactory(applicationContext).forSettings(defaults).credentialStore.clearAll()
                        currentSettings = settingsStore.update { defaults }
                        com.wearosharness.push.PushRegistrationWorker.invalidate(applicationContext)
                        if (changed) { finish(); startActivity(Intent(this@CaptureActivity, CaptureActivity::class.java).putExtra(EXTRA_SKIP_AUTO_RECORD, true)) }
                    },
                )
            }
        }
    }

    override fun onResume() {
        super.onResume()
        com.wearosharness.push.PushRegistrationWorker.enqueue(applicationContext)
        com.wearosharness.push.cancelObsoleteMemoryNotifications(applicationContext)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (intent.action == com.wearosharness.push.ACTION_REVIEW) {
            openMemoryReview(intent)
            return
        }
        if (!isHomeButtonLaunchIntent(intent.action, intent.categories, intent.flags)) return
        when {
            controller.shouldStopRecordingOnRelaunch() -> stopAndSubmitRecording()
            controller.shouldStartRecordingOnHomeLaunch() && currentSettings.autoRecordOnLaunch -> startOrRequestMicPermission(fresh = true)
        }
    }

    private fun openMemoryReview(intent: Intent?) {
        if (intent?.action != com.wearosharness.push.ACTION_REVIEW) return
        memoryReview = null
        val event = intent.getStringExtra(com.wearosharness.push.EXTRA_EVENT) ?: return
        val generation = intent.getStringExtra(com.wearosharness.push.EXTRA_GENERATION) ?: return
        val parsed = com.wearosharness.push.parseMemoryPush(mapOf("type" to "memory_notification", "event_id" to event, "generation" to generation)) ?: return
        if (com.wearosharness.push.activeGeneration(applicationContext) == parsed.generation) memoryReview = parsed.eventId to parsed.generation
    }

    override fun onDestroy() {
        cancelRecordingJobs()
        activeRecordingId = null
        audioRecorder.cancel()
        val vadToClose = sileroVad
        Thread({ vadToClose.close() }, "SileroVadCloseThread").start()
        super.onDestroy()
    }

    private fun startOrRequestMicPermission(fresh: Boolean = false) {
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.RECORD_AUDIO,
        ) == PackageManager.PERMISSION_GRANTED

        if (granted) {
            beginAudioCapture(fresh = fresh)
        } else {
            pendingFreshRecording = fresh
            requestMicPermission.launch(Manifest.permission.RECORD_AUDIO)
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < 33 ||
            !currentSettings.memoryNotifications ||
            !com.wearosharness.push.FirebaseTokenProvider.isConfigured ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        ) return

        requestNotificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    private fun beginAudioCapture(fresh: Boolean = false) {
        cancelRecordingJobs()
        val recordingSettings = currentSettings
        val recording = controller.beginRecording(isCalibrating = true, fresh = fresh) ?: return
        val captureId = recording.clientCaptureId
        activeRecordingId = captureId
        val frameChannel = Channel<Pair<Long, ShortArray>>(
            capacity = VAD_FRAME_CHANNEL_CAPACITY,
            onBufferOverflow = BufferOverflow.DROP_OLDEST,
        )
        activeFrameChannel = frameChannel
        try {
            val file = audioRecorder.start(
                clientCaptureId = captureId,
                maxDurationSeconds = recordingSettings.maxDurationSeconds,
                onMaxDurationReached = {
                    runOnUiThread {
                        if (activeRecordingId == captureId) {
                            stopAndSubmitRecording()
                        }
                    }
                },
                onFrame = { pcm16, elapsedMs ->
                    frameChannel.trySend(elapsedMs to pcm16)
                },
                onCaptureEnded = {
                    frameChannel.close()
                },
            )
            activeRecordingPath = file.absolutePath

            elapsedJob = lifecycleScope.launch {
                var elapsed = 0
                while (isRecordingActive(captureId)) {
                    delay(1_000)
                    if (isRecordingActive(captureId)) {
                        controller.updateRecordingElapsed(++elapsed)
                    }
                }
            }

            val detector = AutoSendDetector(
                AutoSendConfig(
                    autoSendEnabled = recordingSettings.autoSend,
                    autoCancelEnabled = recordingSettings.autoCancel,
                    silenceTimeoutMs = recordingSettings.silenceTimeoutMs,
                    noSpeechTimeoutMs = recordingSettings.noSpeechTimeoutMs,
                    startProb = recordingSettings.sensitivity.startProbability,
                    holdProb = recordingSettings.sensitivity.holdProbability,
                ),
            )

            autoSendJob = lifecycleScope.launch(Dispatchers.IO) {
                var lastCalibrating = true
                var lastSendProgress = 0f
                var lastCancelProgress = 0f

                val vadReady = try {
                    sileroVad.ensureInitialized()
                    sileroVad.reset()
                    true
                } catch (e: CancellationException) {
                    throw e
                } catch (t: Throwable) {
                    if (!sileroVad.isClosed) {
                        Log.w(TAG, "Silero VAD unavailable; continuing with manual send", t)
                    }
                    false
                }

                if (!vadReady) {
                    withContext(Dispatchers.Main) {
                        if (isRecordingActive(captureId)) {
                            vibratePattern(longArrayOf(0, 35))
                            controller.updateRecordingAutoSend(
                                clientCaptureId = captureId,
                                isCalibrating = false,
                                sendProgress = 0f,
                                cancelProgress = 0f,
                            )
                        }
                    }
                    return@launch
                }

                // Drop stale frames queued while the model was warming up on cold start.
                while (frameChannel.tryReceive().isSuccess) {
                    // Drain intentionally.
                }

                var vadOriginMs: Long? = null

                for ((rawElapsedMs, pcm16) in frameChannel) {
                    val speechProb = try {
                        sileroVad.processFrame(pcm16)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (t: Throwable) {
                        if (!sileroVad.isClosed) {
                            Log.w(TAG, "Silero VAD frame error; falling back to manual send", t)
                        }
                        withContext(Dispatchers.Main) {
                            if (isRecordingActive(captureId) && lastCalibrating) {
                                lastCalibrating = false
                                vibratePattern(longArrayOf(0, 35))
                                controller.updateRecordingAutoSend(
                                    clientCaptureId = captureId,
                                    isCalibrating = false,
                                    sendProgress = 0f,
                                    cancelProgress = 0f,
                                )
                            }
                        }
                        return@launch
                    }

                    val originMs = vadOriginMs ?: rawElapsedMs.also { vadOriginMs = it }
                    val elapsedMs = (rawElapsedMs - originMs).coerceAtLeast(0L)
                    val snapshot = detector.onFrame(elapsedMs, speechProb)

                    val isTerminal = snapshot.phase == AutoSendPhase.AUTO_SEND ||
                        snapshot.phase == AutoSendPhase.AUTO_CANCEL
                    val isCalibrating = false
                    val sendChanged = shouldPublishProgress(lastSendProgress, snapshot.sendProgress)
                    val cancelChanged = shouldPublishProgress(lastCancelProgress, snapshot.cancelProgress)
                    val shouldUpdateUi = isCalibrating != lastCalibrating || sendChanged || cancelChanged
                    if (!isTerminal && !snapshot.shouldTriggerCue && !shouldUpdateUi) {
                        continue
                    }

                    val stopped = withContext(Dispatchers.Main) {
                        if (!isRecordingActive(captureId)) return@withContext true
                        when (snapshot.phase) {
                            AutoSendPhase.AUTO_SEND -> {
                                stopAndSubmitRecording()
                                return@withContext true
                            }
                            AutoSendPhase.AUTO_CANCEL -> {
                                cancelActiveRecording()
                                return@withContext true
                            }
                            else -> Unit
                        }
                        if (snapshot.shouldTriggerCue) {
                            vibratePattern(longArrayOf(0, 35))
                        }
                        if (shouldUpdateUi) {
                            lastCalibrating = isCalibrating
                            lastSendProgress = snapshot.sendProgress
                            lastCancelProgress = snapshot.cancelProgress
                            controller.updateRecordingAutoSend(
                                clientCaptureId = captureId,
                                isCalibrating = isCalibrating,
                                sendProgress = snapshot.sendProgress,
                                cancelProgress = snapshot.cancelProgress,
                            )
                        }
                        false
                    }
                    if (stopped) return@launch
                }

                // Channel closed before emitting any frame (e.g. recorder failed early).
                if (lastCalibrating) {
                    withContext(Dispatchers.Main) {
                        if (isRecordingActive(captureId)) {
                            lastCalibrating = false
                            controller.updateRecordingAutoSend(
                                clientCaptureId = captureId,
                                isCalibrating = false,
                                sendProgress = 0f,
                                cancelProgress = 0f,
                            )
                        }
                    }
                }
            }
        } catch (_: IOException) {
            frameChannel.close()
            cancelRecordingJobs()
            activeRecordingId = null
            activeRecordingPath = null
            controller.cancelRecording()
        }
    }

    private fun isRecordingActive(clientCaptureId: String): Boolean =
        activeRecordingId == clientCaptureId &&
            (controller.state.value as? CaptureState.Recording)?.clientCaptureId == clientCaptureId

    private fun cancelRecordingJobs() {
        autoSendJob?.cancel()
        autoSendJob = null
        activeFrameChannel?.close()
        activeFrameChannel = null
        elapsedJob?.cancel()
        elapsedJob = null
    }

    private fun stopAndSubmitRecording() {
        val current = controller.state.value as? CaptureState.Recording ?: return
        if (activeRecordingId != current.clientCaptureId) return
        cancelRecordingJobs()
        activeRecordingId = null
        val file = audioRecorder.stop()
        activeRecordingPath = null
        if (file == null) {
            controller.cancelRecording()
            return
        }
        val path = file.absolutePath
        lifecycleScope.launch {
            controller.submitRecording(
                clientCaptureId = current.clientCaptureId,
                audioFilePath = path,
                mimeType = AudioRecorder.MIME_TYPE,
                recordedAtIso = current.recordedAtIso,
                timezone = current.timezone,
            )
        }
    }

    private fun cancelActiveRecording() {
        cancelRecordingJobs()
        activeRecordingId = null
        audioRecorder.cancel()
        val path = activeRecordingPath
        activeRecordingPath = null
        controller.cancelRecording(path)
    }

    private fun isNetworkValidated(): Boolean {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return false
        val network = cm.activeNetwork ?: return false
        val caps = cm.getNetworkCapabilities(network) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
    }

    private fun vibratePattern(timings: LongArray) {
        if (!currentSettings.haptics) return
        val vibrator: Vibrator? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val vm = getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
            vm?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }
        vibrator?.vibrate(VibrationEffect.createWaveform(timings, -1))
    }

    private companion object {
        const val EXTRA_SKIP_AUTO_RECORD = "skip_auto_record"
        const val TAG = "CaptureActivity"
        const val VAD_FRAME_CHANNEL_CAPACITY = 32
    }
}

internal fun isHomeButtonLaunchIntent(
    action: String?,
    categories: Set<String>?,
    flags: Int,
): Boolean =
    action == Intent.ACTION_MAIN &&
        (flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0 &&
        categories?.contains(Intent.CATEGORY_LAUNCHER) != true

private fun shouldPublishProgress(previous: Float, next: Float): Boolean {
    if (previous == next) return false
    if (next == 0f || next == 1f) return true
    return abs(next - previous) >= 0.01f
}

@Composable
private fun CaptureScreenContent(
    state: CaptureState,
    onRequestNewCode: () -> Unit,
    onStartRecording: () -> Unit,
    onStopAndSendRecording: () -> Unit,
    onCancelRecording: () -> Unit,
    onApprove: (String) -> Unit,
    onRetryGoogle: () -> Unit,
    onDismissReconnect: () -> Unit,
    onOpenPausedReconnect: () -> Unit,
    onRetryQueued: () -> Unit,
    onRelinkWatch: () -> Unit,
    onClose: () -> Unit,
    onCancelStreaming: () -> Unit,
    onStopCapture: () -> Unit,
    onStopDismiss: () -> Unit,
    onStoppedHistory: () -> Unit,
    onAnswerBack: () -> Unit,
    onHistory: () -> Unit,
    onHistoryBack: () -> Unit,
    onHistoryMore: () -> Unit,
    onConversation: (String) -> Unit,
    onVibrate: (LongArray) -> Unit,
    settings: com.wearosharness.settings.AppSettings,
    settingsOpen: Boolean,
    onSettings: () -> Unit,
    onSettingsBack: () -> Unit,
    onSettingsUpdate: (((com.wearosharness.settings.AppSettings) -> com.wearosharness.settings.AppSettings) -> Unit),
    onEndpointTest: (String, (Boolean, String) -> Unit) -> Unit,
    onEndpointSave: (String) -> Unit,
    onRestoreDefaults: () -> Unit,
) {
    var lastConfirmedHapticKey by rememberSaveable { mutableStateOf<String?>(null) }
    if (settingsOpen && (state is CaptureState.Ready || state is CaptureState.LinkRequired)) {
        SettingsScreen(
            settings, onSettingsBack, onSettingsUpdate, onEndpointSave, onEndpointTest,
            onRestoreDefaults, { onSettingsBack(); onRelinkWatch() }, state is CaptureState.Ready,
        )
        return
    }
    val readingId = when (state) {
        is CaptureState.StreamingAnswer -> state.clientCaptureId
        is CaptureState.Answer -> state.clientCaptureId.ifBlank { state.conversationId.orEmpty() }
        else -> null
    }
    val reading = rememberAnswerReadingState(readingId, state is CaptureState.Answer)
    when (state) {
        is CaptureState.LinkRequired -> LinkWatchScreen(
            state = state,
            onRequestNewCode = onRequestNewCode,
            onSettings = onSettings,
        )

        is CaptureState.Ready -> ReadyScreen(
            state = state,
            onStartRecording = onStartRecording,
            onOpenPausedReconnect = onOpenPausedReconnect,
            onRetryQueued = onRetryQueued,
            onHistory = onHistory,
            onSettings = onSettings,
        )

        is CaptureState.HistoryLoading -> { BackHandler(onBack = onHistoryBack); ProgressScreen("Loading…") }
        is CaptureState.HistoryList -> HistoryScreen(state, onHistoryBack, onStartRecording, onConversation, onHistoryMore)
        is CaptureState.HistoryUnavailable -> HistoryMessage(
            message = "History unavailable",
            action = "Try again",
            onAction = { state.conversationId?.let(onConversation) ?: onHistory() },
            onBack = if (state.conversationId != null) onHistory else onHistoryBack,
            headerTitle = "History",
            subtitle = "Check your connection",
            icon = WearIcons.LinkOff,
            iconTint = WearPalette.Warning,
        )
        is CaptureState.ConversationUnavailable -> HistoryMessage(
            message = "Conversation unavailable",
            action = "Back to list",
            onAction = onHistory,
            onBack = onHistory,
            icon = WearIcons.History,
            iconTint = WearPalette.TextSecondary,
            showHeaderBack = false,
        )

        is CaptureState.Recording -> RecordingScreen(
            state = state,
            onStopAndSend = onStopAndSendRecording,
            onCancel = onCancelRecording,
        )

        is CaptureState.Uploading -> UploadingStageScreen(
            state = state,
            onBack = onCancelStreaming,
            onStop = onStopCapture,
        )

        is CaptureState.StreamingAnswer -> AnswerReadingScreen(
            streaming = state, answer = null, reading = reading,
            onBack = onCancelStreaming, onAction = onStopCapture,
        )

        is CaptureState.Stopping -> StoppingScreen(state = state)

        is CaptureState.StopPending -> StopPendingScreen(
            state = state,
            onBack = onStopDismiss,
        )

        is CaptureState.Stopped -> StoppedScreen(
            state = state,
            onHistory = onStoppedHistory,
            onBack = onStopDismiss,
        )

        is CaptureState.Answer -> {
            LaunchedEffect(state.clientCaptureId) { onVibrate(longArrayOf(0, 35)) }
            AnswerReadingScreen(streaming = null, answer = state, reading = reading,
                onBack = onAnswerBack, onAction = onStartRecording)
        }

        is CaptureState.Confirmed -> {
            val hapticKey = state.clientCaptureId.ifBlank { state.captureId }
            ConfirmedScreen(
                state = state,
                shouldVibrate = lastConfirmedHapticKey != hapticKey,
                onHapticPlayed = { lastConfirmedHapticKey = hapticKey },
                onReply = onStartRecording,
                onClose = onClose,
                onVibrate = onVibrate,
            )
        }

        is CaptureState.ApprovalRequired -> ApprovalRequiredScreen(
            state = state,
            onApprove = onApprove,
        )

        is CaptureState.UnknownOutcome -> UnknownOutcomeScreen(state, onClose)

        is CaptureState.Declined -> DeclinedScreen(state, onClose)

        is CaptureState.NoIntegrations -> NoIntegrationsScreen(state, onClose)

        is CaptureState.QueuedOffline -> QueuedOfflineScreen(
            state = state,
            onAutoFinish = onClose,
            onVibrate = onVibrate,
        )

        is CaptureState.ReconnectIntegration -> ReconnectIntegrationScreen(
            state = state,
            onRetry = onRetryGoogle,
            onLater = onDismissReconnect,
        )

        is CaptureState.Error -> ErrorScreen(
            state = state,
            onClose = onClose,
            onRelink = onRelinkWatch,
            onVibrate = onVibrate,
        )
    }
}

@Composable
private fun ReadyScreen(
    state: CaptureState.Ready,
    onStartRecording: () -> Unit,
    onOpenPausedReconnect: () -> Unit,
    onRetryQueued: () -> Unit,
    onHistory: () -> Unit,
    onSettings: () -> Unit,
) {
    val scale = rememberWatchScale()
    WearScrollableColumn(
        horizontalPadding = (24 * scale).dp,
        verticalPadding = (16 * scale).dp,
        spacing = (4 * scale).dp,
    ) {
        WearCircleButton(
            icon = WearIcons.Mic,
            contentDescription = "Tap to speak",
            onClick = onStartRecording,
            size = (64 * scale).dp,
            iconSize = (29 * scale).dp,
            backgroundColor = WearPalette.Primary,
            tint = WearPalette.OnPrimary,
        )
        Text(
            text = "Tap to speak",
            fontSize = (17 * scale).sp,
            color = WearPalette.TextPrimary,
            fontWeight = FontWeight.Medium,
            textAlign = TextAlign.Center,
        )
        if (state.pendingCount > 0) {
            WearPillButton(
                text = if (state.isSyncingQueued) "Sending…" else "Retry queued (${state.pendingCount})",
                onClick = onRetryQueued,
                enabled = !state.isSyncingQueued,
                icon = if (state.isSyncingQueued) null else WearIcons.Sync,
                contentColor = if (state.isSyncingQueued) null else WearPalette.Warning,
                borderColor = if (state.isSyncingQueued) null else WearPalette.Warning,
                leadingContent = if (state.isSyncingQueued) {
                    {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            indicatorColor = WearPalette.Primary,
                            trackColor = WearPalette.Surface,
                            strokeWidth = 2.dp,
                        )
                    }
                } else {
                    null
                },
                modifier = Modifier.widthIn(min = (124 * scale).dp),
            )
            if (state.queueSyncError != null && !state.isSyncingQueued) {
                Text(
                    text = state.queueSyncError,
                    fontSize = (11 * scale).sp,
                    fontWeight = FontWeight.Medium,
                    color = WearPalette.Warning,
                    textAlign = TextAlign.Center,
                )
            }
        }
        if (state.pausedAuthCount > 0) {
            WearPillButton(
                text = "Reconnect (${state.pausedAuthCount})",
                onClick = onOpenPausedReconnect,
                icon = WearIcons.Link,
                modifier = Modifier.widthIn(min = (124 * scale).dp),
            )
        }
        Spacer(modifier = Modifier.height((2 * scale).dp))
        WearPillButton(
            text = "History",
            onClick = onHistory,
            icon = WearIcons.History,
            showUnreadDot = state.hasUnread,
            contentDescriptionOverride = if (state.hasUnread) "History, unread answers" else "History",
            modifier = Modifier.widthIn(min = (124 * scale).dp),
        )
        WearCircleButton(
            icon = WearIcons.Settings,
            contentDescription = "Settings",
            onClick = onSettings,
        )
    }
}

@Composable
private fun RecordingScreen(
    state: CaptureState.Recording,
    onStopAndSend: () -> Unit,
    onCancel: () -> Unit,
) {
    val scale = rememberWatchScale()
    val scroll = rememberScrollState()
    val scope = rememberCoroutineScope()
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    val transition = rememberInfiniteTransition(label = "mic_pulse")
    val pulseRadius by transition.animateFloat(
        initialValue = 1.06f,
        targetValue = 1.20f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 700),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "mic_ring_scale",
    )
    val pulseAlpha by transition.animateFloat(
        initialValue = 0.55f,
        targetValue = 0.2f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 700),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "mic_ring_alpha",
    )
    val mins = state.elapsedSeconds / 60
    val secs = state.elapsedSeconds % 60
    val formattedElapsed = "%02d:%02d".format(mins, secs)

    val sendProgress = state.sendProgress.coerceIn(0f, 1f)
    val cancelProgress = if (sendProgress == 0f) state.cancelProgress.coerceIn(0f, 1f) else 0f
    val micAlpha = when {
        state.isCalibrating -> 0.45f
        cancelProgress > 0f -> 1f - 0.35f * cancelProgress
        else -> 1f
    }
    val micScale = if (state.isCalibrating) 0.92f else 1f
    val pulseAlphaEffective = when {
        state.isCalibrating -> 0f
        cancelProgress > 0f -> pulseAlpha * (1f - 0.65f * cancelProgress)
        else -> pulseAlpha
    }
    val statusText = when {
        state.isCalibrating -> "Starting…"
        sendProgress > 0.55f -> "Sending…"
        cancelProgress > 0.7f -> "Closing…"
        else -> "Tap to send"
    }
    val statusColor = if (state.isCalibrating || cancelProgress > 0.7f) {
        WearPalette.TextSecondary
    } else {
        WearPalette.TextPrimary
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(WearPalette.Background)
            .clickable(onClick = onStopAndSend),
        contentAlignment = Alignment.Center,
    ) {
        if (sendProgress > 0f || cancelProgress > 0f) {
            val washFraction = ((sendProgress - 0.45f) / 0.55f).coerceIn(0f, 1f)
            val edgeWashAlpha = 0.06f * sendProgress + 0.34f * washFraction
            val centerWashAlpha = 0.02f * sendProgress + 0.16f * washFraction * washFraction
            Canvas(modifier = Modifier.fillMaxSize()) {
                if (sendProgress > 0f) {
                    val maxRadius = size.maxDimension / 2f
                    drawCircle(
                        brush = Brush.radialGradient(
                            colors = listOf(
                                WearPalette.Recording.copy(alpha = centerWashAlpha),
                                WearPalette.Recording.copy(alpha = edgeWashAlpha),
                            ),
                            center = center,
                            radius = maxRadius,
                        ),
                        radius = maxRadius,
                        center = center,
                    )
                }

                val strokeDp = if (sendProgress > 0f) {
                    (4f + 5f * sendProgress) * scale
                } else {
                    3.5f * scale
                }
                val strokePx = strokeDp.dp.toPx()
                val inset = (3f * scale).dp.toPx() + strokePx / 2f
                val diameter = (size.minDimension - inset * 2f).coerceAtLeast(0f)
                val topLeft = Offset((size.width - diameter) / 2f, (size.height - diameter) / 2f)
                val arcSize = Size(diameter, diameter)
                val arcColor = if (sendProgress > 0f) {
                    WearPalette.Recording.copy(alpha = 0.85f + 0.15f * sendProgress)
                } else {
                    WearPalette.TextSecondary.copy(alpha = 0.55f)
                }
                val sweepAngle = (if (sendProgress > 0f) sendProgress else cancelProgress) * 360f
                drawArc(
                    color = arcColor,
                    startAngle = -90f,
                    sweepAngle = sweepAngle,
                    useCenter = false,
                    topLeft = topLeft,
                    size = arcSize,
                    style = Stroke(width = strokePx, cap = StrokeCap.Round),
                )
            }
        }
        Column(
            modifier = Modifier
                .fillMaxSize()
                .focusRequester(focus)
                .onRotaryScrollEvent { event ->
                    scope.launch { scroll.scrollBy(event.verticalScrollPixels) }
                    true
                }
                .focusable()
                .verticalScroll(scroll)
                .padding(horizontal = (18 * scale).dp, vertical = (14 * scale).dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy((5 * scale).dp, Alignment.CenterVertically),
        ) {
            if (state.isFollowUp) {
                Text(
                    text = "Follow-up",
                    fontSize = (13 * scale).sp,
                    color = WearPalette.TextSecondary,
                    fontWeight = FontWeight.Medium,
                )
            }
            Box(
                modifier = Modifier
                    .padding(vertical = (10 * scale).dp)
                    .size((64 * scale).dp)
                    .graphicsLayer {
                        scaleX = micScale
                        scaleY = micScale
                        alpha = micAlpha
                    }
                    .drawBehind {
                        if (pulseAlphaEffective > 0f) {
                            drawCircle(
                                color = WearPalette.Recording.copy(alpha = pulseAlphaEffective),
                                radius = (size.minDimension / 2f) * pulseRadius,
                                style = Stroke(width = (1.5f * scale).dp.toPx()),
                            )
                        }
                    }
                    .background(WearPalette.Recording, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = WearIcons.Mic,
                    contentDescription = "Recording",
                    tint = WearPalette.TextPrimary,
                    modifier = Modifier.size((29 * scale).dp),
                )
            }
            Text(
                text = statusText,
                fontSize = (17 * scale).sp,
                color = statusColor,
                fontWeight = FontWeight.Medium,
            )
            Text(
                text = formattedElapsed,
                fontSize = (13 * scale).sp,
                color = WearPalette.TextSecondary,
            )
            Spacer(modifier = Modifier.height((2 * scale).dp))
            WearPillButton(
                text = "Cancel",
                onClick = onCancel,
                modifier = Modifier.widthIn(min = (104 * scale).dp),
            )
        }
    }
}

@Composable
private fun UploadingStageScreen(
    state: CaptureState.Uploading,
    onBack: () -> Unit,
    onStop: () -> Unit,
) {
    BackHandler(onBack = onBack)
    val scale = rememberWatchScale()
    val stageText = state.stageLabel?.takeIf { it.isNotBlank() } ?: "Thinking..."
    val transcriptText = state.transcript?.takeIf { it.isNotBlank() }
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(WearPalette.Background),
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(
                    top = (36 * scale).dp,
                    start = (28 * scale).dp,
                    end = (28 * scale).dp,
                    bottom = (14 * scale).dp,
                ),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Column(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy((10 * scale).dp),
            ) {
                CircularProgressIndicator(
                    modifier = Modifier.size((38 * scale).dp),
                    indicatorColor = WearPalette.Primary,
                    trackColor = Color.Transparent,
                    strokeWidth = 3.dp,
                )
                Box(
                    modifier = if (transcriptText != null) {
                        Modifier.fillMaxWidth().heightIn(min = (44 * scale).dp)
                    } else {
                        Modifier.fillMaxWidth()
                    },
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = stageText,
                        fontSize = (16 * scale).sp,
                        lineHeight = (22 * scale).sp,
                        color = WearPalette.TextPrimary,
                        fontWeight = FontWeight.Medium,
                        textAlign = TextAlign.Center,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (transcriptText != null) {
                    Text(
                        text = "“$transcriptText”",
                        fontSize = (13 * scale).sp,
                        lineHeight = (18 * scale).sp,
                        color = WearPalette.TextSecondary,
                        textAlign = TextAlign.Center,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            WearPillButton(
                text = "Stop",
                onClick = onStop,
                minHeight = (44 * scale).dp,
                fontSize = (15 * scale).sp,
                contentDescriptionOverride = "Stop response",
                modifier = Modifier.widthIn(min = (82 * scale).dp),
            )
        }
    }
}

@Composable
private fun StoppingScreen(state: CaptureState.Stopping) {
    val scale = rememberWatchScale()
    val transcriptText = state.transcript?.takeIf { it.isNotBlank() }
    WearScrollableColumn(
        horizontalPadding = (28 * scale).dp,
        verticalPadding = (28 * scale).dp,
        spacing = (10 * scale).dp,
    ) {
        CircularProgressIndicator(
            modifier = Modifier.size((38 * scale).dp),
            indicatorColor = WearPalette.Primary,
            trackColor = Color.Transparent,
            strokeWidth = 3.dp,
        )
        Text(
            text = "Stopping…",
            fontSize = (16 * scale).sp,
            lineHeight = (22 * scale).sp,
            color = WearPalette.TextPrimary,
            fontWeight = FontWeight.Medium,
            textAlign = TextAlign.Center,
        )
        if (transcriptText != null) {
            Text(
                text = "“$transcriptText”",
                fontSize = (13 * scale).sp,
                lineHeight = (18 * scale).sp,
                color = WearPalette.TextSecondary,
                textAlign = TextAlign.Center,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun StopPendingScreen(
    state: CaptureState.StopPending,
    onBack: () -> Unit,
) {
    BackHandler(onBack = onBack)
    val scale = rememberWatchScale()
    val transcriptText = state.transcript?.takeIf { it.isNotBlank() }
    WearScrollableColumn(
        horizontalPadding = (28 * scale).dp,
        verticalPadding = (28 * scale).dp,
        spacing = (8 * scale).dp,
    ) {
        CircularProgressIndicator(
            modifier = Modifier.size((38 * scale).dp),
            indicatorColor = WearPalette.Primary,
            trackColor = Color.Transparent,
            strokeWidth = 3.dp,
        )
        Text(
            text = "Stop pending",
            fontSize = (16 * scale).sp,
            lineHeight = (22 * scale).sp,
            color = WearPalette.TextPrimary,
            fontWeight = FontWeight.Medium,
            textAlign = TextAlign.Center,
        )
        if (transcriptText != null) {
            Text(
                text = "“$transcriptText”",
                fontSize = (13 * scale).sp,
                lineHeight = (18 * scale).sp,
                color = WearPalette.TextSecondary,
                textAlign = TextAlign.Center,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Text(
            text = "Retrying on reconnect",
            fontSize = (12 * scale).sp,
            lineHeight = (16 * scale).sp,
            color = WearPalette.TextSecondary,
            textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun StoppedScreen(
    state: CaptureState.Stopped,
    onHistory: () -> Unit,
    onBack: () -> Unit,
) {
    BackHandler(onBack = onBack)
    val scale = rememberWatchScale()
    val transcriptText = state.transcript?.takeIf { it.isNotBlank() }
    val actionSummary = state.actionSummary?.takeIf { it.isNotBlank() }
    WearScrollableColumn(
        horizontalPadding = (28 * scale).dp,
        verticalPadding = (24 * scale).dp,
        spacing = (10 * scale).dp,
    ) {
        if (actionSummary != null) {
            if (transcriptText != null) {
                Text(
                    text = "“$transcriptText”",
                    fontSize = (13 * scale).sp,
                    lineHeight = (18 * scale).sp,
                    color = WearPalette.TextSecondary,
                    textAlign = TextAlign.Center,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Text(
                text = STOPPED_DISPLAY_SUMMARY,
                fontSize = (16 * scale).sp,
                lineHeight = (22 * scale).sp,
                color = WearPalette.TextPrimary,
                fontWeight = FontWeight.Medium,
                textAlign = TextAlign.Center,
            )
            Text(
                text = actionSummary,
                fontSize = (13 * scale).sp,
                lineHeight = (18 * scale).sp,
                color = WearPalette.TextPrimary,
                textAlign = TextAlign.Center,
            )
        } else {
            Text(
                text = STOPPED_DISPLAY_SUMMARY,
                fontSize = (16 * scale).sp,
                lineHeight = (22 * scale).sp,
                color = WearPalette.TextPrimary,
                fontWeight = FontWeight.Medium,
                textAlign = TextAlign.Center,
            )
            if (transcriptText != null) {
                Text(
                    text = "“$transcriptText”",
                    fontSize = (13 * scale).sp,
                    lineHeight = (18 * scale).sp,
                    color = WearPalette.TextSecondary,
                    textAlign = TextAlign.Center,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (state.isOutcomeUnknown) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy((2 * scale).dp),
            ) {
                Text(
                    text = "Outcome unknown",
                    fontSize = (12 * scale).sp,
                    fontWeight = FontWeight.Medium,
                    color = WearPalette.Warning,
                    textAlign = TextAlign.Center,
                )
                Text(
                    text = "Check the service before trying again.",
                    fontSize = (12 * scale).sp,
                    color = WearPalette.TextSecondary,
                    textAlign = TextAlign.Center,
                )
            }
        }
        Spacer(Modifier.height((2 * scale).dp))
        WearPillButton(
            text = "History",
            onClick = onHistory,
            minHeight = (44 * scale).dp,
            fontSize = (15 * scale).sp,
            contentDescriptionOverride = "History",
            modifier = Modifier.widthIn(min = (96 * scale).dp),
        )
    }
}

@Composable
internal fun AnswerReadingScreen(
    streaming: CaptureState.StreamingAnswer?,
    answer: CaptureState.Answer?,
    reading: AnswerReadingState,
    onBack: () -> Unit,
    onAction: () -> Unit,
) {
    BackHandler(onBack = onBack)
    val scroll = reading.scroll
    val focus = remember { FocusRequester() }
    val finished = answer != null
    val transcript = (answer?.transcript ?: streaming?.transcript)?.takeIf { it.isNotBlank() }
    val text = answer?.text ?: streaming?.partialText.orEmpty()
    val history = answer?.fromHistory == true && answer.historyTurns.isNotEmpty()
    val latestSourceCount = answer?.let { a ->
        val latestStopped = a.outcome == "stopped" || (history && a.historyTurns.first().outcome == "stopped")
        val latestText = if (history) a.historyTurns.first().answer else a.text
        if (latestStopped) null else displaySourceCount(a.sourceCount, null, latestText)
    }
    val anchorText = if (history) {
        val newest = answer.historyTurns.firstOrNull()
        if (newest?.outcome == "stopped") STOPPED_DISPLAY_SUMMARY else newest?.answer.orEmpty()
    } else text
    SideEffect {
        if (streaming != null) reading.markStreaming()
        if (history && answer.historyTurns.firstOrNull()?.let {
                it.outcome != "stopped" && it.answer.isNullOrBlank()
            } == true
        ) {
            reading.clearAnswerAnchor()
        }
        reading.prepareAnchor(transcript, anchorText, finished)
    }
    val pulse = rememberInfiniteTransition(label = "stream_live_dot")
    val dotAlpha by pulse.animateFloat(
        initialValue = 1f, targetValue = 0.35f,
        animationSpec = infiniteRepeatable(tween(700), RepeatMode.Reverse),
        label = "stream_live_dot_alpha",
    )
    BoxWithConstraints(
        Modifier.fillMaxSize().background(WearPalette.Background).answerReadingInput(reading),
        contentAlignment = Alignment.Center,
    ) {
    LaunchedEffect(reading) { focus.requestFocus() }
    val minScreenDp = minOf(maxWidth.value, maxHeight.value).coerceAtLeast(1f)
    val containerHeight = maxHeight
    val geo = CircularViewportGeometry.forDisplay(
        minScreenDp = minScreenDp,
        columnWidthRefDp = if (history && !reading.hasStreamed) {
            CircularViewportGeometry.REF_HISTORY_COLUMN_WIDTH_DP
        } else {
            CircularViewportGeometry.REF_COLUMN_WIDTH_DP
        },
    )
    val scale = geo.geoScale.coerceIn(0.8f, 1.35f)
    val width = geo.columnWidthDp
    val compactCenterYDp = maxHeight.value / 2f + geo.compactCenterOffsetYDp
    val topPad = (compactCenterYDp - geo.compactHeightDp / 2f).coerceAtLeast(0f).dp
    val bottomPad = (maxHeight.value - (compactCenterYDp + geo.compactHeightDp / 2f)).coerceAtLeast(0f).dp
    val density = LocalDensity.current
    val textMeasurer = rememberTextMeasurer()
    val answerStyle = MaterialTheme.typography.body1.copy(
        fontSize = (16 * scale).sp,
        lineHeight = (21 * scale).sp,
        letterSpacing = 0.sp,
    )
    val questionStyle = MaterialTheme.typography.body1.copy(
        fontSize = (11 * scale).sp,
        lineHeight = (14 * scale).sp,
        letterSpacing = 0.sp,
    )
    val widthPx = with(density) { width.dp.roundToPx() }
    val questionWidthPx = with(density) { minOf(160 * geo.geoScale, width).dp.roundToPx() }
    val restViewportHeightPx = with(density) { geo.compactHeightDp.dp.roundToPx() }
    val formatted = remember(text) { answerMarkdown(text) }
    val measured = remember(textMeasurer, formatted, answerStyle, widthPx) {
        textMeasurer.measure(
            text = formatted,
            style = answerStyle,
            constraints = Constraints(maxWidth = widthPx),
        )
    }
    val centerShort = finished && !reading.hasStreamed && transcript == null && !history &&
        measured.lineCount <= 3 && !measured.hasVisualOverflow &&
        measured.size.height <= restViewportHeightPx &&
        answer?.actionSummary == null &&
        answer?.outcome != "unknown" && answer?.errorCode != "write_outcome_unknown"
    val questionLineCount = remember(textMeasurer, transcript, questionStyle, questionWidthPx) {
        if (transcript == null) 0 else textMeasurer.measure(
            text = "“$transcript”",
            style = questionStyle,
            constraints = Constraints(maxWidth = questionWidthPx),
            maxLines = 2,
        ).lineCount
    }
    val controlsInteractive = reading.isControlsInteractive
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Box(
            Modifier
                .fillMaxSize()
                .circularViewportMask(
                    geometry = geo,
                    controlsAlpha = if (finished) reading.controlsAlpha else 1f,
                )
                .testTag("answer_viewport"),
            contentAlignment = Alignment.Center,
        ) {
            Box(
                Modifier
                    .offset(y = geo.compactCenterOffsetYDp.dp)
                    .width(width.dp)
                    .height(geo.compactHeightDp.dp)
                    .onGloballyPositioned(reading::onViewportPositioned),
            )
        Column(
            Modifier.width(width.dp).fillMaxHeight()
                .focusRequester(focus).onRotaryScrollEvent { event ->
                    reading.enqueueRotaryScroll(event.verticalScrollPixels)
                    true
                }.focusable().verticalScroll(scroll)
                .padding(top = topPad, bottom = bottomPad),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = if (centerShort) Arrangement.Center else Arrangement.Top,
        ) {
            if (!history && transcript != null) {
                Text(text = "“$transcript”", color = WearPalette.TextSecondary,
                    style = questionStyle,
                    textAlign = TextAlign.Center, maxLines = 2, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.width(minOf(160 * geo.geoScale, width).dp).testTag("answer_question"))
                val gap = if (finished && !reading.hasStreamed && questionLineCount == 2 && measured.lineCount > 3) 14 else 8
                Spacer(Modifier.height((gap * scale).dp))
            }
            if (history) {
                    answer.historyTurns.forEachIndexed { index, turn ->
                        val turnQuestion = turn.question.takeIf { it.isNotBlank() }
                        val turnText = when {
                            turn.outcome == "stopped" -> STOPPED_DISPLAY_SUMMARY
                            !turn.answer.isNullOrBlank() -> turn.answer
                            else -> null
                        }
                        if (turnQuestion != null) {
                            Text(
                                text = "“$turnQuestion”",
                                color = WearPalette.TextSecondary,
                                style = questionStyle,
                                textAlign = TextAlign.Center,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.width(minOf(160 * geo.geoScale, width).dp).then(
                                    if (index == 0) Modifier.testTag("answer_question") else Modifier
                                ),
                            )
                        }
                        if (turnText != null) {
                            val formattedTurn = remember(turnText) { answerMarkdown(turnText) }
                            if (turnQuestion != null) {
                                val gap = if (index == 0 && !reading.hasStreamed) {
                                    val turnQuestionLines = textMeasurer.measure(
                                        text = "“$turnQuestion”",
                                        style = questionStyle,
                                        constraints = Constraints(maxWidth = questionWidthPx),
                                        maxLines = 2,
                                    ).lineCount
                                    val turnAnswerLines = textMeasurer.measure(
                                        text = formattedTurn,
                                        style = answerStyle,
                                        constraints = Constraints(maxWidth = widthPx),
                                    ).lineCount
                                    if (turnQuestionLines == 2 && turnAnswerLines > 3) 14 else 8
                                } else 8
                                Spacer(Modifier.height((gap * scale).dp))
                            }
                            Text(
                                text = formattedTurn,
                                color = WearPalette.TextPrimary,
                                style = answerStyle,
                                modifier = Modifier.fillMaxWidth().then(
                                    if (index == 0) Modifier.onGloballyPositioned(reading::onAnswerPositioned).testTag("answer_text") else Modifier
                                ),
                                onTextLayout = { if (index == 0) reading.onAnswerTextLayout(it) },
                            )
                        }
                        if (turn.actions.isNotEmpty()) {
                            Spacer(Modifier.height((2 * scale).dp))
                            Text(
                                text = "✓ " + turn.actions.joinToString { formatActionLine(it) },
                                color = WearPalette.Success,
                                fontSize = (13 * scale).sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                        val writeMcp = turn.mcpActions.filter { !it.isReadOnly && !it.isError }
                        if (writeMcp.isNotEmpty()) {
                            Spacer(Modifier.height((2 * scale).dp))
                            Text(
                                text = "✓ " + writeMcp.joinToString { formatActionLine(it) },
                                color = WearPalette.Success,
                                fontSize = (13 * scale).sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                        if (turn.outcome == "stopped" && turn.actions.isEmpty() && writeMcp.isEmpty()) {
                            formatStoppedActionSummary(turn.actions, turn.mcpActions, turn.confirmedActionCount)?.let { summary ->
                                Spacer(Modifier.height((2 * scale).dp))
                                Text(
                                    text = "✓ $summary",
                                    color = WearPalette.Success,
                                    fontSize = (13 * scale).sp,
                                    fontWeight = FontWeight.Medium,
                                    modifier = Modifier.fillMaxWidth(),
                                )
                            }
                        }
                        if (turn.errorCode == "write_outcome_unknown" || turn.outcome == "unknown") {
                            Spacer(Modifier.height((2 * scale).dp))
                            Text(
                                text = "Outcome unknown",
                                color = WearPalette.Warning,
                                fontSize = (12 * scale).sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                        val turnMemoryCount = turn.memoryRecallCount?.takeIf { it > 0 }
                        val turnSourceCount = displaySourceCount(turn.sourceCount, turn.outcome, turn.answer)
                        if (index > 0 && (turnMemoryCount != null || turnSourceCount != null)) {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(top = (2 * scale).dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy((8 * scale).dp),
                            ) {
                                if (turnMemoryCount != null) {
                                    ProvenanceBadge(
                                        icon = WearIcons.Brain,
                                        contentDescription = "Memories used",
                                        count = turnMemoryCount,
                                        iconSize = (14 * scale).dp,
                                        fontSize = (12 * scale).sp,
                                    )
                                }
                                if (turnSourceCount != null) {
                                    ProvenanceBadge(
                                        icon = WearIcons.Language,
                                        contentDescription = sourceCountDescription(turnSourceCount),
                                        count = turnSourceCount,
                                        iconSize = (14 * scale).dp,
                                        fontSize = (12 * scale).sp,
                                    )
                                }
                            }
                        }
                        if (index < answer.historyTurns.lastIndex) {
                            Spacer(Modifier.height((10 * scale).dp))
                        }
                    }
            } else {
                Text(text = formatted, color = WearPalette.TextPrimary,
                    style = answerStyle,
                    textAlign = if (centerShort) TextAlign.Center else TextAlign.Start,
                    modifier = Modifier.fillMaxWidth().onGloballyPositioned(reading::onAnswerPositioned).testTag("answer_text"),
                    onTextLayout = reading::onAnswerTextLayout)
                val outcomeAlign = if (centerShort) TextAlign.Center else TextAlign.Start
                if (answer?.outcome == "unknown" || answer?.errorCode == "write_outcome_unknown") {
                    Text("Outcome unknown", color = WearPalette.Warning, fontSize = (13 * scale).sp,
                        fontWeight = FontWeight.Medium, textAlign = outcomeAlign,
                        modifier = Modifier.fillMaxWidth().padding(top = (4 * scale).dp))
                    Text("Check the service before trying again.", color = WearPalette.TextSecondary,
                        fontSize = (12 * scale).sp, textAlign = outcomeAlign,
                        modifier = Modifier.fillMaxWidth().padding(top = (2 * scale).dp))
                }
                answer?.actionSummary?.let {
                    Text("✓  $it", color = WearPalette.Success, fontSize = (13 * scale).sp,
                        lineHeight = (16 * scale).sp, fontWeight = FontWeight.Medium, textAlign = outcomeAlign,
                        modifier = Modifier.fillMaxWidth().padding(top = (4 * scale).dp))
                }
            }
        }
        }
        val backTouchSize = maxOf(48.dp, (44 * scale).dp)
        val backTopPadding = ((34 * scale).dp - backTouchSize / 2).coerceAtLeast(0.dp)
        // The circle widens below the top bezel. Keep Back and the live dot
        // centered while allowing both counts to grow at large font sizes.
        val headerBadgeOffset = if (finished) (6 * scale).dp else 0.dp
        val headerBadgeFontSize = with(density) {
            minOf((13 * scale).sp.toDp(), (19.5f * scale).dp).toSp()
        }
        val headerBadgeIconSize = (18 * scale).dp
        Box(
            Modifier.fillMaxSize()
                .onFocusChanged { if (it.hasFocus) reading.restoreControls() }
                .graphicsLayer { alpha = reading.controlsAlpha }
                .testTag("answer_controls"),
        ) {
            Row(Modifier.align(Alignment.TopCenter).padding(top = backTopPadding),
                verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.width((60 * scale).dp).offset(y = headerBadgeOffset), contentAlignment = Alignment.CenterEnd) {
                    answer?.memoryRecallCount?.takeIf { it > 0 }?.let {
                        ProvenanceBadge(WearIcons.Brain, "Memories used", it, headerBadgeIconSize, headerBadgeFontSize, FontWeight.Medium)
                    }
                }
                WearCircleButton(
                    icon = Icons.AutoMirrored.Filled.ArrowBack,
                    contentDescription = "Back",
                    onClick = onBack,
                    enabled = controlsInteractive,
                    modifier = Modifier.padding(horizontal = (4 * scale).dp),
                    size = (44 * scale).dp,
                    touchTargetSize = backTouchSize,
                    backgroundColor = WearPalette.Surface,
                )
                Box(Modifier.width((60 * scale).dp).offset(y = headerBadgeOffset), contentAlignment = Alignment.CenterStart) {
                    if (!finished) Box(
                        Modifier.padding(start = (5 * scale).dp).size((6 * scale).dp)
                            .graphicsLayer { alpha = dotAlpha }
                            .background(WearPalette.Primary, CircleShape)
                            .semantics { contentDescription = "Streaming answer" }
                    ) else latestSourceCount?.let {
                        ProvenanceBadge(
                            icon = WearIcons.Language,
                            contentDescription = sourceCountDescription(it),
                            count = it,
                            iconSize = headerBadgeIconSize,
                            fontSize = headerBadgeFontSize,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                }
            }
            val stopMinHeight = maxOf(48.dp, (44 * scale).dp)
            val restViewportBottom = containerHeight / 2 + geo.compactCenterOffsetYDp.dp + (geo.compactHeightDp / 2f).dp
            val maxStopBottom = (containerHeight - restViewportBottom - stopMinHeight).coerceAtLeast(0.dp)
            val bottomPadding = if (finished) (2 * scale).dp else minOf((12 * scale).dp, maxStopBottom)
            Box(Modifier.align(Alignment.BottomCenter).padding(bottom = bottomPadding)) {
                if (finished) WearCircleButton(WearIcons.Mic, "Reply", onAction,
                    enabled = controlsInteractive, size = maxOf(48.dp, (54 * scale).dp),
                    iconSize = (25 * scale).dp, backgroundColor = WearPalette.Primary, tint = WearPalette.OnPrimary)
                else WearPillButton("Stop", onAction, enabled = controlsInteractive,
                    minHeight = stopMinHeight, fontSize = (15 * scale).sp,
                    contentDescriptionOverride = "Stop response", modifier = Modifier.widthIn(min = (82 * scale).dp))
            }
        }
        if (scroll.maxValue > 0 && scroll.maxValue < Int.MAX_VALUE) {
            val fraction = (scroll.value.toFloat() / scroll.maxValue).coerceIn(0f, 1f)
            CurvedScrollIndicator(
                geometry = geo,
                scrollFraction = fraction,
            )
        }
    }
    }
}

@Composable
private fun ProvenanceBadge(
    icon: ImageVector,
    contentDescription: String,
    count: Int?,
    iconSize: Dp,
    fontSize: TextUnit,
    fontWeight: FontWeight? = null,
) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Icon(
            icon,
            contentDescription = contentDescription,
            modifier = Modifier.size(iconSize),
            tint = WearPalette.Primary,
        )
        count?.let {
            Text(
                text = "$it",
                color = WearPalette.Primary,
                fontSize = fontSize,
                fontWeight = fontWeight,
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

private fun displaySourceCount(count: Int?, outcome: String?, answerText: String?): Int? =
    if (outcome == "stopped" || answerText.isNullOrBlank()) null
    else count?.takeIf { it in 1..WorkerApiClient.MAX_SOURCE_COUNT }

private fun sourceCountDescription(count: Int): String =
    if (count == 1) "1 source" else "$count sources"

@Composable
private fun HistoryHeader(title: String, onBack: () -> Unit) {
    val scale = rememberWatchScale()
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(WearPalette.Background)
            .padding(top = (10 * scale).dp, bottom = (2 * scale).dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.Center,
    ) {
        WearCircleButton(
            icon = Icons.AutoMirrored.Filled.ArrowBack,
            contentDescription = "Back",
            onClick = onBack,
            size = (40 * scale).dp,
            iconSize = (21 * scale).dp,
            backgroundColor = Color.Transparent,
        )
        Spacer(Modifier.width((2 * scale).dp))
        Text(
            text = title,
            color = WearPalette.TextPrimary,
            fontSize = (18 * scale).sp,
            fontWeight = FontWeight.Medium,
        )
        Spacer(Modifier.width((10 * scale).dp))
    }
}

@Composable
private fun HistoryMessage(
    message: String,
    action: String,
    onAction: () -> Unit,
    onBack: () -> Unit,
    headerTitle: String? = null,
    subtitle: String? = null,
    icon: ImageVector? = null,
    iconTint: Color = WearPalette.Warning,
    actionIcon: ImageVector? = null,
    showHeaderBack: Boolean = true,
) {
    BackHandler(onBack = onBack)
    val scale = rememberWatchScale()
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(WearPalette.Background),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        if (showHeaderBack) {
            if (headerTitle != null) {
                HistoryHeader(title = headerTitle, onBack = onBack)
            } else {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(WearPalette.Background)
                        .padding(top = (10 * scale).dp, bottom = (2 * scale).dp),
                    contentAlignment = Alignment.Center,
                ) {
                    WearCircleButton(
                        icon = Icons.AutoMirrored.Filled.ArrowBack,
                        contentDescription = "Back",
                        onClick = onBack,
                        size = (40 * scale).dp,
                        backgroundColor = WearPalette.Surface,
                    )
                }
            }
        }
        WearScrollableColumn(
            modifier = Modifier.weight(1f).clipToBounds(),
            horizontalPadding = (24 * scale).dp,
            verticalPadding = if (showHeaderBack) (4 * scale).dp else (24 * scale).dp,
            spacing = (4 * scale).dp,
        ) {
            if (icon != null) {
                Box(
                    modifier = Modifier
                        .size((40 * scale).dp)
                        .background(WearPalette.Surface, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = icon,
                        contentDescription = null,
                        tint = iconTint,
                        modifier = Modifier.size((20 * scale).dp),
                    )
                }
            }
            Text(
                text = message,
                color = WearPalette.TextPrimary,
                fontSize = (18 * scale).sp,
                fontWeight = FontWeight.Medium,
                textAlign = TextAlign.Center,
            )
            if (!subtitle.isNullOrBlank()) {
                Text(
                    text = subtitle,
                    color = WearPalette.TextSecondary,
                    fontSize = (13 * scale).sp,
                    textAlign = TextAlign.Center,
                )
            }
            Spacer(Modifier.height((4 * scale).dp))
            WearPillButton(
                text = action,
                onClick = onAction,
                isPrimary = true,
                icon = actionIcon,
            )
        }
    }
}

@Composable
private fun HistoryScreen(state: CaptureState.HistoryList, onBack: () -> Unit, onSpeak: () -> Unit,
                          onConversation: (String) -> Unit, onMore: () -> Unit) {
    BackHandler(onBack = onBack)
    if (state.conversations.isEmpty() && state.nextCursor == null) {
        HistoryMessage(
            message = "No conversations",
            action = "Speak",
            onAction = onSpeak,
            onBack = onBack,
            headerTitle = "History",
            subtitle = "Ask your first question",
            actionIcon = WearIcons.Mic,
        )
        return
    }
    val scale = rememberWatchScale()
    val scroll = rememberScrollState()
    val scope = rememberCoroutineScope()
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    Column(Modifier.fillMaxSize().background(WearPalette.Background)) {
        HistoryHeader(title = "History", onBack = onBack)
        Column(
            Modifier.weight(1f)
                .fillMaxWidth()
                .clipToBounds()
                .focusRequester(focus)
                .onRotaryScrollEvent { scope.launch { scroll.scrollBy(it.verticalScrollPixels) }; true }
                .focusable()
                .verticalScroll(scroll)
                .padding(start = (24 * scale).dp, end = (24 * scale).dp, top = (4 * scale).dp, bottom = (44 * scale).dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            state.conversations.forEach { item ->
                val isUnread = item.id in state.unreadConversationIds
                Box(
                    Modifier.fillMaxWidth()
                        .clip(RoundedCornerShape((20 * scale).dp))
                        .background(WearPalette.Surface)
                        .clickable { onConversation(item.id) },
                ) {
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 9.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(
                                item.title,
                                color = WearPalette.TextPrimary,
                                fontSize = (13 * scale).sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 2,
                            )
                            Text(
                                formatHistoryDate(item.updatedAt),
                                color = WearPalette.TextSecondary,
                                fontSize = (11 * scale).sp,
                            )
                        }
                        Icon(
                            WearIcons.ChevronRight,
                            contentDescription = "Open conversation",
                            tint = WearPalette.TextSecondary,
                        )
                    }
                    if (isUnread) {
                        Box(
                            Modifier.align(Alignment.TopEnd)
                                .padding(top = 7.dp, end = 9.dp)
                                .size(6.dp)
                                .background(WearPalette.UnreadDot, CircleShape)
                                .semantics { contentDescription = "Unread answer" },
                        )
                    }
                }
            }
            if (state.nextCursor != null) WearPillButton(
                text = if (state.loadingMore) "Loading…" else if (state.pageError) "Try again" else "More",
                onClick = onMore,
                enabled = !state.loadingMore,
            )
        }
    }
}

private fun formatHistoryDate(value: String): String = try {
    val date = java.time.OffsetDateTime.parse(value).atZoneSameInstant(java.time.ZoneId.systemDefault())
    val today = java.time.LocalDate.now()
    when (date.toLocalDate()) {
        today -> "Today, " + date.format(java.time.format.DateTimeFormatter.ofPattern("h:mm a"))
        today.minusDays(1) -> "Yesterday"
        else -> date.format(java.time.format.DateTimeFormatter.ofPattern("d MMM"))
    }
} catch (_: java.time.DateTimeException) { value }

@Composable
private fun ProgressScreen(label: String) {
    val scale = rememberWatchScale()
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(WearPalette.Background),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy((14 * scale).dp),
        ) {
            CircularProgressIndicator(
                modifier = Modifier.size((48 * scale).dp),
                indicatorColor = WearPalette.Primary,
                trackColor = WearPalette.Surface,
                strokeWidth = 3.dp,
            )
            Text(
                text = label,
                fontSize = (19 * scale).sp,
                color = WearPalette.TextPrimary,
                fontWeight = FontWeight.Medium,
            )
        }
    }
}

@Composable
private fun ConfirmedScreen(
    state: CaptureState.Confirmed,
    shouldVibrate: Boolean,
    onHapticPlayed: () -> Unit,
    onReply: () -> Unit,
    onClose: () -> Unit,
    onVibrate: (LongArray) -> Unit,
) {
    BackHandler(onBack = onClose)
    val breakdown = analyzeConfirmedActions(state.actions, state.mcpActions)
    val isMultiple = breakdown.isMultiple
    val isPartial = state.outcome == "partial"
    val scale = rememberWatchScale()
    val hapticKey = state.clientCaptureId.ifBlank { state.captureId }
    val scroll = androidx.compose.runtime.key(hapticKey) { rememberScrollState() }
    val scope = rememberCoroutineScope()
    val focus = remember { FocusRequester() }
    LaunchedEffect(hapticKey) {
        if (shouldVibrate) {
            onVibrate(if (isPartial) longArrayOf(0, 40, 50, 40, 50, 40) else longArrayOf(0, 35, 60, 35))
            onHapticPlayed()
        }
        focus.requestFocus()
    }
    Box(Modifier.fillMaxSize().background(WearPalette.Background)) {
        Column(
            Modifier.fillMaxSize()
                .padding(
                    start = (32 * scale).dp,
                    end = (32 * scale).dp,
                    top = (56 * scale).dp,
                    bottom = (64 * scale).dp,
                )
                .focusRequester(focus)
                .onRotaryScrollEvent { event ->
                    scope.launch { scroll.scrollBy(event.verticalScrollPixels) }
                    true
                }
                .focusable()
                .verticalScroll(scroll),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy((5 * scale).dp, Alignment.CenterVertically),
        ) {
            Box(
                modifier = Modifier
                    .size(((if (isMultiple) 40 else 44) * scale).dp)
                    .background(if (isPartial) WearPalette.Surface else WearPalette.SuccessSurface, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    if (isPartial) Icons.Filled.Close else Icons.Filled.Check,
                    contentDescription = if (isPartial) "Partially completed" else "Confirmed",
                    tint = if (isPartial) WearPalette.Warning else WearPalette.Success,
                    modifier = Modifier.size(((if (isMultiple) 22 else 24) * scale).dp),
                )
            }
            if (isPartial || isMultiple) {
                Text(
                    text = if (isPartial) "Some changes completed"
                    else "${state.confirmedActionCount ?: breakdown.totalConfirmedCount} actions completed",
                    fontSize = (17 * scale).sp,
                    fontWeight = FontWeight.Medium,
                    color = WearPalette.TextPrimary,
                    textAlign = TextAlign.Center,
                )
                breakdown.actions.forEach { action ->
                    Text(
                        formatActionLine(action),
                        fontSize = (13 * scale).sp,
                        color = WearPalette.Success,
                        textAlign = TextAlign.Center,
                    )
                }
                breakdown.mcpActions.forEach { action ->
                    Text(
                        formatActionLine(action),
                        fontSize = (13 * scale).sp,
                        color = WearPalette.Success,
                        textAlign = TextAlign.Center,
                    )
                }
                if (isPartial) {
                    Text(
                        state.displaySubtitle.ifBlank { "Could not finish request" },
                        fontSize = (13 * scale).sp,
                        color = WearPalette.Warning,
                        textAlign = TextAlign.Center,
                    )
                }
            } else {
                Text(
                    text = state.displaySummary,
                    fontSize = (18 * scale).sp,
                    fontWeight = FontWeight.Medium,
                    color = WearPalette.TextPrimary,
                    textAlign = TextAlign.Center,
                )
                formatConfirmedSubtitle(state)?.let { subtitle ->
                    Text(subtitle, fontSize = (13 * scale).sp, color = WearPalette.TextSecondary, textAlign = TextAlign.Center)
                }
            }
        }
        if (scroll.maxValue > 0) {
            val trackHeight = (76 * scale)
            val thumbHeight = (26 * scale)
            val fraction = (scroll.value.toFloat() / scroll.maxValue).coerceIn(0f, 1f)
            Box(
                Modifier.align(Alignment.CenterEnd)
                    .padding(end = (18 * scale).dp)
                    .size(width = 3.dp, height = trackHeight.dp)
                    .clip(CircleShape)
                    .background(WearPalette.SurfaceTrack),
            ) {
                Box(
                    Modifier.offset(y = (fraction * (trackHeight - thumbHeight)).dp)
                        .size(width = 3.dp, height = thumbHeight.dp)
                        .background(WearPalette.TextSecondary, CircleShape),
                )
            }
        }
        WearCircleButton(
            icon = Icons.Filled.Close,
            contentDescription = "Close",
            onClick = onClose,
            size = (44 * scale).dp,
            backgroundColor = WearPalette.Surface,
            modifier = Modifier.align(Alignment.TopCenter).padding(top = (10 * scale).dp),
        )
        WearCircleButton(
            icon = WearIcons.Mic,
            contentDescription = "Reply",
            onClick = onReply,
            size = (54 * scale).dp,
            iconSize = (25 * scale).dp,
            backgroundColor = WearPalette.Primary,
            tint = WearPalette.OnPrimary,
            modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = (8 * scale).dp),
        )
    }
}

@Composable
private fun QueuedOfflineScreen(
    state: CaptureState.QueuedOffline,
    onAutoFinish: () -> Unit,
    onVibrate: (LongArray) -> Unit,
) {
    LaunchedEffect(state) {
        onVibrate(longArrayOf(0, 45))
        delay(if (state.reason == null) 2_000L else 4_000L)
        onAutoFinish()
    }
    val scale = rememberWatchScale()
    WearScrollableColumn(horizontalPadding = (24 * scale).dp, verticalPadding = (20 * scale).dp, spacing = (6 * scale).dp) {
        Box(
            modifier = Modifier
                .size((46 * scale).dp)
                .background(WearPalette.Surface, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = WearIcons.LinkOff,
                contentDescription = "Capture queued",
                tint = WearPalette.Warning,
                modifier = Modifier.size((26 * scale).dp),
            )
        }
        Text(
            text = state.reason ?: "Saved offline",
            fontSize = (19 * scale).sp,
            fontWeight = FontWeight.Medium,
            color = WearPalette.TextPrimary,
            textAlign = TextAlign.Center,
        )
        Text(
            text = if (state.reason == null || state.reason == "Still offline") "Will send when connected"
            else "Saved. Will retry automatically.",
            fontSize = (13 * scale).sp,
            color = WearPalette.TextSecondary,
            textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun ApprovalRequiredScreen(
    state: CaptureState.ApprovalRequired,
    onApprove: (String) -> Unit,
) {
    val scale = rememberWatchScale()
    val copy = formatApprovalDisplayCopy(state.approval)
    WearScrollableColumn(horizontalPadding = (28 * scale).dp, verticalPadding = (26 * scale).dp, spacing = (7 * scale).dp) {
        Text(
            text = copy.title,
            fontSize = (17 * scale).sp,
            fontWeight = FontWeight.Medium,
            color = WearPalette.TextPrimary,
            textAlign = TextAlign.Center,
        )
        Text(
            text = copy.primaryText,
            fontSize = (18 * scale).sp,
            color = WearPalette.TextPrimary,
            textAlign = TextAlign.Center,
        )
        copy.detailText?.let { detail ->
            Text(
                text = detail,
                fontSize = (13 * scale).sp,
                color = WearPalette.TextSecondary,
                textAlign = TextAlign.Center,
            )
        }
        copy.argumentsPreview?.let { preview ->
            Text(
                text = preview,
                fontSize = (13 * scale).sp,
                color = WearPalette.TextSecondary,
                textAlign = TextAlign.Center,
            )
        }
        if (state.approval.allowOnce) {
            WearPillButton(
                text = "Allow once",
                onClick = { onApprove("allow_once") },
                isPrimary = true,
                modifier = Modifier.widthIn(min = (162 * scale).dp),
            )
        }
        WearPillButton(
            text = "Deny",
            onClick = { onApprove("deny") },
            modifier = Modifier.widthIn(min = (104 * scale).dp),
        )
    }
}

@Composable
private fun ReconnectIntegrationScreen(
    state: CaptureState.ReconnectIntegration,
    onRetry: () -> Unit,
    onLater: () -> Unit,
) {
    val scale = rememberWatchScale()
    WearScrollableColumn(horizontalPadding = (24 * scale).dp, verticalPadding = (14 * scale).dp, spacing = (4 * scale).dp) {
        Box(
            modifier = Modifier.size((40 * scale).dp).background(WearPalette.Surface, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Icon(WearIcons.Link, contentDescription = "Reconnect ${state.providerName}", tint = WearPalette.Warning, modifier = Modifier.size((20 * scale).dp))
        }
        Text(
            text = "Reconnect ${state.providerName}",
            fontSize = (18 * scale).sp,
            fontWeight = FontWeight.Medium,
            color = WearPalette.TextPrimary,
            textAlign = TextAlign.Center,
        )
        Text(
            text = "Authorize in browser setup, then retry.",
            fontSize = (13 * scale).sp,
            color = WearPalette.TextSecondary,
            textAlign = TextAlign.Center,
        )
        state.partialCompletedSummary?.let { summary ->
            Text(
                text = summary,
                fontSize = (12 * scale).sp,
                color = WearPalette.Success,
                textAlign = TextAlign.Center,
            )
        }
        Spacer(Modifier.height((2 * scale).dp))
        WearPillButton("Retry", onRetry, isPrimary = true, modifier = Modifier.widthIn(min = (124 * scale).dp))
        WearPillButton("Later", onLater, modifier = Modifier.widthIn(min = (88 * scale).dp), minHeight = (40 * scale).dp)
    }
}

@Composable
private fun UnknownOutcomeScreen(
    state: CaptureState.UnknownOutcome,
    onClose: () -> Unit,
) {
    val scale = rememberWatchScale()
    val (primaryLine, secondaryLine) = formatUnknownOutcomeLines(state)
    WearScrollableColumn(horizontalPadding = (27 * scale).dp, verticalPadding = (28 * scale).dp, spacing = (7 * scale).dp) {
        Text("Outcome unknown", fontSize = (18 * scale).sp, fontWeight = FontWeight.Medium, color = WearPalette.Warning, textAlign = TextAlign.Center)
        Text(
            text = primaryLine,
            fontSize = (15 * scale).sp,
            color = WearPalette.TextPrimary,
            textAlign = TextAlign.Center,
        )
        Text(
            text = secondaryLine,
            fontSize = (13 * scale).sp,
            color = WearPalette.TextSecondary,
            textAlign = TextAlign.Center,
        )
        Spacer(Modifier.height((8 * scale).dp))
        WearPillButton("Close", onClose, modifier = Modifier.widthIn(min = (104 * scale).dp))
    }
}

@Composable
private fun DeclinedScreen(
    state: CaptureState.Declined,
    onClose: () -> Unit,
) {
    val scale = rememberWatchScale()
    WearScrollableColumn(horizontalPadding = (27 * scale).dp, verticalPadding = (26 * scale).dp, spacing = (7 * scale).dp) {
        Box(
            modifier = Modifier.size((44 * scale).dp).background(WearPalette.Surface, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Icon(Icons.Filled.Close, contentDescription = "Action declined", tint = WearPalette.Error, modifier = Modifier.size((24 * scale).dp))
        }
        Text("Action declined", fontSize = (18 * scale).sp, fontWeight = FontWeight.Medium, color = WearPalette.TextPrimary, textAlign = TextAlign.Center)
        Text(
            text = "${state.providerName} · ${state.actionLabel.ifBlank { "Action not completed" }}",
            fontSize = (13 * scale).sp,
            color = WearPalette.TextSecondary,
            textAlign = TextAlign.Center,
        )
        state.completedSummary?.let { summary ->
            Text(
                text = summary,
                fontSize = (12 * scale).sp,
                color = WearPalette.Success,
                textAlign = TextAlign.Center,
            )
        }
        Spacer(Modifier.height((10 * scale).dp))
        WearPillButton("Close", onClose, modifier = Modifier.widthIn(min = (104 * scale).dp))
    }
}

@Composable
private fun NoIntegrationsScreen(state: CaptureState.NoIntegrations, onClose: () -> Unit) {
    val scale = rememberWatchScale()
    WearScrollableColumn(horizontalPadding = (27 * scale).dp, verticalPadding = (28 * scale).dp, spacing = (7 * scale).dp) {
        Box(
            modifier = Modifier.size((42 * scale).dp).background(WearPalette.Surface, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Icon(WearIcons.Link, contentDescription = "Integrations", tint = WearPalette.Warning, modifier = Modifier.size((22 * scale).dp))
        }
        Text("No integrations", fontSize = (18 * scale).sp, fontWeight = FontWeight.Medium, color = WearPalette.TextPrimary, textAlign = TextAlign.Center)
        Text(
            text = formatNoIntegrationsSubtitle(state.displaySummary),
            fontSize = (13 * scale).sp,
            color = WearPalette.TextSecondary,
            textAlign = TextAlign.Center,
        )
        Spacer(Modifier.height((12 * scale).dp))
        WearPillButton("Close", onClose, modifier = Modifier.widthIn(min = (104 * scale).dp))
    }
}

@Composable
private fun ErrorScreen(
    state: CaptureState.Error,
    onClose: () -> Unit,
    onRelink: () -> Unit,
    onVibrate: (LongArray) -> Unit,
) {
    LaunchedEffect(state.message) {
        onVibrate(longArrayOf(0, 40, 50, 40, 50, 40))
    }
    val scale = rememberWatchScale()
    WearScrollableColumn(horizontalPadding = (24 * scale).dp, verticalPadding = (22 * scale).dp, spacing = (8 * scale).dp) {
        Box(
            modifier = Modifier
                .size((44 * scale).dp)
                .background(WearPalette.Surface, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = Icons.Filled.Close,
                contentDescription = "Error",
                tint = WearPalette.Error,
                modifier = Modifier.size((24 * scale).dp),
            )
        }
        Text(
            text = state.message,
            fontSize = (19 * scale).sp,
            fontWeight = FontWeight.Medium,
            color = WearPalette.TextPrimary,
            textAlign = TextAlign.Center,
        )
        state.detail?.let {
            Text(
                text = it,
                fontSize = (13 * scale).sp,
                color = WearPalette.TextSecondary,
                textAlign = TextAlign.Center,
            )
        }
        Spacer(modifier = Modifier.height((4 * scale).dp))
        if (state.canRetryLink) {
            WearPillButton(
                text = "Link watch",
                onClick = onRelink,
                isPrimary = true,
            )
        } else {
            WearPillButton(
                text = "Close",
                onClick = onClose,
                modifier = Modifier.widthIn(min = (104 * scale).dp),
            )
        }
    }
}
