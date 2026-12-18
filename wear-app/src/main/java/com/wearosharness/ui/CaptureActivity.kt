package com.wearosharness.ui

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Bundle
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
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
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.focusable
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.rotary.onRotaryScrollEvent
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Language
import androidx.compose.material.icons.rounded.History
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.offset
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.CloudOff
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.scale
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import androidx.wear.compose.material.CircularProgressIndicator
import androidx.wear.compose.material.Icon
import androidx.wear.compose.material.MaterialTheme
import androidx.wear.compose.material.Text
import com.wearosharness.BuildConfig
import com.wearosharness.audio.AudioRecorder
import com.wearosharness.auth.KeystoreDeviceCredentialStore
import com.wearosharness.data.AppDatabase
import com.wearosharness.data.CaptureQueueManager
import com.wearosharness.data.UploadCaptureWorker
import com.wearosharness.network.WorkerApiClient
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.io.IOException

/**
 * Main Wear OS launcher activity handling first-run pairing, voice capture,
 * offline queueing, Google reconnect prompts, and Undo.
 */
class CaptureActivity : ComponentActivity() {

    private lateinit var controller: CaptureController
    private lateinit var audioRecorder: AudioRecorder
    private var activeRecordingPath: String? = null

    private val requestMicPermission = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) {
            beginAudioCapture()
        } else {
            controller.cancelRecording()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val credentialStore = KeystoreDeviceCredentialStore(applicationContext)
        val dao = AppDatabase.getInstance(applicationContext).pendingCaptureDao()
        val apiClient = WorkerApiClient(BuildConfig.WORKER_BASE_URL)
        val queueManager = CaptureQueueManager(
            credentialStore = credentialStore,
            dao = dao,
            apiClient = apiClient,
        )
        audioRecorder = AudioRecorder(applicationContext)

        controller = CaptureController(
            apiClient = apiClient,
            credentialStore = credentialStore,
            queueManager = queueManager,
            scope = lifecycleScope,
            isOnlineProvider = ::isNetworkValidated,
            enqueueBackgroundSync = { UploadCaptureWorker.enqueue(applicationContext) },
            autoStartPairingOnUnauthorized = true,
        )

        lifecycleScope.launch {
            val initial = controller.initialize()
            when (initial) {
                is CaptureState.LinkRequired -> controller.startPairingInBackground(initial.errorMessage)
                is CaptureState.Ready -> {
                    if (initial.pendingCount > 0 && isNetworkValidated()) {
                        UploadCaptureWorker.enqueue(applicationContext)
                    }
                    if (!initial.hasUnread) startOrRequestMicPermission()
                }
                else -> Unit
            }
        }

        setContent {
            WearHarnessTheme {
                val state by controller.state.collectAsState()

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

                CaptureScreenContent(
                    state = state,
                    onRequestNewCode = { controller.startPairingInBackground() },
                    onStartRecording = { startOrRequestMicPermission() },
                    onStopAndSendRecording = { stopAndSubmitRecording() },
                    onCancelRecording = { cancelActiveRecording() },
                    onUndo = { captureId ->
                        lifecycleScope.launch { controller.submitUndo(captureId) }
                    },
                    onApprove = { choice ->
                        lifecycleScope.launch { controller.submitApprovalDecision(choice) }
                    },
                    onRetryGoogle = {
                        lifecycleScope.launch { controller.retryAfterGoogleReconnect() }
                    },
                    onRelinkWatch = { controller.requestRelink() },
                    onClose = { finish() },
                    onAnswerBack = { controller.dismissAnswer() },
                    onHistory = { lifecycleScope.launch { controller.openHistory() } },
                    onHistoryBack = { controller.dismissHistory() },
                    onHistoryMore = { lifecycleScope.launch { controller.openHistory(true) } },
                    onConversation = { id -> lifecycleScope.launch { controller.openConversation(id) } },
                    onVibrate = ::vibratePattern,
                )
            }
        }
    }

    override fun onDestroy() {
        if (isFinishing) {
            audioRecorder.cancel()
        }
        super.onDestroy()
    }

    private fun startOrRequestMicPermission() {
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.RECORD_AUDIO,
        ) == PackageManager.PERMISSION_GRANTED

        if (granted) {
            beginAudioCapture()
        } else {
            requestMicPermission.launch(Manifest.permission.RECORD_AUDIO)
        }
    }

    private fun beginAudioCapture() {
        val recording = controller.beginRecording() ?: return
        try {
            val file = audioRecorder.start(recording.clientCaptureId) {
                runOnUiThread { stopAndSubmitRecording() }
            }
            activeRecordingPath = file.absolutePath
            vibratePattern(longArrayOf(0, 35))
            lifecycleScope.launch {
                var elapsed = 0
                while ((controller.state.value as? CaptureState.Recording)?.clientCaptureId == recording.clientCaptureId) {
                    delay(1_000)
                    if ((controller.state.value as? CaptureState.Recording)?.clientCaptureId == recording.clientCaptureId) {
                        controller.updateRecordingElapsed(++elapsed)
                    }
                }
            }
        } catch (_: IOException) {
            activeRecordingPath = null
            controller.cancelRecording()
        }
    }

    private fun stopAndSubmitRecording() {
        val current = controller.state.value as? CaptureState.Recording ?: return
        val file = audioRecorder.stop()
        val path = file?.absolutePath ?: activeRecordingPath
        activeRecordingPath = null
        if (path == null) {
            controller.cancelRecording()
            return
        }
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
        val vibrator: Vibrator? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val vm = getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
            vm?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }
        vibrator?.vibrate(VibrationEffect.createWaveform(timings, -1))
    }
}

