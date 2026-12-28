package com.wearosharness.ui

import com.wearosharness.auth.DeviceCredentialStore
import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.CaptureQueueManager
import com.wearosharness.data.QueueSyncOutcome
import com.wearosharness.data.QueueSyncState
import com.wearosharness.data.UnreadAnswerEntity
import com.wearosharness.network.ApprovalDecisionHeader
import com.wearosharness.network.ApprovalPromptDto
import com.wearosharness.network.CaptureApiOutcome
import com.wearosharness.network.CaptureStreamEventDto
import com.wearosharness.network.StopCaptureOutcome
import com.wearosharness.network.WorkerApiClient
import com.wearosharness.network.ConversationTurn
import okhttp3.Call
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.io.File
import java.time.OffsetDateTime
import java.time.ZoneId
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

/**
 * Pure coroutine state machine coordinating watch pairing, foreground capture,
 * approval replay, auth revocation relinking, and Google reconnect prompts.
 */
class CaptureController(
    private val apiClient: WorkerApiClient,
    private val credentialStore: DeviceCredentialStore,
    private val queueManager: CaptureQueueManager,
    private val scope: CoroutineScope,
    private val deviceLabel: String = WorkerApiClient.DEFAULT_DEVICE_LABEL,
    private val nowIsoProvider: () -> String = { OffsetDateTime.now().toString() },
    private val timezoneProvider: () -> String = { ZoneId.systemDefault().id },
    private val uuidProvider: () -> String = { UUID.randomUUID().toString() },
    private val isOnlineProvider: () -> Boolean = { true },
    private val enqueueBackgroundSync: () -> Unit = {},
    private val readAudioBytes: (String) -> ByteArray? = { path ->
        File(path).takeIf { it.exists() && it.isFile }?.readBytes()
    },
    private val deleteAudioFile: (String) -> Unit = { path ->
        File(path).delete()
    },
    private val delayProvider: suspend (Long) -> Unit = { millis -> delay(millis) },
    private val autoStartPairingOnUnauthorized: Boolean = false,
    private val monotonicMillisProvider: () -> Long = { System.nanoTime() / 1_000_000L },
    private val stopPollDelaysMs: List<Long> = DEFAULT_STOP_POLL_DELAYS_MS,
) {
    private val _state = MutableStateFlow<CaptureState>(
        CaptureState.LinkRequired(setupUrl = apiClient.setupPageUrl),
    )
    val state: StateFlow<CaptureState> = _state.asStateFlow()

    private var pairingJob: Job? = null
    private var previousAnswer: CaptureState.Answer? = null
    private var previousConfirmed: CaptureState.Confirmed? = null
    private var recordingStartedAtMs: Long? = null
    private data class RetryCapture(
        val id: String,
        val path: String,
        val mime: String,
        val recordedAt: String,
        val timezone: String,
        val previousClientCaptureId: String?,
        val connectionId: String? = null,
    )
    private var reconnectCapture: RetryCapture? = null
    private var reconnectSyncConnectionId: String? = null
    private var reconnectSyncClientCaptureId: String? = null
    private var interactiveResumeGeneration = 0
    private var queueSyncGeneration = 0
    private val streamGeneration = AtomicLong(0L)
    private val activeCallLock = Any()
    private var activeStreamingCall: Call? = null
    private var activeStreamingCaptureId: String? = null
    private var activeStreamingGeneration: Long? = null
    private var activeStreamingAudioPath: String? = null
    private var activeStreamingMimeType: String? = null
    private var activeStreamingRecordedAtIso: String? = null
    private var activeStreamingTimezone: String? = null
    private var activeStopCaptureId: String? = null
    private var activeStopGeneration: Long? = null
    private var activeManualSyncGeneration: Int? = null
    private var unreadAnswers: List<UnreadAnswerEntity> = emptyList()
    private var lastPendingCount = 0
    private var lastStopPendingCount = 0
    private var lastPausedAuthCount = 0
    private val history = CaptureHistory(
        apiClient, credentialStore, queueManager, _state,
        setUnread = { unreadAnswers = it },
        onUnauthorized = { historyUnauthorized(it) },
    )

    suspend fun initialize(resumeInteractive: Boolean = true): CaptureState {
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            transitionToLinkRequired(
                errorMessage = if (credentialStore.isAuthPaused()) {
                    "Watch link was revoked. Link again."
                } else {
                    null
                },
            )
            return _state.value
        }

        val pendingCount = queueManager.pendingCountForActiveUser()
        val stopPending = queueManager.stopPendingForUser(credential.userId)
        val pausedAuth = validPausedAuthForUser(credential.userId)
        lastPendingCount = pendingCount
        lastStopPendingCount = stopPending.size
        lastPausedAuthCount = pausedAuth.size
        unreadAnswers = queueManager.unreadForUser(credential.userId)
        _state.value = CaptureState.Ready(
            deviceLabel = credential.label.ifBlank { deviceLabel },
            userId = credential.userId,
            pendingCount = pendingCount,
            hasUnread = unreadAnswers.isNotEmpty(),
            pausedAuthCount = lastPausedAuthCount,
        )
        // WorkManager waits for connectivity; schedule even when launch is offline.
        if (pendingCount > 0 || stopPending.isNotEmpty()) enqueueBackgroundSync()
        if (resumeInteractive) {
            val blockedByApproval = resumeInteractiveQueue(credential)
            if (!blockedByApproval && _state.value is CaptureState.Ready && pausedAuth.isNotEmpty()) {
                showPausedReconnect(pausedAuth.first())
            }
        }
        return _state.value
    }

    private suspend fun validPausedAuthForUser(userId: String): List<com.wearosharness.data.PendingCaptureEntity> {
        val result = mutableListOf<com.wearosharness.data.PendingCaptureEntity>()
        for (item in queueManager.pausedAuthForUser(userId)) {
            val bytes = readAudioBytes(item.audioFilePath)
            if (bytes == null || bytes.isEmpty()) {
                queueManager.markPermanentFailure(item.clientCaptureId, item.audioFilePath, "Missing audio file")
                continue
            }
            result.add(item)
        }
        return result
    }

    private fun showPausedReconnect(item: com.wearosharness.data.PendingCaptureEntity): CaptureState {
        reconnectSyncConnectionId = null
        reconnectSyncClientCaptureId = null
        reconnectCapture = RetryCapture(
            id = item.clientCaptureId,
            path = item.audioFilePath,
            mime = item.mimeType,
            recordedAt = item.recordedAtIso,
            timezone = item.timezone,
            previousClientCaptureId = item.previousClientCaptureId,
            connectionId = item.connectionId,
        )
        val summary = item.lastError?.takeIf { it.isNotBlank() } ?: "Reconnect integration"
        _state.value = CaptureState.ReconnectIntegration(
            setupUrl = apiClient.setupPageUrl,
            providerName = item.connectionName?.takeIf { it.isNotBlank() } ?: "integration",
            displaySummary = summary,
            retryClientCaptureId = item.clientCaptureId,
            connectionId = item.connectionId,
        )
        return _state.value
    }

    fun dismissReconnect() {
        cancelActiveStreamingCall()
        streamGeneration.incrementAndGet()
        activeStopCaptureId = null
        activeStopGeneration = null
        interactiveResumeGeneration++
        queueSyncGeneration++
        reconnectCapture = null
        previousConfirmed = null
        reconnectSyncConnectionId = null
        reconnectSyncClientCaptureId = null
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            transitionToLinkRequired()
        } else {
            _state.value = CaptureState.Ready(
                deviceLabel = credential.label.ifBlank { deviceLabel },
                userId = credential.userId,
                pendingCount = lastPendingCount,
                hasUnread = unreadAnswers.isNotEmpty(),
                pausedAuthCount = lastPausedAuthCount,
            )
        }
    }

    suspend fun openNextPausedReconnect(): CaptureState {
        cancelActiveStreamingCall()
        streamGeneration.incrementAndGet()
        activeStopCaptureId = null
        activeStopGeneration = null
        interactiveResumeGeneration++
        queueSyncGeneration++
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            transitionToLinkRequired()
            return _state.value
        }
        val paused = validPausedAuthForUser(credential.userId)
        lastPausedAuthCount = paused.size
        return paused.firstOrNull()?.let(::showPausedReconnect) ?: _state.value.also {
            _state.value = CaptureState.Ready(
                deviceLabel = credential.label.ifBlank { deviceLabel },
                userId = credential.userId,
                pendingCount = lastPendingCount,
                hasUnread = unreadAnswers.isNotEmpty(),
                pausedAuthCount = 0,
            )
        }
    }

    fun startPairingInBackground(errorMessage: String? = null) {
        pairingJob?.cancel()
        transitionToLinkRequired(errorMessage = errorMessage)
        pairingJob = scope.launch {
            executePairingSession()
        }
    }

    suspend fun executePairingSession(): CaptureState = PairingSession(
        apiClient, deviceLabel, nowIsoProvider, delayProvider, _state,
    ) { credential ->
        queueManager.onRelinked(credential)
        unreadAnswers = queueManager.unreadForUser(credential.userId)
        val pendingCount = queueManager.pendingCountForActiveUser()
        lastPendingCount = pendingCount
        if (pendingCount > 0) enqueueBackgroundSync()
        CaptureState.Ready(
            deviceLabel = credential.label,
            userId = credential.userId,
            pendingCount = pendingCount,
            hasUnread = unreadAnswers.isNotEmpty(),
        ).also { _state.value = it }
    }.run()

    fun beginRecording(isCalibrating: Boolean = false, fresh: Boolean = false): CaptureState.Recording? {
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            startPairingInBackground(errorMessage = "Link watch to record")
            return null
        }

        history.invalidate()
        cancelActiveStreamingCall()
        streamGeneration.incrementAndGet()
        activeStopCaptureId = null
        activeStopGeneration = null
        interactiveResumeGeneration++
        queueSyncGeneration++
        if (fresh) {
            previousAnswer = null
            previousConfirmed = null
            reconnectCapture = null
            reconnectSyncConnectionId = null
            reconnectSyncClientCaptureId = null
        } else {
            previousAnswer = _state.value as? CaptureState.Answer
            previousConfirmed = _state.value as? CaptureState.Confirmed
        }
        val replyClientCaptureId = previousReplyClientCaptureId()
        val recording = CaptureState.Recording(
            clientCaptureId = uuidProvider(),
            recordedAtIso = nowIsoProvider(),
            timezone = timezoneProvider(),
            elapsedSeconds = 0,
            isFollowUp = replyClientCaptureId != null,
            isCalibrating = isCalibrating,
        )
        _state.value = recording
        recordingStartedAtMs = monotonicMillisProvider()
        return recording
    }

    fun shouldStopRecordingOnRelaunch(debounceMs: Long = RELAUNCH_STOP_DEBOUNCE_MS): Boolean {
        if (_state.value !is CaptureState.Recording) return false
        val startedAt = recordingStartedAtMs ?: return false
        return (monotonicMillisProvider() - startedAt) >= debounceMs
    }

    fun shouldStartRecordingOnHomeLaunch(): Boolean = when (_state.value) {
        is CaptureState.LinkRequired,
        is CaptureState.Recording,
        is CaptureState.Uploading,
        is CaptureState.StreamingAnswer,
        is CaptureState.Stopping,
        -> false
        else -> true
    }

    fun updateRecordingElapsed(seconds: Int) {
        val current = _state.value
        if (current is CaptureState.Recording) {
            _state.value = current.copy(elapsedSeconds = seconds)
        }
    }

    fun updateRecordingAutoSend(
        clientCaptureId: String,
        isCalibrating: Boolean,
        sendProgress: Float,
        cancelProgress: Float,
    ) {
        val current = _state.value
        if (current is CaptureState.Recording && current.clientCaptureId == clientCaptureId) {
            val clampedSend = sendProgress.coerceIn(0f, 1f)
            val clampedCancel = cancelProgress.coerceIn(0f, 1f)
            if (current.isCalibrating != isCalibrating ||
                current.sendProgress != clampedSend ||
                current.cancelProgress != clampedCancel
            ) {
                _state.value = current.copy(
                    isCalibrating = isCalibrating,
                    sendProgress = clampedSend,
                    cancelProgress = clampedCancel,
                )
            }
        }
    }

    fun cancelRecording(audioFilePath: String? = null) {
        cancelActiveStreamingCall()
        streamGeneration.incrementAndGet()
        activeStopCaptureId = null
        activeStopGeneration = null
        recordingStartedAtMs = null
        if (audioFilePath != null) {
            deleteAudioFile(audioFilePath)
        }
        previousAnswer?.let { _state.value = it; return }
        previousConfirmed?.let { _state.value = it; return }
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            transitionToLinkRequired()
        } else {
            _state.value = CaptureState.Ready(
                deviceLabel = credential.label.ifBlank { deviceLabel },
                userId = credential.userId,
                pendingCount = lastPendingCount,
                hasUnread = unreadAnswers.isNotEmpty(),
                pausedAuthCount = lastPausedAuthCount,
            )
        }
    }

    fun cancelStreamingCapture() {
        cancelActiveStreamingCall()
        streamGeneration.incrementAndGet()
        activeStopCaptureId = null
        activeStopGeneration = null
        previousAnswer = null
        previousConfirmed = null
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            transitionToLinkRequired()
        } else {
            _state.value = CaptureState.Ready(
                deviceLabel = credential.label.ifBlank { deviceLabel },
                userId = credential.userId,
                pendingCount = lastPendingCount,
                hasUnread = unreadAnswers.isNotEmpty(),
                pausedAuthCount = lastPausedAuthCount,
            )
        }
    }

    fun dismissStop() {
        cancelStreamingCapture()
    }

    suspend fun stopActiveCapture(): CaptureState {
        val current = _state.value
        val (clientCaptureId, transcript) = when (current) {
            is CaptureState.Uploading -> current.clientCaptureId to current.transcript
            is CaptureState.StreamingAnswer -> current.clientCaptureId to current.transcript
            else -> return current
        }
        if (activeStopCaptureId == clientCaptureId) {
            return current
        }
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            cancelActiveStreamingCall()
            transitionToLinkRequired(errorMessage = "Link watch to continue")
            return _state.value
        }

        val stopGen = streamGeneration.incrementAndGet()
        activeStopCaptureId = clientCaptureId
        activeStopGeneration = stopGen
        val callToCancel: Call?
        val audioPath: String?
        val mimeType: String
        val recordedAtIso: String
        val timezone: String
        synchronized(activeCallLock) {
            callToCancel = activeStreamingCall
            activeStreamingCall = null
            audioPath = activeStreamingAudioPath
            mimeType = activeStreamingMimeType ?: "audio/mp4"
            recordedAtIso = activeStreamingRecordedAtIso ?: nowIsoProvider()
            timezone = activeStreamingTimezone ?: timezoneProvider()
            activeStreamingCaptureId = null
            activeStreamingGeneration = null
            activeStreamingAudioPath = null
            activeStreamingMimeType = null
            activeStreamingRecordedAtIso = null
            activeStreamingTimezone = null
        }

        val cleanTranscript = transcript?.takeIf { it.isNotBlank() }
        // Immediately freeze late SSE events and show Stopping…
        _state.value = CaptureState.Stopping(
            clientCaptureId = clientCaptureId,
            transcript = cleanTranscript,
        )
        callToCancel?.cancel()

        // Persist stop intent BEFORE calling /v1/capture/stop and suppress audio/approval retries.
        queueManager.markStopPending(
            clientCaptureId = clientCaptureId,
            ownerUserId = credential.userId,
            audioFilePath = audioPath,
            mimeType = mimeType,
            recordedAtIso = recordedAtIso,
            timezone = timezone,
            transcript = cleanTranscript,
            lastError = "Stop pending",
        )
        if (isSameUser(credential)) {
            lastPendingCount = queueManager.pendingCountForActiveUser()
            lastStopPendingCount = queueManager.stopPendingForUser(credential.userId).size
        }

        if (!isOnlineProvider()) {
            enqueueBackgroundSync()
            if (isActiveStop(stopGen, clientCaptureId, credential)) {
                activeStopCaptureId = null
                activeStopGeneration = null
                _state.value = CaptureState.StopPending(
                    clientCaptureId = clientCaptureId,
                    transcript = cleanTranscript,
                )
            }
            return _state.value
        }

        var attempt = 0
        while (true) {
            val outcome = apiClient.stopCapture(credential.deviceToken, clientCaptureId)
            when (outcome) {
                is StopCaptureOutcome.Pending -> {
                    if (attempt < stopPollDelaysMs.size && isActiveStop(stopGen, clientCaptureId, credential)) {
                        delayProvider(stopPollDelaysMs[attempt++])
                        if (!isActiveStop(stopGen, clientCaptureId, credential)) {
                            return _state.value
                        }
                        continue
                    }
                    enqueueBackgroundSync()
                    if (isActiveStop(stopGen, clientCaptureId, credential)) {
                        activeStopCaptureId = null
                        activeStopGeneration = null
                        _state.value = CaptureState.StopPending(
                            clientCaptureId = clientCaptureId,
                            transcript = cleanTranscript,
                        )
                    }
                    return _state.value
                }

                is StopCaptureOutcome.RetryableError -> {
                    enqueueBackgroundSync()
                    if (isActiveStop(stopGen, clientCaptureId, credential)) {
                        activeStopCaptureId = null
                        activeStopGeneration = null
                        _state.value = CaptureState.StopPending(
                            clientCaptureId = clientCaptureId,
                            transcript = cleanTranscript,
                        )
                    }
                    return _state.value
                }

                is StopCaptureOutcome.Unauthorized -> {
                    queueManager.handleAuthFailureForUser(credential.userId)
                    if (isActiveStop(stopGen, clientCaptureId, credential)) {
                        activeStopCaptureId = null
                        activeStopGeneration = null
                        val msg = "Watch link revoked. Link again."
                        if (autoStartPairingOnUnauthorized) startPairingInBackground(errorMessage = msg)
                        else transitionToLinkRequired(errorMessage = msg)
                    }
                    return _state.value
                }

                is StopCaptureOutcome.NotFound -> {
                    queueManager.markUploaded(clientCaptureId, audioPath.orEmpty())
                    if (isSameUser(credential)) {
                        lastPendingCount = queueManager.pendingCountForActiveUser()
                        lastStopPendingCount = queueManager.stopPendingForUser(credential.userId).size
                    }
                    if (isActiveStop(stopGen, clientCaptureId, credential)) {
                        activeStopCaptureId = null
                        activeStopGeneration = null
                        _state.value = CaptureState.Stopped(
                            clientCaptureId = clientCaptureId,
                            transcript = cleanTranscript,
                        )
                    }
                    return _state.value
                }

                is StopCaptureOutcome.PermanentError -> {
                    queueManager.markPermanentFailure(clientCaptureId, audioPath.orEmpty(), outcome.message)
                    if (isSameUser(credential)) {
                        lastPendingCount = queueManager.pendingCountForActiveUser()
                        lastStopPendingCount = queueManager.stopPendingForUser(credential.userId).size
                    }
                    if (isActiveStop(stopGen, clientCaptureId, credential)) {
                        activeStopCaptureId = null
                        activeStopGeneration = null
                        _state.value = CaptureState.Error(
                            outcome.message,
                            detail = outcome.errorCode?.let { captureErrorDetail(it, null) },
                        )
                    }
                    return _state.value
                }

                is StopCaptureOutcome.Settled -> {
                    return handleSettledStopOutcome(
                        stopGen = stopGen,
                        clientCaptureId = clientCaptureId,
                        fallbackTranscript = cleanTranscript,
                        audioPath = audioPath.orEmpty(),
                        mimeType = mimeType,
                        recordedAtIso = recordedAtIso,
                        timezone = timezone,
                        credential = credential,
                        outcome = outcome.outcome,
                    )
                }
            }
        }
    }

    private suspend fun handleSettledStopOutcome(
        stopGen: Long,
        clientCaptureId: String,
        fallbackTranscript: String?,
        audioPath: String,
        mimeType: String,
        recordedAtIso: String,
        timezone: String,
        credential: StoredDeviceCredential,
        outcome: CaptureApiOutcome,
    ): CaptureState {
        if (outcome is CaptureApiOutcome.Success && outcome.response.outcome == "stopped") {
            val response = outcome.response
            queueManager.markUploaded(clientCaptureId, audioPath)
            if (isSameUser(credential)) {
                lastPendingCount = queueManager.pendingCountForActiveUser()
                lastStopPendingCount = queueManager.stopPendingForUser(credential.userId).size
            }
            if (!isActiveStop(stopGen, clientCaptureId, credential)) {
                return _state.value
            }
            activeStopCaptureId = null
            activeStopGeneration = null
            val resolvedTranscript = response.transcript.takeIf { it.isNotBlank() } ?: fallbackTranscript
            val actionSummary = formatStoppedActionSummary(
                actions = response.actions,
                mcpActions = response.mcpActions,
                confirmedActionCount = response.confirmedActionCount,
            )
            _state.value = CaptureState.Stopped(
                clientCaptureId = clientCaptureId,
                transcript = resolvedTranscript,
                conversationId = response.conversationId,
                actionSummary = actionSummary,
                confirmedActionCount = response.confirmedActionCount,
                actions = response.actions,
                mcpActions = response.mcpActions,
                isOutcomeUnknown = response.errorCode == "write_outcome_unknown",
                errorMessage = response.errorCode,
            )
            return _state.value
        }

        if (!isActiveStop(stopGen, clientCaptureId, credential)) {
            if (outcome is CaptureApiOutcome.Success) {
                val response = outcome.response
                when {
                    response.outcome == "unknown" || response.errorCode == "write_outcome_unknown" ->
                        queueManager.markUnknownOutcome(clientCaptureId, response.displaySummary)
                    response.outcome == "failed" ->
                        queueManager.markPermanentFailure(clientCaptureId, audioPath, response.displaySummary.ifBlank { "Integration error" })
                    else -> {
                        val conversationId = response.conversationId.takeIf { !response.answer.isNullOrBlank() }
                        queueManager.recordCompletedStopRace(credential.userId, clientCaptureId, conversationId, audioPath)
                    }
                }
            }
            return _state.value
        }

        activeStopCaptureId = null
        activeStopGeneration = null
        return handleCaptureOutcome(
            outcome = outcome,
            clientCaptureId = clientCaptureId,
            audioFilePath = audioPath,
            mimeType = mimeType,
            recordedAtIso = recordedAtIso,
            timezone = timezone,
            userId = credential.userId,
        ).also {
            if (isSameUser(credential)) {
                lastStopPendingCount = queueManager.stopPendingForUser(credential.userId).size
            }
        }
    }

    suspend fun openStoppedHistory() {
        val conversationId = (_state.value as? CaptureState.Stopped)?.conversationId
        if (!conversationId.isNullOrBlank()) {
            openConversation(conversationId)
        } else {
            openHistory()
        }
    }

    private fun isSameUser(credential: StoredDeviceCredential): Boolean {
        val currentCredential = credentialStore.getCredential()
        return !credentialStore.isAuthPaused() &&
            currentCredential != null &&
            currentCredential.userId == credential.userId
    }

    private fun isActiveStop(
        stopGen: Long,
        clientCaptureId: String,
        credential: StoredDeviceCredential,
    ): Boolean {
        if (stopGen != streamGeneration.get()) return false
        if (activeStopGeneration != stopGen || activeStopCaptureId != clientCaptureId) return false
        val currentCredential = credentialStore.getCredential()
        return !credentialStore.isAuthPaused() &&
            currentCredential != null &&
            currentCredential.userId == credential.userId &&
            currentCredential.deviceToken == credential.deviceToken
    }

    private fun registerStreamingCall(generation: Long, call: Call) {
        val shouldCancel = synchronized(activeCallLock) {
            if (activeStreamingGeneration == generation && generation == streamGeneration.get()) {
                activeStreamingCall = call
                false
            } else {
                true
            }
        }
        if (shouldCancel) {
            call.cancel()
        }
    }

    private fun clearActiveStreamingCall(generation: Long) {
        synchronized(activeCallLock) {
            if (activeStreamingGeneration == generation) {
                activeStreamingCall = null
                activeStreamingCaptureId = null
                activeStreamingGeneration = null
                activeStreamingAudioPath = null
                activeStreamingMimeType = null
                activeStreamingRecordedAtIso = null
                activeStreamingTimezone = null
            }
        }
    }

    private fun cancelActiveStreamingCall() {
        val callToCancel = synchronized(activeCallLock) {
            val c = activeStreamingCall
            activeStreamingCall = null
            activeStreamingCaptureId = null
            activeStreamingGeneration = null
            activeStreamingAudioPath = null
            activeStreamingMimeType = null
            activeStreamingRecordedAtIso = null
            activeStreamingTimezone = null
            c
        }
        callToCancel?.cancel()
    }

    private fun handleStreamEvent(
        generation: Long,
        clientCaptureId: String,
        credential: StoredDeviceCredential,
        event: CaptureStreamEventDto,
    ) {
        if (generation != streamGeneration.get()) return
        val currentCredential = credentialStore.getCredential()
        if (credentialStore.isAuthPaused() ||
            currentCredential == null ||
            currentCredential.userId != credential.userId ||
            currentCredential.deviceToken != credential.deviceToken
        ) {
            return
        }
        _state.update { current ->
            if (generation != streamGeneration.get()) return@update current
            when (current) {
                is CaptureState.Uploading -> if (current.clientCaptureId != clientCaptureId) {
                    current
                } else when (event) {
                    is CaptureStreamEventDto.Stage -> current.copy(stageLabel = event.label)
                    is CaptureStreamEventDto.Transcript -> current.copy(transcript = event.text)
                    is CaptureStreamEventDto.AnswerDelta -> CaptureState.StreamingAnswer(
                        clientCaptureId = clientCaptureId,
                        partialText = event.text,
                        transcript = current.transcript,
                        stageLabel = current.stageLabel,
                    )
                    is CaptureStreamEventDto.Result,
                    is CaptureStreamEventDto.ApprovalRequired,
                    is CaptureStreamEventDto.Error -> current
                }
                is CaptureState.StreamingAnswer -> if (current.clientCaptureId != clientCaptureId) {
                    current
                } else when (event) {
                    is CaptureStreamEventDto.Stage -> current.copy(stageLabel = event.label)
                    is CaptureStreamEventDto.Transcript -> current.copy(transcript = event.text)
                    is CaptureStreamEventDto.AnswerDelta -> current.copy(
                        partialText = current.partialText + event.text,
                    )
                    is CaptureStreamEventDto.Result,
                    is CaptureStreamEventDto.ApprovalRequired,
                    is CaptureStreamEventDto.Error -> current
                }
                else -> current
            }
        }
    }

    private fun isActiveStream(generation: Long, credential: StoredDeviceCredential): Boolean {
        if (generation != streamGeneration.get()) return false
        val currentCredential = credentialStore.getCredential()
        return !credentialStore.isAuthPaused() &&
            currentCredential != null &&
            currentCredential.userId == credential.userId &&
            currentCredential.deviceToken == credential.deviceToken
    }

    private fun previousReplyClientCaptureId(): String? =
        previousAnswer?.clientCaptureId
            ?: previousConfirmed?.clientCaptureId?.takeIf { it.isNotBlank() }

    suspend fun submitRecording(
        clientCaptureId: String,
        audioFilePath: String,
        mimeType: String = "audio/mp4",
        recordedAtIso: String? = null,
        timezone: String? = null,
        previousClientCaptureId: String? = previousReplyClientCaptureId(),
    ): CaptureState {
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            deleteAudioFile(audioFilePath)
            transitionToLinkRequired(errorMessage = "Link watch to upload")
            return _state.value
        }

        val currentRecording = _state.value as? CaptureState.Recording
        if (currentRecording != null) {
            recordingStartedAtMs = null
        }
        val resolvedRecordedAt = recordedAtIso ?: currentRecording?.recordedAtIso ?: nowIsoProvider()
        val resolvedTimezone = timezone ?: currentRecording?.timezone ?: timezoneProvider()

        queueManager.enqueueRecording(
            clientCaptureId = clientCaptureId,
            audioFilePath = audioFilePath,
            mimeType = mimeType,
            recordedAtIso = resolvedRecordedAt,
            timezone = resolvedTimezone,
            previousClientCaptureId = previousClientCaptureId,
        )
        lastPendingCount = queueManager.pendingCountForActiveUser()

        if (!isOnlineProvider()) {
            previousConfirmed = null
            enqueueBackgroundSync()
            _state.value = CaptureState.QueuedOffline(clientCaptureId)
            return _state.value
        }

        val bytes = readAudioBytes(audioFilePath)
        if (bytes == null || bytes.isEmpty()) {
            previousConfirmed = null
            queueManager.markPermanentFailure(clientCaptureId, audioFilePath, "Empty audio")
            lastPendingCount = queueManager.pendingCountForActiveUser()
            _state.value = CaptureState.Error("No audio recorded")
            return _state.value
        }

        val generation = streamGeneration.incrementAndGet()
        activeStopCaptureId = null
        activeStopGeneration = null
        synchronized(activeCallLock) {
            activeStreamingCaptureId = clientCaptureId
            activeStreamingGeneration = generation
            activeStreamingAudioPath = audioFilePath
            activeStreamingMimeType = mimeType
            activeStreamingRecordedAtIso = resolvedRecordedAt
            activeStreamingTimezone = resolvedTimezone
            activeStreamingCall = null
        }
        _state.value = CaptureState.Uploading(clientCaptureId)
        val outcome = apiClient.uploadCaptureStreaming(
            deviceToken = credential.deviceToken,
            audioBytes = bytes,
            mimeType = mimeType,
            recordedAtIso = resolvedRecordedAt,
            timezone = resolvedTimezone,
            clientCaptureId = clientCaptureId,
            previousClientCaptureId = previousClientCaptureId,
            onCallCreated = { call -> registerStreamingCall(generation, call) },
            onEvent = { event -> handleStreamEvent(generation, clientCaptureId, credential, event) },
        )
        clearActiveStreamingCall(generation)

        if (!isActiveStream(generation, credential)) {
            return _state.value
        }

        return handleCaptureOutcome(
            outcome = outcome,
            clientCaptureId = clientCaptureId,
            audioFilePath = audioFilePath,
            mimeType = mimeType,
            recordedAtIso = resolvedRecordedAt,
            timezone = resolvedTimezone,
            userId = credential.userId,
            previousClientCaptureId = previousClientCaptureId,
        )
    }

    suspend fun submitApprovalDecision(choice: String): CaptureState {
        val current = _state.value as? CaptureState.ApprovalRequired
            ?: return _state.value
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            transitionToLinkRequired(errorMessage = "Link watch to continue")
            return _state.value
        }

        val decision = ApprovalDecisionHeader(id = current.approval.id, choice = choice)
        val clientCaptureId = current.originalClientCaptureId ?: return _state.value
        val audioFilePath = current.audioFilePath ?: return _state.value
        val mimeType = current.mimeType ?: "audio/mp4"
        val recordedAtIso = current.recordedAtIso ?: nowIsoProvider()
        val timezone = current.timezone ?: timezoneProvider()
        val bytes = readAudioBytes(audioFilePath)
        if (bytes == null || bytes.isEmpty()) {
            queueManager.markPermanentFailure(clientCaptureId, audioFilePath, "Missing audio file")
            _state.value = CaptureState.Error("Audio file missing")
            return _state.value
        }

        val generation = streamGeneration.incrementAndGet()
        activeStopCaptureId = null
        activeStopGeneration = null
        synchronized(activeCallLock) {
            activeStreamingCaptureId = clientCaptureId
            activeStreamingGeneration = generation
            activeStreamingAudioPath = audioFilePath
            activeStreamingMimeType = mimeType
            activeStreamingRecordedAtIso = recordedAtIso
            activeStreamingTimezone = timezone
            activeStreamingCall = null
        }
        _state.value = CaptureState.Uploading(clientCaptureId)
        val outcome = apiClient.uploadCaptureStreaming(
            deviceToken = credential.deviceToken,
            audioBytes = bytes,
            mimeType = mimeType,
            recordedAtIso = recordedAtIso,
            timezone = timezone,
            clientCaptureId = clientCaptureId,
            approvalDecision = decision,
            previousClientCaptureId = current.previousClientCaptureId ?: previousReplyClientCaptureId(),
            onCallCreated = { call -> registerStreamingCall(generation, call) },
            onEvent = { event -> handleStreamEvent(generation, clientCaptureId, credential, event) },
        )
        clearActiveStreamingCall(generation)

        if (!isActiveStream(generation, credential)) {
            return _state.value
        }

        return handleCaptureOutcome(
            outcome = outcome,
            clientCaptureId = clientCaptureId,
            audioFilePath = audioFilePath,
            mimeType = mimeType,
            recordedAtIso = recordedAtIso,
            timezone = timezone,
            userId = credential.userId,
            previousClientCaptureId = current.previousClientCaptureId ?: previousReplyClientCaptureId(),
            deniedApproval = current.approval,
        )
    }

    suspend fun retryQueuedCaptures(): CaptureState {
        val current = _state.value as? CaptureState.Ready ?: return _state.value
        if (current.isSyncingQueued) return _state.value

        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            transitionToLinkRequired(errorMessage = "Link watch first")
            return _state.value
        }

        val generation = ++queueSyncGeneration
        activeManualSyncGeneration = generation
        _state.value = current.copy(isSyncingQueued = true, queueSyncError = null)

        return try {
            val sync = queueManager.syncPendingCapturesOrAwait()
            if (generation != queueSyncGeneration || _state.value !is CaptureState.Ready) {
                return _state.value
            }

            when (sync) {
                null,
                is QueueSyncOutcome.Completed -> {
                    val pendingCount = queueManager.pendingCountForActiveUser()
                    val pausedAuthCount = queueManager.pausedAuthForUser(credential.userId).size
                    val unread = queueManager.unreadForUser(credential.userId)
                    if (generation != queueSyncGeneration || _state.value !is CaptureState.Ready) {
                        return _state.value
                    }
                    lastPendingCount = pendingCount
                    lastPausedAuthCount = pausedAuthCount
                    unreadAnswers = unread
                    _state.value = CaptureState.Ready(
                        deviceLabel = credential.label.ifBlank { deviceLabel },
                        userId = credential.userId,
                        pendingCount = lastPendingCount,
                        hasUnread = unreadAnswers.isNotEmpty(),
                        pausedAuthCount = lastPausedAuthCount,
                        isSyncingQueued = false,
                        queueSyncError = null,
                    )
                    _state.value
                }

                is QueueSyncOutcome.RetryLater -> {
                    val pendingCount = queueManager.pendingCountForActiveUser()
                    val pausedAuthCount = queueManager.pausedAuthForUser(credential.userId).size
                    val unread = queueManager.unreadForUser(credential.userId)
                    if (generation != queueSyncGeneration || _state.value !is CaptureState.Ready) {
                        return _state.value
                    }
                    lastPendingCount = pendingCount
                    lastPausedAuthCount = pausedAuthCount
                    unreadAnswers = unread
                    _state.value = CaptureState.Ready(
                        deviceLabel = credential.label.ifBlank { deviceLabel },
                        userId = credential.userId,
                        pendingCount = lastPendingCount,
                        hasUnread = unreadAnswers.isNotEmpty(),
                        pausedAuthCount = lastPausedAuthCount,
                        isSyncingQueued = false,
                        queueSyncError = formatQueueSyncError(sync.message),
                    )
                    _state.value
                }

                is QueueSyncOutcome.GoogleAuthRequired -> {
                    val pendingCount = queueManager.pendingCountForActiveUser()
                    val pausedAuthCount = queueManager.pausedAuthForUser(credential.userId).size
                    if (generation != queueSyncGeneration || _state.value !is CaptureState.Ready) {
                        return _state.value
                    }
                    lastPendingCount = pendingCount
                    lastPausedAuthCount = pausedAuthCount
                    reconnectCapture = null
                    reconnectSyncConnectionId = sync.connectionId
                    reconnectSyncClientCaptureId = sync.clientCaptureId
                    _state.value = CaptureState.ReconnectIntegration(
                        setupUrl = sync.setupUrl,
                        providerName = sync.connectionName?.takeIf { it.isNotBlank() }
                            ?: sync.providerName?.takeIf { it.isNotBlank() }
                            ?: "integration",
                        displaySummary = sync.displaySummary,
                        retryClientCaptureId = sync.clientCaptureId,
                        connectionId = sync.connectionId,
                    )
                    _state.value
                }

                is QueueSyncOutcome.AuthRevoked,
                is QueueSyncOutcome.LinkRequired -> {
                    transitionToLinkRequired(errorMessage = "Watch link revoked. Link again.")
                    _state.value
                }
            }
        } finally {
            if (activeManualSyncGeneration == generation) {
                activeManualSyncGeneration = null
            }
        }
    }

    suspend fun onBackgroundSyncStateChanged(sync: QueueSyncState) {
        if (activeManualSyncGeneration != null) return
        val current = _state.value as? CaptureState.Ready ?: return
        if (sync.isSyncing) {
            if (current.pendingCount > 0 && !current.isSyncingQueued) {
                _state.value = current.copy(isSyncingQueued = true, queueSyncError = null)
            }
            return
        }
        if (sync.completedVersion == 0L) return
        val generation = queueSyncGeneration
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            if (activeManualSyncGeneration == null && generation == queueSyncGeneration && _state.value is CaptureState.Ready) {
                transitionToLinkRequired(errorMessage = "Watch link revoked. Link again.")
            }
            return
        }
        val pendingCount = queueManager.pendingCountForActiveUser()
        val pausedAuthCount = queueManager.pausedAuthForUser(credential.userId).size
        val unread = queueManager.unreadForUser(credential.userId)
        if (activeManualSyncGeneration != null || generation != queueSyncGeneration || _state.value !is CaptureState.Ready) {
            return
        }
        lastPendingCount = pendingCount
        lastPausedAuthCount = pausedAuthCount
        unreadAnswers = unread
        _state.value = CaptureState.Ready(
            deviceLabel = credential.label.ifBlank { deviceLabel },
            userId = credential.userId,
            pendingCount = lastPendingCount,
            hasUnread = unreadAnswers.isNotEmpty(),
            pausedAuthCount = lastPausedAuthCount,
            isSyncingQueued = false,
            queueSyncError = if (lastPendingCount == 0) null else current.queueSyncError,
        )
    }

    suspend fun retryAfterGoogleReconnect(): CaptureState {
        queueSyncGeneration++
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            transitionToLinkRequired(errorMessage = "Link watch first")
            return _state.value
        }

        reconnectCapture?.let { request ->
            reconnectCapture = null
            if (request.connectionId != null) {
                queueManager.resumeIntegrationCapture(request.id)
            } else {
                queueManager.onGoogleReconnected(credential.userId)
            }
            lastPausedAuthCount = queueManager.pausedAuthForUser(credential.userId).size
            return submitRecording(request.id, request.path, request.mime, request.recordedAt, request.timezone, request.previousClientCaptureId)
        }
        val syncConnId = reconnectSyncConnectionId
        val syncCaptureId = reconnectSyncClientCaptureId
        reconnectSyncConnectionId = null
        reconnectSyncClientCaptureId = null
        if (syncCaptureId != null && syncConnId != null) {
            queueManager.resumeIntegrationCapture(syncCaptureId)
        } else if (syncConnId != null) {
            queueManager.onConnectionReconnected(credential.userId, syncConnId)
        } else {
            queueManager.onGoogleReconnected(credential.userId)
        }
        return when (val sync = queueManager.syncPendingCaptures()) {
            is QueueSyncOutcome.Completed -> {
                lastPendingCount = queueManager.pendingCountForActiveUser()
                lastPausedAuthCount = queueManager.pausedAuthForUser(credential.userId).size
                unreadAnswers = queueManager.unreadForUser(credential.userId)
                _state.value = CaptureState.Ready(
                    deviceLabel = credential.label.ifBlank { deviceLabel },
                    userId = credential.userId,
                    pendingCount = lastPendingCount,
                    hasUnread = unreadAnswers.isNotEmpty(),
                    pausedAuthCount = lastPausedAuthCount,
                )
                _state.value
            }

            is QueueSyncOutcome.GoogleAuthRequired -> {
                lastPausedAuthCount = queueManager.pausedAuthForUser(credential.userId).size
                reconnectSyncConnectionId = sync.connectionId
                reconnectSyncClientCaptureId = sync.clientCaptureId
                _state.value = CaptureState.ReconnectIntegration(
                    setupUrl = sync.setupUrl,
                    providerName = sync.connectionName?.takeIf { it.isNotBlank() }
                        ?: sync.providerName?.takeIf { it.isNotBlank() }
                        ?: "integration",
                    displaySummary = sync.displaySummary,
                    retryClientCaptureId = sync.clientCaptureId,
                    connectionId = sync.connectionId,
                )
                _state.value
            }

            is QueueSyncOutcome.AuthRevoked,
            is QueueSyncOutcome.LinkRequired -> {
                transitionToLinkRequired(errorMessage = "Watch link revoked. Link again.")
                _state.value
            }

            is QueueSyncOutcome.RetryLater -> {
                enqueueBackgroundSync()
                _state.value = CaptureState.QueuedOffline(uuidProvider(), formatQueueSyncError(sync.message))
                _state.value
            }
        }
    }

    suspend fun retryAfterIntegrationReconnect(): CaptureState = retryAfterGoogleReconnect()

    /**
     * Foreground-only recovery: approval rows are never selected by WorkManager.
     * Returns true if recovery paused or transitioned away from Ready.
     */
    private suspend fun resumeInteractiveQueue(credential: StoredDeviceCredential): Boolean {
        val generation = ++interactiveResumeGeneration
        val pending = queueManager.approvalRequiredForUser(credential.userId)
        for (item in pending) {
            if (generation != interactiveResumeGeneration || _state.value !is CaptureState.Ready) {
                return true
            }
            val bytes = readAudioBytes(item.audioFilePath)
            if (bytes == null || bytes.isEmpty()) {
                queueManager.markPermanentFailure(item.clientCaptureId, item.audioFilePath, "Missing audio file")
                lastPendingCount = queueManager.pendingCountForActiveUser()
                continue
            }
            val outcome = apiClient.uploadCapture(
                deviceToken = credential.deviceToken,
                audioBytes = bytes,
                mimeType = item.mimeType,
                recordedAtIso = item.recordedAtIso,
                timezone = item.timezone,
                previousClientCaptureId = item.previousClientCaptureId,
                clientCaptureId = item.clientCaptureId,
            )
            // Never clobber an active recording or user navigation while upload was in flight.
            if (generation != interactiveResumeGeneration || _state.value !is CaptureState.Ready) {
                return true
            }
            // Keep APPROVAL_REQUIRED untouched on transient offline errors instead of auto-exiting launch.
            if (outcome is CaptureApiOutcome.RetryableError) return true
            handleCaptureOutcome(
                outcome = outcome,
                clientCaptureId = item.clientCaptureId,
                audioFilePath = item.audioFilePath,
                mimeType = item.mimeType,
                recordedAtIso = item.recordedAtIso,
                timezone = item.timezone,
                userId = credential.userId,
                previousClientCaptureId = item.previousClientCaptureId,
            )
            if (_state.value !is CaptureState.Ready) return true
        }
        return false
    }

    suspend fun openHistory(loadMore: Boolean = false) {
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) { transitionToLinkRequired(); return }
        val existing = if (loadMore) _state.value as? CaptureState.HistoryList else null
        if (loadMore && (existing?.nextCursor == null || existing.loadingMore)) return
        cancelActiveStreamingCall()
        streamGeneration.incrementAndGet()
        activeStopCaptureId = null
        activeStopGeneration = null
        interactiveResumeGeneration++
        queueSyncGeneration++
        history.openHistory(credential, existing)
    }

    suspend fun openConversation(id: String) {
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) { transitionToLinkRequired(); return }
        cancelActiveStreamingCall()
        streamGeneration.incrementAndGet()
        activeStopCaptureId = null
        activeStopGeneration = null
        queueSyncGeneration++
        history.openConversation(credential, id)
    }

    private suspend fun historyUnauthorized(userId: String) {
        queueManager.handleAuthFailureForUser(userId)
        if (autoStartPairingOnUnauthorized) startPairingInBackground("Watch link revoked. Link again.")
        else transitionToLinkRequired("Watch link revoked. Link again.")
    }

    fun dismissHistory() {
        history.invalidate()
        cancelActiveStreamingCall()
        streamGeneration.incrementAndGet()
        activeStopCaptureId = null
        activeStopGeneration = null
        interactiveResumeGeneration++
        queueSyncGeneration++
        previousAnswer = null
        previousConfirmed = null
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) transitionToLinkRequired()
        else _state.value = CaptureState.Ready(
            deviceLabel = credential.label.ifBlank { deviceLabel },
            userId = credential.userId,
            pendingCount = lastPendingCount,
            hasUnread = unreadAnswers.isNotEmpty(),
            pausedAuthCount = lastPausedAuthCount,
        )
    }

    fun dismissAnswer() {
        if ((_state.value as? CaptureState.Answer)?.fromHistory == true) {
            previousAnswer = null
            previousConfirmed = null
            scope.launch { openHistory() }
        } else dismissHistory()
    }

    fun requestRelink() {
        previousAnswer = null
        previousConfirmed = null
        startPairingInBackground()
    }

    private suspend fun handleCaptureOutcome(
        outcome: CaptureApiOutcome,
        clientCaptureId: String,
        audioFilePath: String,
        mimeType: String,
        recordedAtIso: String,
        timezone: String,
        userId: String,
        previousClientCaptureId: String? = previousReplyClientCaptureId(),
        deniedApproval: ApprovalPromptDto? = null,
    ): CaptureState {
        previousConfirmed = null
        when (outcome) {
            is CaptureApiOutcome.Success -> {
                reconnectCapture = null
                val response = outcome.response
                val isUnknown = response.outcome == "unknown" || response.errorCode == "write_outcome_unknown"
                if (isUnknown) {
                    queueManager.markUnknownOutcome(clientCaptureId, response.displaySummary)
                } else if (response.outcome == "failed") {
                    val message = response.displaySummary.ifBlank { "Integration error" }
                    queueManager.markPermanentFailure(clientCaptureId, audioFilePath, message)
                    lastPendingCount = queueManager.pendingCountForActiveUser()
                    val connection = response.mcpActions.firstOrNull { it.isError }?.connectionName
                    _state.value = CaptureState.Error(
                        message,
                        detail = connection?.takeIf { it.isNotBlank() }?.let { "Affected service: $it" },
                    )
                    return _state.value
                } else {
                    queueManager.markUploaded(clientCaptureId, audioFilePath)
                }
                lastPendingCount = queueManager.pendingCountForActiveUser()
                val hasMcpWrites = response.mcpActions.any { !it.isReadOnly && !it.isError }
                val hasConfirmedWrites = response.actions.isNotEmpty() || hasMcpWrites
                _state.value = if (!response.answer.isNullOrBlank() || (previousAnswer?.fromHistory == true && (hasConfirmedWrites || response.mcpActions.isNotEmpty()))) {
                    val actionSummary = if (hasConfirmedWrites) {
                        response.displaySummary.ifBlank {
                            response.actions.firstOrNull()?.let(::formatActionLine)
                                ?: response.mcpActions.firstOrNull { !it.isReadOnly && !it.isError }?.let(::formatActionLine)
                                ?: "Action completed"
                        }
                    } else null
                    val resolvedSourceCount = if (response.outcome == "stopped" || response.answer.isNullOrBlank()) null
                        else response.sourceCount?.takeIf { it in 1..WorkerApiClient.MAX_SOURCE_COUNT }
                    CaptureState.Answer(
                        clientCaptureId = clientCaptureId,
                        captureId = response.captureId,
                        text = response.answer.orEmpty(),
                        actionSummary = actionSummary,
                        fromHistory = previousAnswer?.fromHistory ?: false,
                        historyTurns = if (previousAnswer?.fromHistory == true) listOf(
                            ConversationTurn(
                                clientCaptureId = clientCaptureId,
                                question = response.transcript,
                                answer = response.answer,
                                createdAt = recordedAtIso,
                                actions = response.actions,
                                mcpActions = response.mcpActions,
                                captureId = response.captureId,
                                errorCode = response.errorCode,
                                outcome = response.outcome,
                                confirmedActionCount = response.confirmedActionCount,
                                memoryRecallCount = response.memoryRecallCount,
                                sourceCount = resolvedSourceCount,
                            ),
                        ) + previousAnswer!!.historyTurns else emptyList(),
                        memoryRecallCount = response.memoryRecallCount,
                        conversationId = response.conversationId ?: previousAnswer?.conversationId,
                        outcome = if (isUnknown) "unknown" else response.outcome,
                        confirmedActionCount = response.confirmedActionCount,
                        mcpActions = response.mcpActions,
                        actions = response.actions,
                        transcript = response.transcript.takeIf { it.isNotBlank() },
                        sourceCount = resolvedSourceCount,
                    )
                } else if (isUnknown) {
                    CaptureState.UnknownOutcome(
                        displaySummary = response.displaySummary,
                        captureId = response.captureId,
                        confirmedActionCount = response.confirmedActionCount,
                        actions = response.actions,
                        mcpActions = response.mcpActions,
                        connectionName = response.connectionName,
                        toolName = response.toolName,
                    )
                } else CaptureState.Confirmed(response.captureId, response.displaySummary, response.displaySubtitle,
                    response.outcome, response.confirmedActionCount, response.mcpActions, response.actions,
                    clientCaptureId)
            }

            is CaptureApiOutcome.UnauthorizedDevice -> {
                queueManager.handleAuthFailureForUser(userId)
                val msg = "Watch link revoked. Link again."
                if (autoStartPairingOnUnauthorized) {
                    startPairingInBackground(errorMessage = msg)
                } else {
                    transitionToLinkRequired(errorMessage = msg)
                }
            }

            is CaptureApiOutcome.GoogleAuthRequired -> {
                reconnectSyncConnectionId = null
                reconnectSyncClientCaptureId = null
                reconnectCapture = RetryCapture(
                    id = clientCaptureId,
                    path = audioFilePath,
                    mime = mimeType,
                    recordedAt = recordedAtIso,
                    timezone = timezone,
                    previousClientCaptureId = previousClientCaptureId,
                    connectionId = outcome.connectionId,
                )
                if (outcome.connectionId != null) {
                    queueManager.handleIntegrationAuthFailure(
                        clientCaptureId = clientCaptureId,
                        displaySummary = outcome.displaySummary,
                        connectionId = outcome.connectionId,
                        connectionName = outcome.connectionName,
                    )
                } else {
                    queueManager.handleGoogleAuthFailureForUser(userId, outcome.displaySummary)
                }
                lastPendingCount = queueManager.pendingCountForActiveUser()
                lastPausedAuthCount = queueManager.pausedAuthForUser(userId).size
                val partialSummary = outcome.partialCapture?.let {
                    formatPartialCompletedSummary(it.actions, it.mcpActions)
                }
                val label = outcome.connectionName?.takeIf { it.isNotBlank() }
                    ?: outcome.providerName?.takeIf { it.isNotBlank() }
                    ?: "integration"
                _state.value = CaptureState.ReconnectIntegration(
                    setupUrl = outcome.setupUrl,
                    providerName = label,
                    displaySummary = outcome.displaySummary,
                    retryClientCaptureId = clientCaptureId,
                    connectionId = outcome.connectionId,
                    partialCompletedSummary = partialSummary,
                )
            }

            is CaptureApiOutcome.ApprovalRequired -> {
                queueManager.markApprovalRequired(clientCaptureId, outcome.displaySummary)
                lastPendingCount = queueManager.pendingCountForActiveUser()
                _state.value = CaptureState.ApprovalRequired(
                    approval = outcome.approval,
                    originalClientCaptureId = clientCaptureId,
                    audioFilePath = audioFilePath,
                    mimeType = mimeType,
                    recordedAtIso = recordedAtIso,
                    timezone = timezone,
                    partialCapture = outcome.partialCapture,
                    previousClientCaptureId = previousClientCaptureId,
                )
            }

            is CaptureApiOutcome.PermanentError -> {
                if (outcome.errorCode == "write_outcome_unknown") {
                    queueManager.markUnknownOutcome(clientCaptureId, outcome.displaySummary)
                    lastPendingCount = queueManager.pendingCountForActiveUser()
                    _state.value = CaptureState.UnknownOutcome(
                        displaySummary = outcome.displaySummary,
                        captureId = outcome.partialCapture?.captureId,
                        confirmedActionCount = outcome.partialCapture?.confirmedActionCount,
                        actions = outcome.partialCapture?.actions.orEmpty(),
                        mcpActions = outcome.partialCapture?.mcpActions.orEmpty(),
                        connectionName = outcome.connectionName ?: outcome.partialCapture?.connectionName,
                        toolName = outcome.toolName ?: outcome.partialCapture?.toolName,
                    )
                    return _state.value
                }
                queueManager.markPermanentFailure(clientCaptureId, audioFilePath, outcome.displaySummary)
                lastPendingCount = queueManager.pendingCountForActiveUser()
                val partial = outcome.partialCapture
                val hasPartialWrites = partial != null && (
                    (partial.confirmedActionCount ?: 0) > 0 ||
                        partial.actions.isNotEmpty() || partial.mcpActions.any { !it.isReadOnly && !it.isError }
                    )
                val isGenericDenial = outcome.errorCode == "approval_denied" && (
                    outcome.connectionName != null ||
                        deniedApproval?.connectionName != null ||
                        deniedApproval?.kind == "mcp_tool" ||
                        partial?.mcpActions?.isNotEmpty() == true
                    )
                _state.value = if (isGenericDenial) {
                    val provider = outcome.connectionName
                        ?: deniedApproval?.connectionName?.takeIf { it.isNotBlank() }
                        ?: deniedApproval?.service?.takeIf { it.isNotBlank() }
                        ?: partial?.mcpActions?.lastOrNull()?.connectionName
                        ?: "Integration"
                    val completedSummary = if (hasPartialWrites) {
                        formatPartialCompletedSummary(partial.actions, partial.mcpActions)
                    } else null
                    CaptureState.Declined(
                        providerName = provider,
                        actionLabel = formatDeclinedActionLabel(outcome.toolName, deniedApproval, provider),
                        displaySummary = outcome.displaySummary,
                        completedSummary = completedSummary,
                    )
                } else if (outcome.errorCode == "approval_denied") {
                    CaptureState.Error("Action declined")
                } else if (outcome.errorCode == "no_integrations" || outcome.errorCode == "no_enabled_tools") {
                    CaptureState.NoIntegrations(apiClient.setupPageUrl, outcome.displaySummary)
                } else if (hasPartialWrites) {
                    CaptureState.Confirmed(
                        partial.captureId,
                        "Some changes completed",
                        if (outcome.errorCode == "ai_rate_limited") "AI rate limit reached"
                        else partial.displaySubtitle.ifBlank { outcome.displaySummary },
                        "partial",
                        partial.confirmedActionCount,
                        partial.mcpActions,
                        partial.actions,
                        clientCaptureId,
                    )
                } else {
                    CaptureState.Error(
                        outcome.displaySummary,
                        detail = captureErrorDetail(outcome.errorCode, outcome.connectionName),
                    )
                }
            }

            is CaptureApiOutcome.RetryableError -> {
                enqueueBackgroundSync()
                _state.value = CaptureState.QueuedOffline(clientCaptureId, formatQueueSyncError(outcome.message))
            }
        }
        return _state.value
    }

    private fun transitionToLinkRequired(errorMessage: String? = null) {
        unreadAnswers = emptyList()
        lastPendingCount = 0
        lastStopPendingCount = 0
        lastPausedAuthCount = 0
        history.invalidate()
        cancelActiveStreamingCall()
        streamGeneration.incrementAndGet()
        activeStopCaptureId = null
        activeStopGeneration = null
        interactiveResumeGeneration++
        queueSyncGeneration++
        previousAnswer = null
        previousConfirmed = null
        reconnectCapture = null
        reconnectSyncConnectionId = null
        reconnectSyncClientCaptureId = null
        recordingStartedAtMs = null
        _state.value = CaptureState.LinkRequired(
            setupUrl = apiClient.setupPageUrl,
            pairingCode = null,
            statusMessage = "Waiting to start pairing...",
            isLoading = errorMessage == null,
            isExpired = false,
            errorMessage = errorMessage,
        )
    }

    companion object {
        const val RELAUNCH_STOP_DEBOUNCE_MS = 700L
        val DEFAULT_STOP_POLL_DELAYS_MS = listOf(400L, 800L, 1_600L)
    }
}

internal fun formatQueueSyncError(message: String): String {
    val normalized = message.trim().lowercase()
    return when {
        normalized == "still working..." || normalized == "still working…" -> "Still working…"
        normalized == "ai rate limit reached" -> "AI rate limit reached"
        normalized.contains("rate limit") -> "Rate limit reached"
        normalized == "integration unavailable" -> "Integration unavailable"
        normalized == "tool unavailable" -> "Tool unavailable"
        normalized == "could not finish answer" -> "Could not finish answer"
        normalized == "service unavailable" || normalized == "server unavailable" ||
            normalized == "upstream error" || normalized.startsWith("server error") -> "Service unavailable"
        normalized.contains("unable to resolve host") ||
            normalized.contains("unknownhost") ||
            normalized.contains("offline") ||
            normalized.contains("network") -> "Still offline"
        normalized.contains("timeout") ||
            normalized.contains("timed out") -> "Timed out"
        else -> "Can’t reach server"
    }
}
