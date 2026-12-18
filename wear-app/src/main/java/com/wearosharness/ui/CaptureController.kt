package com.wearosharness.ui

import com.wearosharness.auth.DeviceCredentialStore
import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.CaptureQueueManager
import com.wearosharness.data.QueueSyncOutcome
import com.wearosharness.data.UnreadAnswerEntity
import com.wearosharness.network.ApprovalDecisionHeader
import com.wearosharness.network.CaptureApiOutcome
import com.wearosharness.network.PairingPollResult
import com.wearosharness.network.PairingStartResult
import com.wearosharness.network.UndoApiOutcome
import com.wearosharness.network.WorkerApiClient
import com.wearosharness.network.HistoryResult
import com.wearosharness.network.ConversationTurn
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
    private var historyGeneration = 0
    private var unreadAnswers: List<UnreadAnswerEntity> = emptyList()
    private var lastPendingCount = 0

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
        lastPendingCount = pendingCount
        unreadAnswers = queueManager.unreadForUser(credential.userId)
        _state.value = CaptureState.Ready(
            deviceLabel = credential.label.ifBlank { deviceLabel },
            userId = credential.userId,
            pendingCount = pendingCount,
            hasUnread = unreadAnswers.isNotEmpty(),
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
                    unreadAnswers = queueManager.unreadForUser(credential.userId)
                    val pendingCount = queueManager.pendingCountForActiveUser()
                    lastPendingCount = pendingCount
                    if (pendingCount > 0) {
                        enqueueBackgroundSync()
                    }
                    _state.value = CaptureState.Ready(
                        deviceLabel = credential.label,
                        userId = credential.userId,
                        pendingCount = pendingCount,
                        hasUnread = unreadAnswers.isNotEmpty(),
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

        historyGeneration++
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
                pendingCount = lastPendingCount,
                hasUnread = unreadAnswers.isNotEmpty(),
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
        lastPendingCount = queueManager.pendingCountForActiveUser()

        if (!isOnlineProvider()) {
            enqueueBackgroundSync()
            _state.value = CaptureState.QueuedOffline(clientCaptureId)
            return _state.value
        }

        val bytes = readAudioBytes(audioFilePath)
        if (bytes == null || bytes.isEmpty()) {
            queueManager.markPermanentFailure(clientCaptureId, audioFilePath, "Empty audio")
            lastPendingCount = queueManager.pendingCountForActiveUser()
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
                lastPendingCount = 0
                unreadAnswers = queueManager.unreadForUser(credential.userId)
                _state.value = CaptureState.Ready(
                    deviceLabel = credential.label.ifBlank { deviceLabel },
                    userId = credential.userId,
                    pendingCount = 0,
                    hasUnread = unreadAnswers.isNotEmpty(),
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

    suspend fun openHistory(loadMore: Boolean = false) {
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) { transitionToLinkRequired(); return }
        val existing = if (loadMore) _state.value as? CaptureState.HistoryList else null
        if (loadMore && (existing?.nextCursor == null || existing.loadingMore)) return
        val generation = ++historyGeneration
        _state.value = existing?.copy(loadingMore = true, pageError = false) ?: CaptureState.HistoryLoading
        val result = apiClient.listConversations(credential.deviceToken, existing?.nextCursor)
        val unread = queueManager.unreadForUser(credential.userId)
        if (generation != historyGeneration || credentialStore.getCredential()?.deviceToken != credential.deviceToken) return
        unreadAnswers = unread
        when (result) {
            is HistoryResult.Success -> _state.value = CaptureState.HistoryList(
                (existing?.conversations.orEmpty() + result.value.conversations).distinctBy { it.id }, result.value.nextCursor,
                unreadConversationIds = unread.map { it.conversationId }.toSet())
            HistoryResult.Unauthorized -> historyUnauthorized(credential.userId)
            else -> _state.value = existing?.copy(loadingMore = false, pageError = true) ?: CaptureState.HistoryUnavailable()
        }
    }

    suspend fun openConversation(id: String) {
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) { transitionToLinkRequired(); return }
        val generation = ++historyGeneration
        _state.value = CaptureState.HistoryLoading
        val result = apiClient.getConversation(credential.deviceToken, id)
        if (generation != historyGeneration || credentialStore.getCredential()?.deviceToken != credential.deviceToken) return
        when (result) {
            is HistoryResult.Success -> {
                val turns = result.value.turns.asReversed()
                val latest = turns.firstOrNull()
                if (latest != null) {
                    queueManager.markAnswersRead(credential.userId, result.value.id, turns.map { it.clientCaptureId })
                    unreadAnswers = queueManager.unreadForUser(credential.userId)
                    if (generation != historyGeneration || credentialStore.getCredential()?.deviceToken != credential.deviceToken) return
                }
                _state.value = if (latest == null) CaptureState.ConversationUnavailable else CaptureState.Answer(
                    clientCaptureId = latest.clientCaptureId, captureId = "", text = latest.answer ?: "",
                    searchUsed = latest.searchUsed, actionSummary = latest.actions.takeIf { it.isNotEmpty() }?.joinToString { it.title },
                    canUndo = false, fromHistory = true, historyTurns = turns, searchSourceCount = latest.searchSourceCount, conversationId = result.value.id)
            }
            HistoryResult.Unauthorized -> historyUnauthorized(credential.userId)
            HistoryResult.NotFound -> {
                queueManager.markConversationRead(credential.userId, id)
                unreadAnswers = queueManager.unreadForUser(credential.userId)
                if (generation != historyGeneration || credentialStore.getCredential()?.deviceToken != credential.deviceToken) return
                _state.value = CaptureState.ConversationUnavailable
            }
            HistoryResult.Unavailable -> _state.value = CaptureState.HistoryUnavailable(id)
        }
    }

    private suspend fun historyUnauthorized(userId: String) {
        queueManager.handleAuthFailureForUser(userId)
        if (autoStartPairingOnUnauthorized) startPairingInBackground("Watch link revoked. Link again.")
        else transitionToLinkRequired("Watch link revoked. Link again.")
    }

    fun dismissHistory() {
        historyGeneration++
        previousAnswer = null
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) transitionToLinkRequired()
        else _state.value = CaptureState.Ready(
            deviceLabel = credential.label.ifBlank { deviceLabel },
            userId = credential.userId,
            pendingCount = lastPendingCount,
            hasUnread = unreadAnswers.isNotEmpty(),
        )
    }

    fun dismissAnswer() {
        if ((_state.value as? CaptureState.Answer)?.fromHistory == true) {
            previousAnswer = null
            scope.launch { openHistory() }
        } else dismissHistory()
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
                lastPendingCount = queueManager.pendingCountForActiveUser()
                val response = outcome.response
                _state.value = if (!response.answer.isNullOrBlank() || (previousAnswer?.fromHistory == true && response.actions.isNotEmpty())) {
                    CaptureState.Answer(clientCaptureId, response.captureId, response.answer.orEmpty(),
                        response.searchUsed, response.displaySummary.takeIf { response.actions.isNotEmpty() },
                        response.actions.any { it.op in listOf("create", "update", "delete") },
                        previousAnswer?.fromHistory ?: false,
                        if (previousAnswer?.fromHistory == true) listOf(ConversationTurn(clientCaptureId, response.transcript,
                            response.answer, recordedAtIso, response.actions, response.searchUsed, response.searchSourceCount)) + previousAnswer!!.historyTurns
                        else emptyList(), response.searchSourceCount, response.conversationId ?: previousAnswer?.conversationId)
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
                lastPendingCount = queueManager.pendingCountForActiveUser()
                _state.value = CaptureState.ReconnectGoogle(
                    setupUrl = outcome.setupUrl,
                    displaySummary = outcome.displaySummary,
                )
            }

            is CaptureApiOutcome.ApprovalRequired -> {
                queueManager.markApprovalRequired(clientCaptureId, outcome.displaySummary)
                lastPendingCount = queueManager.pendingCountForActiveUser()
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
                lastPendingCount = queueManager.pendingCountForActiveUser()
                val message = if (outcome.errorCode == "approval_denied") "Action declined" else outcome.displaySummary
                _state.value = CaptureState.Error(message)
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
                    val updated = previousAnswer?.takeIf { it.captureId == captureId }?.let { prev ->
                        val updatedTurns = if (prev.fromHistory && prev.historyTurns.isNotEmpty()) {
                            listOf(prev.historyTurns.first().copy(actions = emptyList())) + prev.historyTurns.drop(1)
                        } else {
                            prev.historyTurns
                        }
                        prev.copy(canUndo = false, actionSummary = "Undone", historyTurns = updatedTurns)
                    }
                    if (updated != null) {
                        previousAnswer = updated
                        updated
                    } else {
                        CaptureState.Undone(outcome.captureId)
                    }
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
                val message = if (outcome.errorCode == "approval_denied") "Action declined" else outcome.displaySummary
                _state.value = CaptureState.Error(message)
            }

            is UndoApiOutcome.RetryableError -> {
                _state.value = CaptureState.Error(outcome.message)
            }
        }
        return _state.value
    }

    private fun transitionToLinkRequired(errorMessage: String? = null) {
        unreadAnswers = emptyList()
        lastPendingCount = 0
        historyGeneration++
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