@Composable
private fun CaptureScreenContent(
    state: CaptureState,
    onRequestNewCode: () -> Unit,
    onStartRecording: () -> Unit,
    onStopAndSendRecording: () -> Unit,
    onCancelRecording: () -> Unit,
    onUndo: (String) -> Unit,
    onApprove: (String) -> Unit,
    onRetryGoogle: () -> Unit,
    onRelinkWatch: () -> Unit,
    onClose: () -> Unit,
    onAnswerBack: () -> Unit,
    onHistory: () -> Unit,
    onHistoryBack: () -> Unit,
    onHistoryMore: () -> Unit,
    onConversation: (String) -> Unit,
    onVibrate: (LongArray) -> Unit,
) {
    when (state) {
        is CaptureState.LinkRequired -> LinkWatchScreen(
            state = state,
            onRequestNewCode = onRequestNewCode,
        )

        is CaptureState.Ready -> ReadyScreen(
            state = state,
            onStartRecording = onStartRecording,
            onRelinkWatch = onRelinkWatch,
            onHistory = onHistory,
        )

        is CaptureState.HistoryLoading -> { BackHandler(onBack = onHistoryBack); ProgressScreen("Loading") }
        is CaptureState.HistoryList -> HistoryScreen(state, onHistoryBack, onStartRecording, onConversation, onHistoryMore)
        is CaptureState.HistoryUnavailable -> HistoryMessage("History unavailable", "Try again",
            { state.conversationId?.let(onConversation) ?: onHistory() },
            if (state.conversationId != null) onHistory else onHistoryBack)
        is CaptureState.ConversationUnavailable -> HistoryMessage("Conversation unavailable", "Back to list", onHistory, onHistory)

        is CaptureState.Recording -> RecordingScreen(
            state = state,
            onStopAndSend = onStopAndSendRecording,
            onCancel = onCancelRecording,
        )

        is CaptureState.Uploading -> ProgressScreen(label = "Working")

        is CaptureState.Answer -> AnswerScreen(state, onAnswerBack, onStartRecording, { onUndo(state.captureId) }, onVibrate)

        is CaptureState.Confirmed -> ConfirmedScreen(
            state = state,
            onUndo = { onUndo(state.captureId) },
            onAutoFinish = onClose,
            onVibrate = onVibrate,
        )

        is CaptureState.Undoing -> ProgressScreen(label = "Undoing")

        is CaptureState.Undone -> UndoneScreen(onAutoFinish = onClose)

        is CaptureState.ApprovalRequired -> ApprovalRequiredScreen(
            state = state,
            onApprove = onApprove,
        )

        is CaptureState.QueuedOffline -> QueuedOfflineScreen(
            onAutoFinish = onClose,
            onVibrate = onVibrate,
        )

        is CaptureState.ReconnectGoogle -> ReconnectGoogleScreen(
            state = state,
            onRetry = onRetryGoogle,
            onRelink = onRelinkWatch,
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
    onRelinkWatch: () -> Unit,
    onHistory: () -> Unit,
) {
    val scale = rememberWatchScale()
    WearScrollableColumn(
        horizontalPadding = (20 * scale).dp,
        verticalPadding = (18 * scale).dp,
        spacing = (8 * scale).dp,
    ) {
        WearCircleButton(
            icon = Icons.Rounded.Mic,
            contentDescription = "Tap to speak",
            onClick = onStartRecording,
            size = (68 * scale).dp,
            iconSize = (30 * scale).dp,
            backgroundColor = WearPalette.Primary,
            tint = WearPalette.OnPrimary,
        )
        Text(
            text = "Tap to speak",
            style = MaterialTheme.typography.body1,
            color = WearPalette.TextPrimary,
            fontWeight = FontWeight.Medium,
            textAlign = TextAlign.Center,
        )
        if (state.pendingCount > 0) {
            Text(
                text = "${state.pendingCount} queued offline",
                style = MaterialTheme.typography.caption2,
                color = WearPalette.Warning,
                textAlign = TextAlign.Center,
            )
        }
        Row(
            horizontalArrangement = Arrangement.spacedBy((10 * scale).dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            WearCircleButton(
                icon = Icons.Rounded.History,
                contentDescription = if (state.hasUnread) "History, unread answers" else "History",
                onClick = onHistory,
                size = (44 * scale).dp,
                backgroundColor = WearPalette.Surface,
                tint = WearPalette.TextPrimary,
                showUnreadDot = state.hasUnread,
            )
            WearPillButton(
                text = "Relink",
                onClick = onRelinkWatch,
            )
        }
    }
}

@Composable
private fun RecordingScreen(
    state: CaptureState.Recording,
    onStopAndSend: () -> Unit,
    onCancel: () -> Unit,
) {
    val scale = rememberWatchScale()
    val transition = rememberInfiniteTransition(label = "mic_pulse")
    val pulse by transition.animateFloat(
        initialValue = 0.92f,
        targetValue = 1.10f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 700),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "mic_scale",
    )
    val mins = state.elapsedSeconds / 60
    val secs = state.elapsedSeconds % 60
    val formattedElapsed = "%d:%02d".format(mins, secs)

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(WearPalette.Background)
            .clickable(onClick = onStopAndSend)
            .padding((18 * scale).dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy((7 * scale).dp),
        ) {
            if (state.isFollowUp) {
                Text(
                    text = "Follow-up",
                    style = MaterialTheme.typography.caption1,
                    color = WearPalette.Primary,
                    fontWeight = FontWeight.Medium,
                )
            }
            Box(
                modifier = Modifier
                    .size((60 * scale).dp)
                    .scale(pulse)
                    .background(WearPalette.Recording, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = Icons.Rounded.Mic,
                    contentDescription = "Recording",
                    tint = WearPalette.TextPrimary,
                    modifier = Modifier.size((28 * scale).dp),
                )
            }
            Text(
                text = formattedElapsed,
                style = MaterialTheme.typography.caption1,
                color = WearPalette.TextSecondary,
            )
            Text(
                text = "Tap to send",
                style = MaterialTheme.typography.body2,
                color = WearPalette.TextPrimary,
                fontWeight = FontWeight.Medium,
            )
            WearPillButton(
                text = "Cancel",
                onClick = onCancel,
            )
        }
    }
}

@Composable
private fun AnswerScreen(
    state: CaptureState.Answer, onBack: () -> Unit, onMic: () -> Unit,
    onUndo: () -> Unit, onVibrate: (LongArray) -> Unit,
) {
    BackHandler(onBack = onBack)
    val scale = rememberWatchScale()
    val scroll = androidx.compose.runtime.key(state.clientCaptureId) { rememberScrollState() }
    val scope = rememberCoroutineScope()
    val focus = remember { FocusRequester() }
    LaunchedEffect(state.clientCaptureId) { onVibrate(longArrayOf(0, 35)); focus.requestFocus() }
    Box(Modifier.fillMaxSize().background(WearPalette.Background)) {
        WearCircleButton(
            icon = Icons.AutoMirrored.Rounded.ArrowBack,
            contentDescription = "Back",
            onClick = onBack,
            size = (42 * scale).dp,
            backgroundColor = WearPalette.SurfaceAlt,
            modifier = Modifier.align(Alignment.TopCenter).padding(top = (8 * scale).dp),
        )
        if (state.searchUsed) Row(Modifier.align(Alignment.TopCenter).padding(start = (100 * scale).dp, top = (18 * scale).dp),
            verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Rounded.Language, contentDescription = "Web search used", modifier = Modifier.size(18.dp), tint = WearPalette.Primary)
            state.searchSourceCount?.let { Text(" $it", color = WearPalette.Primary, fontSize = 12.sp) }
        }
        Column(Modifier.fillMaxSize().padding(start = (26 * scale).dp, end = (26 * scale).dp, top = (54 * scale).dp, bottom = (64 * scale).dp)
            .focusRequester(focus).onRotaryScrollEvent { event ->
                scope.launch { scroll.scrollBy(event.verticalScrollPixels) }; true
            }.focusable().verticalScroll(scroll),
            horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
            if (state.fromHistory && state.historyTurns.isNotEmpty()) {
                state.historyTurns.forEachIndexed { index, turn ->
                    Text(turn.question, color = WearPalette.Primary, fontSize = (14 * scale).sp, modifier = Modifier.fillMaxWidth())
                    if (!turn.answer.isNullOrBlank()) Text(turn.answer, color = WearPalette.TextPrimary, fontSize = (16 * scale).sp, modifier = Modifier.fillMaxWidth())
                    if (turn.actions.isNotEmpty()) Text("✓ " + turn.actions.joinToString { it.title }, color = WearPalette.Success, fontSize = (13 * scale).sp)
                    if (turn.searchUsed && index > 0) Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Rounded.Language, contentDescription = "Web search used", modifier = Modifier.size(14.dp), tint = WearPalette.Primary)
                        turn.searchSourceCount?.let { Text(" $it", color = WearPalette.Primary, fontSize = 12.sp) }
                    }
                    Spacer(Modifier.height(12.dp))
                }
            } else {
                Text(state.text, color = WearPalette.TextPrimary, fontSize = ((if (state.text.length < 100) 19 else 16) * scale).sp,
                    textAlign = if (state.text.length < 100) TextAlign.Center else TextAlign.Start,
                    modifier = Modifier.fillMaxWidth())
                state.actionSummary?.let { Text("✓ $it", color = WearPalette.Success, textAlign = TextAlign.Center, modifier = Modifier.padding(top = 6.dp)) }
            }
            if (state.canUndo) {
                Spacer(Modifier.height(8.dp))
                WearPillButton(text = "Undo", onClick = onUndo)
            }
        }
        if (scroll.maxValue > 0) Box(Modifier.align(Alignment.CenterEnd).padding(end = 12.dp)
            .offset(y = ((scroll.value.toFloat() / scroll.maxValue - 0.5f) * 60).dp)
            .size(width = 3.dp, height = 20.dp).background(WearPalette.TextSecondary, CircleShape))
        WearCircleButton(
            icon = Icons.Rounded.Mic,
            contentDescription = "Follow-up",
            onClick = onMic,
            size = (52 * scale).dp,
            iconSize = (24 * scale).dp,
            backgroundColor = WearPalette.Primary,
            tint = WearPalette.OnPrimary,
            modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = (8 * scale).dp),
        )
    }
}

