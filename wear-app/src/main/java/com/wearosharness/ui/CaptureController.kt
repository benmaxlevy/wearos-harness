package com.wearosharness.ui

import com.wearosharness.auth.DeviceCredentialStore
import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.CaptureQueueManager
import com.wearosharness.data.QueueSyncOutcome
import com.wearosharness.network.ApprovalDecisionHeader
import com.wearosharness.network.CaptureApiOutcome
import com.wearosharness.network.PairingPollResult
import com.wearosharness.network.PairingStartResult
import com.wearosharness.network.UndoApiOutcome
import com.wearosharness.network.WorkerApiClient
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.File
import java.time.OffsetDateTime
import java.time.ZoneId
import java.util.UUID

/**
 * Pure coroutine state machine coordinating watch pairing, foreground capture,
 * Undo, approval replay, auth revocation relinking, and Google reconnect prompts.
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
) {
    private val _state = MutableStateFlow<CaptureState>(
        CaptureState.LinkRequired(setupUrl = apiClient.setupPageUrl),
    )
    val state: StateFlow<CaptureState> = _state.asStateFlow()

    private var pairingJob: Job? = null
    private var previousAnswer: CaptureState.Answer? = null
    private data class RetryCapture(val id: String, val path: String, val mime: String, val recordedAt: String, val timezone: String)
    private var reconnectCapture: RetryCapture? = null

    suspend fun initialize(): CaptureState {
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
        _state.value = CaptureState.Ready(
            deviceLabel = credential.label.ifBlank { deviceLabel },
            userId = credential.userId,
            pendingCount = pendingCount,
        )
        return _state.value
    }

    fun startPairingInBackground(errorMessage: String? = null) {
        pairingJob?.cancel()
        transitionToLinkRequired(errorMessage = errorMessage)
        pairingJob = scope.launch {
            executePairingSession()
        }
    }

    /**
     * Runs one pairing attempt (`POST /pairing/start`) and polls (`POST /pairing/poll`)
     * until linked, expired/revoked, or cancelled.
     */
    suspend fun executePairingSession(): CaptureState {
        _state.value = CaptureState.LinkRequired(
            setupUrl = apiClient.setupPageUrl,
            pairingCode = null,
            statusMessage = "Requesting pairing code...",
            isLoading = true,
            isExpired = false,
            errorMessage = null,
        )

        val started = when (val startResult = apiClient.startPairing(deviceLabel)) {
            is PairingStartResult.Started -> startResult
            is PairingStartResult.RateLimited -> {
                _state.value = CaptureState.LinkRequired(
                    setupUrl = apiClient.setupPageUrl,
                    pairingCode = null,
                    statusMessage = "Rate limited",
                    isLoading = false,
                    isExpired = false,
                    errorMessage = startResult.displaySummary,
                )
                return _state.value
            }
            is PairingStartResult.Error -> {
                _state.value = CaptureState.LinkRequired(
                    setupUrl = apiClient.setupPageUrl,
                    pairingCode = null,
                    statusMessage = "Unable to reach Worker",
                    isLoading = false,
                    isExpired = false,
                    errorMessage = startResult.message,
                )
                return _state.value
            }
        }

        _state.value = CaptureState.LinkRequired(
            setupUrl = started.setupUrl,
            pairingCode = started.userCode,
            statusMessage = "Enter code on setup page",
            isLoading = false,
            isExpired = false,
            errorMessage = null,
        )

        val pollDelayMs = (started.intervalSeconds * 1000L).coerceAtLeast(100L)
        while (currentCoroutineContext().isActive) {
            delayProvider(pollDelayMs)

            when (val poll = apiClient.pollPairing(started.attemptId, started.pollSecret)) {
                is PairingPollResult.Pending -> {
                    _state.value = CaptureState.LinkRequired(
                        setupUrl = started.setupUrl,
                        pairingCode = started.userCode,
                        statusMessage = "Waiting for browser approval...",
                        isLoading = false,
                        isExpired = false,
                        errorMessage = null,
                    )
                }

                is PairingPollResult.Linked -> {
                    val credential = StoredDeviceCredential(
                        deviceToken = poll.deviceToken,
                        userId = poll.userId,
                        deviceId = poll.deviceId,
                        label = poll.label.ifBlank { deviceLabel },
                        linkedAtIso = nowIsoProvider(),
                    )
                    queueManager.onRelinked(credential)
                    val pendingCount = queueManager.pendingCountForActiveUser()
                    if (pendingCount > 0) {
                        enqueueBackgroundSync()
                    }
                    _state.value = CaptureState.Ready(
                        deviceLabel = credential.label,
                        userId = credential.userId,
                        pendingCount = pendingCount,
                    )
                    return _state.value
                }

                is PairingPollResult.Expired -> {
                    _state.value = CaptureState.LinkRequired(
                        setupUrl = started.setupUrl,
                        pairingCode = started.userCode,
                        statusMessage = "Code expired",
                        isLoading = false,
                        isExpired = true,
                        errorMessage = poll.displaySummary,
                    )
                    return _state.value
                }

                is PairingPollResult.Revoked -> {
                    _state.value = CaptureState.LinkRequired(
                        setupUrl = started.setupUrl,
                        pairingCode = started.userCode,
                        statusMessage = "Device removed",
                        isLoading = false,
                        isExpired = true,
                        errorMessage = poll.displaySummary,
                    )
                    return _state.value
                }

                is PairingPollResult.UnauthorizedOrNotFound -> {
                    _state.value = CaptureState.LinkRequired(
                        setupUrl = started.setupUrl,
                        pairingCode = started.userCode,
                        statusMessage = "Pairing code invalid",
                        isLoading = false,
                        isExpired = true,
                        errorMessage = poll.displaySummary,
                    )
                    return _state.value
                }

                is PairingPollResult.TransientError -> {
                    _state.value = CaptureState.LinkRequired(
                        setupUrl = started.setupUrl,
                        pairingCode = started.userCode,
                        statusMessage = "Retrying connection...",
                        isLoading = false,
                        isExpired = false,
                        errorMessage = null,
                    )
                }
            }
        }

        throw CancellationException("Pairing cancelled")
    }

    fun beginRecording(): CaptureState.Recording? {
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            startPairingInBackground(errorMessage = "Link watch to record")
            return null
        }

        previousAnswer = _state.value as? CaptureState.Answer
        val recording = CaptureState.Recording(
            clientCaptureId = uuidProvider(),
            recordedAtIso = nowIsoProvider(),
            timezone = timezoneProvider(),
            elapsedSeconds = 0,
            isFollowUp = previousAnswer != null,
        )
        _state.value = recording
        return recording
    }

    fun updateRecordingElapsed(seconds: Int) {
        val current = _state.value
        if (current is CaptureState.Recording) {
            _state.value = current.copy(elapsedSeconds = seconds)
        }
    }

    fun cancelRecording(audioFilePath: String? = null) {
        if (audioFilePath != null) {
            deleteAudioFile(audioFilePath)
        }
        previousAnswer?.let { _state.value = it; return }
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            transitionToLinkRequired()
        } else {
            _state.value = CaptureState.Ready(
                deviceLabel = credential.label.ifBlank { deviceLabel },
                userId = credential.userId,
                pendingCount = 0,
            )
        }
    }

    suspend fun submitRecording(
        clientCaptureId: String,
        audioFilePath: String,
        mimeType: String = "audio/mp4",
        recordedAtIso: String? = null,
        timezone: String? = null,
    ): CaptureState {
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            deleteAudioFile(audioFilePath)
            transitionToLinkRequired(errorMessage = "Link watch to upload")
            return _state.value
        }

        val currentRecording = _state.value as? CaptureState.Recording
        val resolvedRecordedAt = recordedAtIso ?: currentRecording?.recordedAtIso ?: nowIsoProvider()
        val resolvedTimezone = timezone ?: currentRecording?.timezone ?: timezoneProvider()

        queueManager.enqueueRecording(
            clientCaptureId = clientCaptureId,
            audioFilePath = audioFilePath,
            mimeType = mimeType,
            recordedAtIso = resolvedRecordedAt,
            timezone = resolvedTimezone,
            previousClientCaptureId = previousAnswer?.clientCaptureId,
        )

        if (!isOnlineProvider()) {
            enqueueBackgroundSync()
            _state.value = CaptureState.QueuedOffline(clientCaptureId)
            return _state.value
        }

        val bytes = readAudioBytes(audioFilePath)
        if (bytes == null || bytes.isEmpty()) {
            queueManager.markPermanentFailure(clientCaptureId, audioFilePath, "Empty audio")
            _state.value = CaptureState.Error("No audio recorded")
            return _state.value
        }

        _state.value = CaptureState.Uploading(clientCaptureId)
        val outcome = apiClient.uploadCapture(
            deviceToken = credential.deviceToken,
            audioBytes = bytes,
            mimeType = mimeType,
            recordedAtIso = resolvedRecordedAt,
            timezone = resolvedTimezone,
            clientCaptureId = clientCaptureId,
            previousClientCaptureId = previousAnswer?.clientCaptureId,
        )

        return handleCaptureOutcome(
            outcome = outcome,
            clientCaptureId = clientCaptureId,
            audioFilePath = audioFilePath,
            mimeType = mimeType,
            recordedAtIso = resolvedRecordedAt,
            timezone = resolvedTimezone,
            userId = credential.userId,
        )
    }

    suspend fun submitUndo(captureId: String): CaptureState {
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            transitionToLinkRequired(errorMessage = "Link watch to undo")
            return _state.value
        }

        previousAnswer = (_state.value as? CaptureState.Answer) ?: previousAnswer
        _state.value = CaptureState.Undoing(captureId)
        val outcome = apiClient.undoCapture(
            deviceToken = credential.deviceToken,
            captureId = captureId,
        )
        return handleUndoOutcome(outcome, captureId, credential.userId)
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
        if (current.isUndo) {
            val captureId = current.pendingCaptureId ?: return _state.value
            _state.value = CaptureState.Undoing(captureId)
            val outcome = apiClient.undoCapture(
                deviceToken = credential.deviceToken,
                captureId = captureId,
                approvalDecision = decision,
            )
            return handleUndoOutcome(outcome, captureId, credential.userId)
        }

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

        _state.value = CaptureState.Uploading(clientCaptureId)
        val outcome = apiClient.uploadCapture(
            deviceToken = credential.deviceToken,
            audioBytes = bytes,
            mimeType = mimeType,
            recordedAtIso = recordedAtIso,
            timezone = timezone,
            clientCaptureId = clientCaptureId,
            approvalDecision = decision,
            previousClientCaptureId = previousAnswer?.clientCaptureId,
        )
        return handleCaptureOutcome(
            outcome = outcome,
            clientCaptureId = clientCaptureId,
            audioFilePath = audioFilePath,
            mimeType = mimeType,
            recordedAtIso = recordedAtIso,
            timezone = timezone,
            userId = credential.userId,
        )
    }

    suspend fun retryAfterGoogleReconnect(): CaptureState {
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            transitionToLinkRequired(errorMessage = "Link watch first")
            return _state.value
        }

        queueManager.onGoogleReconnected(credential.userId)
        reconnectCapture?.let { request ->
            reconnectCapture = null
            return submitRecording(request.id, request.path, request.mime, request.recordedAt, request.timezone)
        }
        return when (val sync = queueManager.syncPendingCaptures()) {
            is QueueSyncOutcome.Completed -> {
                _state.value = CaptureState.Ready(
                    deviceLabel = credential.label.ifBlank { deviceLabel },
                    userId = credential.userId,
                    pendingCount = 0,
                )
                _state.value
            }

            is QueueSyncOutcome.GoogleAuthRequired -> {
                _state.value = CaptureState.ReconnectGoogle(
                    setupUrl = sync.setupUrl,
                    displaySummary = sync.displaySummary,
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
                _state.value = CaptureState.QueuedOffline(uuidProvider())
                _state.value
            }
        }
    }

    fun dismissAnswer() {
        previousAnswer = null
        val credential = credentialStore.getCredential()
        if (credential != null) _state.value = CaptureState.Ready(credential.label, credential.userId)
        else transitionToLinkRequired()
    }

    fun requestRelink() {
        previousAnswer = null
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
    ): CaptureState {
        when (outcome) {
            is CaptureApiOutcome.Success -> {
                reconnectCapture = null
                queueManager.markUploaded(clientCaptureId, audioFilePath)
                val response = outcome.response
                _state.value = if (!response.answer.isNullOrBlank()) {
                    CaptureState.Answer(clientCaptureId, response.captureId, response.answer,
                        response.searchUsed, response.displaySummary.takeIf { response.actions.isNotEmpty() },
                        response.actions.any { it.op in listOf("create", "update", "delete") },
                        previousAnswer?.fromHistory ?: false)
                } else CaptureState.Confirmed(response.captureId, response.displaySummary, response.displaySubtitle)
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
                reconnectCapture = RetryCapture(clientCaptureId, audioFilePath, mimeType, recordedAtIso, timezone)
                queueManager.handleGoogleAuthFailureForUser(userId, outcome.displaySummary)
                _state.value = CaptureState.ReconnectGoogle(
                    setupUrl = outcome.setupUrl,
                    displaySummary = outcome.displaySummary,
                )
            }

            is CaptureApiOutcome.ApprovalRequired -> {
                queueManager.markApprovalRequired(clientCaptureId, outcome.displaySummary)
                _state.value = CaptureState.ApprovalRequired(
                    approval = outcome.approval,
                    pendingCaptureId = outcome.partialCaptureId,
                    isUndo = false,
                    originalClientCaptureId = clientCaptureId,
                    audioFilePath = audioFilePath,
                    mimeType = mimeType,
                    recordedAtIso = recordedAtIso,
                    timezone = timezone,
                )
            }

            is CaptureApiOutcome.PermanentError -> {
                queueManager.markPermanentFailure(clientCaptureId, audioFilePath, outcome.displaySummary)
                _state.value = CaptureState.Error(outcome.displaySummary)
            }

            is CaptureApiOutcome.RetryableError -> {
                enqueueBackgroundSync()
                _state.value = CaptureState.QueuedOffline(clientCaptureId)
            }
        }
        return _state.value
    }

    private suspend fun handleUndoOutcome(
        outcome: UndoApiOutcome,
        captureId: String,
        userId: String,
    ): CaptureState {
        when (outcome) {
            is UndoApiOutcome.Success -> {
                _state.value = if (outcome.undone) {
                    previousAnswer?.takeIf { it.captureId == captureId }?.copy(canUndo = false, actionSummary = "Undone")
                        ?: CaptureState.Undone(outcome.captureId)
                } else {
                    CaptureState.Error("Undo incomplete")
                }
            }

            is UndoApiOutcome.UnauthorizedDevice -> {
                queueManager.handleAuthFailureForUser(userId)
                val msg = "Watch link revoked. Link again."
                if (autoStartPairingOnUnauthorized) {
                    startPairingInBackground(errorMessage = msg)
                } else {
                    transitionToLinkRequired(errorMessage = msg)
                }
            }

            is UndoApiOutcome.GoogleAuthRequired -> {
                queueManager.handleGoogleAuthFailureForUser(userId, outcome.displaySummary)
                _state.value = CaptureState.ReconnectGoogle(
                    setupUrl = outcome.setupUrl,
                    displaySummary = outcome.displaySummary,
                )
            }

            is UndoApiOutcome.ApprovalRequired -> {
                _state.value = CaptureState.ApprovalRequired(
                    approval = outcome.approval,
                    pendingCaptureId = captureId,
                    isUndo = true,
                    originalClientCaptureId = null,
                    audioFilePath = null,
                    mimeType = null,
                    recordedAtIso = null,
                    timezone = null,
                )
            }

            is UndoApiOutcome.Error -> {
                _state.value = CaptureState.Error(outcome.displaySummary)
            }

            is UndoApiOutcome.RetryableError -> {
                _state.value = CaptureState.Error(outcome.message)
            }
        }
        return _state.value
    }

    private fun transitionToLinkRequired(errorMessage: String? = null) {
        previousAnswer = null
        reconnectCapture = null
        _state.value = CaptureState.LinkRequired(
            setupUrl = apiClient.setupPageUrl,
            pairingCode = null,
            statusMessage = "Waiting to start pairing...",
            isLoading = errorMessage == null,
            isExpired = false,
            errorMessage = errorMessage,
        )
    }
}