@Composable
private fun HistoryMessage(message: String, action: String, onAction: () -> Unit, onBack: () -> Unit) {
    BackHandler(onBack = onBack)
    val scale = rememberWatchScale()
    Box(Modifier.fillMaxSize().background(WearPalette.Background)) {
        WearScrollableColumn(horizontalPadding = (24 * scale).dp, verticalPadding = (52 * scale).dp, spacing = (10 * scale).dp) {
            Text(message, color = WearPalette.TextPrimary, textAlign = TextAlign.Center, style = MaterialTheme.typography.body1)
            WearPillButton(text = action, onClick = onAction, isPrimary = true)
        }
        WearCircleButton(
            icon = Icons.AutoMirrored.Rounded.ArrowBack,
            contentDescription = "Back",
            onClick = onBack,
            size = (40 * scale).dp,
            backgroundColor = WearPalette.SurfaceAlt,
            modifier = Modifier.align(Alignment.TopCenter).padding(top = (8 * scale).dp),
        )
    }
}

@Composable
private fun HistoryScreen(state: CaptureState.HistoryList, onBack: () -> Unit, onSpeak: () -> Unit,
                          onConversation: (String) -> Unit, onMore: () -> Unit) {
    BackHandler(onBack = onBack)
    if (state.conversations.isEmpty() && state.nextCursor == null) {
        HistoryMessage("No conversations yet", "Speak", onSpeak, onBack)
        return
    }
    val scale = rememberWatchScale()
    val scroll = rememberScrollState()
    val scope = rememberCoroutineScope()
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    Box(Modifier.fillMaxSize().background(WearPalette.Background)) {
        Column(Modifier.fillMaxSize().padding(start = (22 * scale).dp, end = (22 * scale).dp, top = (52 * scale).dp, bottom = (16 * scale).dp)
            .focusRequester(focus).onRotaryScrollEvent { scope.launch { scroll.scrollBy(it.verticalScrollPixels) }; true }
            .focusable().verticalScroll(scroll), verticalArrangement = Arrangement.spacedBy(6.dp),
            horizontalAlignment = Alignment.CenterHorizontally) {
            state.conversations.forEach { item ->
                Row(Modifier.fillMaxWidth().background(WearPalette.Surface, RoundedCornerShape(16.dp))
                    .clickable { onConversation(item.id) }.padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(item.title, color = WearPalette.TextPrimary, fontSize = (14 * scale).sp, maxLines = 2)
                        Text(formatHistoryDate(item.updatedAt), color = WearPalette.TextMuted, fontSize = (11 * scale).sp)
                    }
                    if (item.id in state.unreadConversationIds) Box(Modifier.padding(end = 4.dp).size(8.dp).background(WearPalette.UnreadDot, CircleShape).semantics { contentDescription = "Unread answer" })
                    Icon(Icons.Rounded.ChevronRight, contentDescription = "Open conversation", tint = WearPalette.TextPrimary)
                }
            }
            if (state.nextCursor != null) WearPillButton(
                text = if (state.loadingMore) "Loading..." else if (state.pageError) "Try again" else "More",
                onClick = onMore,
                enabled = !state.loadingMore,
            )
        }
        WearCircleButton(
            icon = Icons.AutoMirrored.Rounded.ArrowBack,
            contentDescription = "Back",
            onClick = onBack,
            size = (40 * scale).dp,
            backgroundColor = WearPalette.SurfaceAlt,
            modifier = Modifier.align(Alignment.TopCenter).padding(top = (8 * scale).dp),
        )
    }
}

private fun formatHistoryDate(value: String): String = try {
    val date = java.time.OffsetDateTime.parse(value).atZoneSameInstant(java.time.ZoneId.systemDefault())
    val today = java.time.LocalDate.now()
    if (date.toLocalDate() == today) date.format(java.time.format.DateTimeFormatter.ofPattern("h:mm a"))
    else date.format(java.time.format.DateTimeFormatter.ofPattern("MMM d"))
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
            verticalArrangement = Arrangement.spacedBy((10 * scale).dp),
        ) {
            CircularProgressIndicator(
                modifier = Modifier.size((36 * scale).dp),
                indicatorColor = WearPalette.Primary,
                trackColor = WearPalette.Surface,
                strokeWidth = 3.dp,
            )
            Text(
                text = label,
                style = MaterialTheme.typography.body2,
                color = WearPalette.TextPrimary,
                fontWeight = FontWeight.Medium,
            )
        }
    }
}

@Composable
private fun ConfirmedScreen(
    state: CaptureState.Confirmed,
    onUndo: () -> Unit,
    onAutoFinish: () -> Unit,
    onVibrate: (LongArray) -> Unit,
) {
    LaunchedEffect(state.captureId) {
        onVibrate(longArrayOf(0, 35, 60, 35))
        delay(4_000L)
        onAutoFinish()
    }
    val scale = rememberWatchScale()
    WearScrollableColumn(horizontalPadding = (22 * scale).dp, verticalPadding = (18 * scale).dp, spacing = (6 * scale).dp) {
        Box(
            modifier = Modifier
                .size((36 * scale).dp)
                .background(WearPalette.SuccessSurface, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = Icons.Rounded.Check,
                contentDescription = "Confirmed",
                tint = WearPalette.Success,
                modifier = Modifier.size((22 * scale).dp),
            )
        }
        Text(
            text = state.displaySummary,
            style = MaterialTheme.typography.title3,
            color = WearPalette.TextPrimary,
            textAlign = TextAlign.Center,
        )
        if (state.displaySubtitle.isNotBlank()) {
            Text(
                text = state.displaySubtitle,
                style = MaterialTheme.typography.caption1,
                color = WearPalette.TextSecondary,
                textAlign = TextAlign.Center,
            )
        }
        Spacer(modifier = Modifier.height(2.dp))
        WearPillButton(
            text = "Undo",
            onClick = onUndo,
        )
    }
}

@Composable
private fun UndoneScreen(onAutoFinish: () -> Unit) {
    LaunchedEffect(Unit) {
        delay(1_200L)
        onAutoFinish()
    }
    val scale = rememberWatchScale()
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(WearPalette.Background),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy((8 * scale).dp),
        ) {
            Box(
                modifier = Modifier
                    .size((36 * scale).dp)
                    .background(WearPalette.SuccessSurface, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = Icons.Rounded.Check,
                    contentDescription = "Undone",
                    tint = WearPalette.Success,
                    modifier = Modifier.size((22 * scale).dp),
                )
            }
            Text(
                text = "Undone",
                style = MaterialTheme.typography.title3,
                color = WearPalette.TextPrimary,
            )
        }
    }
}

@Composable
private fun QueuedOfflineScreen(
    onAutoFinish: () -> Unit,
    onVibrate: (LongArray) -> Unit,
) {
    LaunchedEffect(Unit) {
        onVibrate(longArrayOf(0, 45))
        delay(2_000L)
        onAutoFinish()
    }
    val scale = rememberWatchScale()
    WearScrollableColumn(horizontalPadding = (22 * scale).dp, verticalPadding = (18 * scale).dp, spacing = (6 * scale).dp) {
        Icon(
            imageVector = Icons.Rounded.CloudOff,
            contentDescription = "Saved offline",
            tint = WearPalette.Warning,
            modifier = Modifier.size((28 * scale).dp),
        )
        Text(
            text = "Saved offline",
            style = MaterialTheme.typography.title3,
            color = WearPalette.TextPrimary,
            textAlign = TextAlign.Center,
        )
        Text(
            text = "Will send when connected",
            style = MaterialTheme.typography.caption2,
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
    WearScrollableColumn(horizontalPadding = (22 * scale).dp, verticalPadding = (20 * scale).dp, spacing = (8 * scale).dp) {
        Icon(
            imageVector = Icons.Rounded.WarningAmber,
            contentDescription = "Approval needed",
            tint = WearPalette.Warning,
            modifier = Modifier.size((24 * scale).dp),
        )
        Text(
            text = state.approval.message.ifBlank { state.approval.question },
            style = MaterialTheme.typography.body2,
            color = WearPalette.TextPrimary,
            textAlign = TextAlign.Center,
        )
        if (state.approval.allowOnce) {
            WearPillButton(
                text = "Allow once",
                onClick = { onApprove("allow_once") },
                isPrimary = true,
                modifier = Modifier.fillMaxWidth(0.85f),
            )
        }
        WearPillButton(
            text = "Deny",
            onClick = { onApprove("deny") },
            modifier = Modifier.fillMaxWidth(0.85f),
        )
    }
}

@Composable
private fun ReconnectGoogleScreen(
    state: CaptureState.ReconnectGoogle,
    onRetry: () -> Unit,
    onRelink: () -> Unit,
) {
    val scale = rememberWatchScale()
    WearScrollableColumn(horizontalPadding = (20 * scale).dp, verticalPadding = (20 * scale).dp, spacing = (7 * scale).dp) {
        Icon(
            imageVector = Icons.Rounded.WarningAmber,
            contentDescription = "Reconnect Google",
            tint = WearPalette.Warning,
            modifier = Modifier.size((26 * scale).dp),
        )
        Text(
            text = "Reconnect Google",
            style = MaterialTheme.typography.title3,
            color = WearPalette.TextPrimary,
            textAlign = TextAlign.Center,
        )
        Text(
            text = "Open ${state.setupUrl} in browser",
            style = MaterialTheme.typography.caption2,
            color = WearPalette.Primary,
            textAlign = TextAlign.Center,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            WearPillButton(
                text = "Retry",
                onClick = onRetry,
                isPrimary = true,
            )
            WearPillButton(
                text = "Relink",
                onClick = onRelink,
            )
        }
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
    WearScrollableColumn(horizontalPadding = (22 * scale).dp, verticalPadding = (20 * scale).dp, spacing = (8 * scale).dp) {
        Icon(
            imageVector = Icons.Rounded.ErrorOutline,
            contentDescription = "Error",
            tint = WearPalette.Error,
            modifier = Modifier.size((28 * scale).dp),
        )
        Text(
            text = state.message,
            style = MaterialTheme.typography.body2,
            color = WearPalette.TextPrimary,
            textAlign = TextAlign.Center,
        )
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
            )
        }
    }
}
