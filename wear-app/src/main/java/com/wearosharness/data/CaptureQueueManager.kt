package com.wearosharness.data

import com.wearosharness.auth.DeviceCredentialStore
import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.network.CaptureApiOutcome
import com.wearosharness.network.StopCaptureOutcome
import com.wearosharness.network.WorkerApiClient
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.File

data class QueueSyncState(
    val isSyncing: Boolean = false,
    val completedVersion: Long = 0L,
    val lastOutcome: QueueSyncOutcome? = null,
)

sealed interface QueueSyncOutcome {
    data class Completed(val uploadedCount: Int, val failedPermanentCount: Int) : QueueSyncOutcome
    data class RetryLater(val message: String, val uploadedCount: Int) : QueueSyncOutcome
    data object LinkRequired : QueueSyncOutcome
    data class AuthRevoked(val uploadedCount: Int) : QueueSyncOutcome
    data class GoogleAuthRequired(
        val setupUrl: String,
        val displaySummary: String,
        val uploadedCount: Int,
        val connectionId: String? = null,
        val connectionName: String? = null,
        val providerName: String? = null,
        val clientCaptureId: String? = null,
    ) : QueueSyncOutcome
}

/**
 * Coordinates per-account capture persistence, auth isolation across relinks,
 * and background queue synchronization.
 */
class CaptureQueueManager(
    private val credentialStore: DeviceCredentialStore,
    private val dao: PendingCaptureDao,
    private val apiClient: WorkerApiClient,
    private val readAudioBytes: (String) -> ByteArray? = { path ->
        File(path).takeIf { it.exists() && it.isFile }?.readBytes()
    },
    private val deleteAudioFile: (String) -> Unit = { path ->
        File(path).delete()
    },
    private val nowEpochMs: () -> Long = { System.currentTimeMillis() },
    private val syncMutex: Mutex = sharedSyncMutex,
    private val syncState: MutableStateFlow<QueueSyncState> =
        if (syncMutex === sharedSyncMutex) sharedSyncState else MutableStateFlow(QueueSyncState()),
) {
    val syncStateFlow: StateFlow<QueueSyncState> get() = syncState.asStateFlow()
    /**
     * Persists a capture before any upload attempt, binding [PendingCaptureEntity.ownerUserId]
     * to the currently linked account.
     */
    suspend fun enqueueRecording(
        clientCaptureId: String,
        audioFilePath: String,
        mimeType: String,
        recordedAtIso: String,
        timezone: String,
        previousClientCaptureId: String? = null,
    ): PendingCaptureEntity? {
        val credential = credentialStore.getCredential() ?: return null
        if (credentialStore.isAuthPaused()) return null

        val entity = PendingCaptureEntity(
            clientCaptureId = clientCaptureId,
            audioFilePath = audioFilePath,
            mimeType = mimeType,
            recordedAtIso = recordedAtIso,
            timezone = timezone,
            previousClientCaptureId = previousClientCaptureId,
            ownerUserId = credential.userId,
            status = CaptureSyncStatus.QUEUED.name,
            lastError = null,
            createdAtEpochMs = nowEpochMs(),
        )
        dao.upsert(entity)
        return entity
    }

    suspend fun markUploaded(clientCaptureId: String, audioFilePath: String) {
        dao.deleteById(clientCaptureId)
        deleteAudioFile(audioFilePath)
    }

    suspend fun markPermanentFailure(
        clientCaptureId: String,
        audioFilePath: String,
        errorMessage: String,
    ) {
        dao.updateStatus(
            clientCaptureId = clientCaptureId,
            status = CaptureSyncStatus.FAILED_PERMANENT.name,
            lastError = errorMessage,
        )
        deleteAudioFile(audioFilePath)
    }

    suspend fun markApprovalRequired(clientCaptureId: String, errorMessage: String) {
        dao.updateStatus(
            clientCaptureId = clientCaptureId,
            status = CaptureSyncStatus.APPROVAL_REQUIRED.name,
            lastError = errorMessage,
        )
    }

    suspend fun markUnknownOutcome(clientCaptureId: String, errorMessage: String) {
        dao.updateStatus(clientCaptureId, CaptureSyncStatus.UNKNOWN_OUTCOME.name, errorMessage)
    }

    suspend fun markStopPending(
        clientCaptureId: String,
        ownerUserId: String,
        audioFilePath: String? = null,
        mimeType: String = "audio/mp4",
        recordedAtIso: String = "",
        timezone: String = "UTC",
        transcript: String? = null,
        lastError: String? = "Stop pending",
    ): PendingCaptureEntity? {
        val existing = dao.getById(clientCaptureId)
        if (existing != null && existing.ownerUserId != ownerUserId) {
            return null
        }
        val resolvedTranscript = transcript?.takeIf { it.isNotBlank() } ?: existing?.transcript
        if (existing != null) {
            dao.updateStopPending(
                clientCaptureId = clientCaptureId,
                status = CaptureSyncStatus.STOP_PENDING.name,
                lastError = lastError,
                transcript = resolvedTranscript,
            )
        } else {
            dao.upsert(
                PendingCaptureEntity(
                    clientCaptureId = clientCaptureId,
                    audioFilePath = audioFilePath.orEmpty(),
                    mimeType = mimeType,
                    recordedAtIso = recordedAtIso,
                    timezone = timezone,
                    ownerUserId = ownerUserId,
                    status = CaptureSyncStatus.STOP_PENDING.name,
                    lastError = lastError,
                    createdAtEpochMs = nowEpochMs(),
                    transcript = resolvedTranscript,
                ),
            )
        }
        val pathToDelete = audioFilePath?.takeIf { it.isNotBlank() }
            ?: existing?.audioFilePath?.takeIf { it.isNotBlank() }
        if (pathToDelete != null) {
            deleteAudioFile(pathToDelete)
        }
        return dao.getById(clientCaptureId)
    }

    suspend fun stopPendingForUser(userId: String): List<PendingCaptureEntity> =
        dao.getByOwnerAndStatuses(userId, listOf(CaptureSyncStatus.STOP_PENDING.name))

    suspend fun recordCompletedStopRace(
        ownerUserId: String,
        clientCaptureId: String,
        conversationId: String?,
        audioFilePath: String? = null,
    ) {
        val pending = dao.getById(clientCaptureId)
        if (pending != null && pending.ownerUserId != ownerUserId) return
        if (conversationId != null) {
            dao.insertUnread(UnreadAnswerEntity(ownerUserId, clientCaptureId, conversationId))
        }
        if (pending != null) {
            dao.deleteById(clientCaptureId)
        }
        val pathToDelete = audioFilePath?.takeIf { it.isNotBlank() }
            ?: pending?.audioFilePath?.takeIf { it.isNotBlank() }
        if (pathToDelete != null) {
            deleteAudioFile(pathToDelete)
        }
    }

    suspend fun handleAuthFailureForUser(userId: String) {
        credentialStore.markAuthRevoked()
        dao.updateStatusForOwner(
            ownerUserId = userId,
            fromStatus = CaptureSyncStatus.QUEUED.name,
            toStatus = CaptureSyncStatus.PAUSED_AUTH.name,
            lastError = "Device authorization revoked",
        )
    }

    suspend fun handleGoogleAuthFailureForUser(userId: String, displaySummary: String) {
        dao.updateStatusForOwner(
            ownerUserId = userId,
            fromStatus = CaptureSyncStatus.QUEUED.name,
            toStatus = CaptureSyncStatus.PAUSED_GOOGLE_AUTH.name,
            lastError = displaySummary,
        )
    }

    suspend fun handleIntegrationAuthFailure(
        clientCaptureId: String,
        displaySummary: String,
        connectionId: String? = null,
        connectionName: String? = null,
    ) {
        dao.updateAuthPaused(
            clientCaptureId = clientCaptureId,
            status = CaptureSyncStatus.PAUSED_GOOGLE_AUTH.name,
            lastError = displaySummary,
            connectionId = connectionId,
            connectionName = connectionName,
        )
    }

    suspend fun resumeIntegrationCapture(clientCaptureId: String) {
        dao.updateAuthPaused(
            clientCaptureId = clientCaptureId,
            status = CaptureSyncStatus.QUEUED.name,
            lastError = null,
            connectionId = null,
            connectionName = null,
        )
    }

    suspend fun onConnectionReconnected(userId: String, connectionId: String) {
        dao.updateStatusForOwnerAndConnection(
            ownerUserId = userId,
            fromStatus = CaptureSyncStatus.PAUSED_GOOGLE_AUTH.name,
            toStatus = CaptureSyncStatus.QUEUED.name,
            connectionId = connectionId,
            lastError = null,
        )
    }

    /**
     * Saves [newCredential] and resumes ONLY captures belonging to `newCredential.userId`.
     * Captures recorded under any other `ownerUserId` remain paused and isolated.
     */
    suspend fun onRelinked(newCredential: StoredDeviceCredential) {
        credentialStore.saveCredential(newCredential)
        dao.updateStatusForOwner(
            ownerUserId = newCredential.userId,
            fromStatus = CaptureSyncStatus.PAUSED_AUTH.name,
            toStatus = CaptureSyncStatus.QUEUED.name,
            lastError = null,
        )
    }

    suspend fun onGoogleReconnected(userId: String) {
        dao.updateLegacyStatusForOwner(
            ownerUserId = userId,
            fromStatus = CaptureSyncStatus.PAUSED_GOOGLE_AUTH.name,
            toStatus = CaptureSyncStatus.QUEUED.name,
            lastError = null,
        )
    }

    suspend fun pendingCountForActiveUser(): Int {
        val credential = credentialStore.getCredential() ?: return 0
        return dao.countForOwnerAndStatuses(
            ownerUserId = credential.userId,
            statuses = listOf(CaptureSyncStatus.QUEUED.name),
        )
    }

    suspend fun approvalRequiredForUser(userId: String): List<PendingCaptureEntity> =
        dao.getByOwnerAndStatuses(userId, listOf(CaptureSyncStatus.APPROVAL_REQUIRED.name))

    suspend fun pausedAuthForUser(userId: String): List<PendingCaptureEntity> =
        dao.getByOwnerAndStatuses(userId, listOf(CaptureSyncStatus.PAUSED_GOOGLE_AUTH.name))

    suspend fun unreadForUser(userId: String): List<UnreadAnswerEntity> = dao.getUnread(userId)

    suspend fun markAnswersRead(userId: String, conversationId: String, captureIds: List<String>) {
        if (captureIds.isNotEmpty()) dao.markAnswersRead(userId, conversationId, captureIds)
    }

    suspend fun markConversationRead(userId: String, conversationId: String) {
        dao.markConversationRead(userId, conversationId)
    }

    /**
     * Runs [syncPendingCaptures] if no other sync sharing [syncMutex] is currently in flight.
     * Returns `null` when another sync already holds the lock.
     */
    suspend fun syncPendingCapturesIfIdle(): QueueSyncOutcome? {
        if (!syncMutex.tryLock()) return null
        return try {
            runTrackedSync()
        } finally {
            syncMutex.unlock()
        }
    }

    /**
     * Runs [syncPendingCaptures] if no other sync holds [syncMutex]. If another sync
     * is already in flight, suspends until it releases [syncMutex] and returns that
     * sync's outcome (or `null` if the lock was held outside tracked sync).
     */
    suspend fun syncPendingCapturesOrAwait(): QueueSyncOutcome? {
        val versionBefore = syncState.value.completedVersion
        if (syncMutex.tryLock()) {
            return try {
                runTrackedSync()
            } finally {
                syncMutex.unlock()
            }
        }
        syncMutex.withLock { }
        val after = syncState.value
        return if (after.completedVersion != versionBefore) after.lastOutcome else null
    }

    private suspend fun runTrackedSync(): QueueSyncOutcome {
        val versionBefore = syncState.value.completedVersion
        syncState.value = QueueSyncState(
            isSyncing = true,
            completedVersion = versionBefore,
            lastOutcome = null,
        )
        var outcome: QueueSyncOutcome? = null
        return try {
            syncPendingCaptures().also { outcome = it }
        } finally {
            syncState.value = QueueSyncState(
                isSyncing = false,
                completedVersion = versionBefore + 1L,
                lastOutcome = outcome,
            )
        }
    }

    /**
     * Uploads queued captures owned by the currently linked account only.
     */
    suspend fun syncPendingCaptures(): QueueSyncOutcome {
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            return QueueSyncOutcome.LinkRequired
        }

        var uploadedCount = 0
        var failedPermanentCount = 0

        val stopPending = dao.getByOwnerAndStatuses(
            ownerUserId = credential.userId,
            statuses = listOf(CaptureSyncStatus.STOP_PENDING.name),
        )
        for (item in stopPending) {
            if (item.ownerUserId != credential.userId) continue
            when (val stopOutcome = apiClient.stopCapture(credential.deviceToken, item.clientCaptureId)) {
                is StopCaptureOutcome.Settled -> {
                    when (val captureOutcome = stopOutcome.outcome) {
                        is CaptureApiOutcome.Success -> {
                            val response = captureOutcome.response
                            if (response.outcome == "stopped") {
                                dao.deleteById(item.clientCaptureId)
                                if (item.audioFilePath.isNotBlank()) deleteAudioFile(item.audioFilePath)
                            } else if (response.outcome == "unknown" || response.errorCode == "write_outcome_unknown") {
                                markUnknownOutcome(item.clientCaptureId, response.displaySummary)
                                if (item.audioFilePath.isNotBlank()) deleteAudioFile(item.audioFilePath)
                                failedPermanentCount++
                            } else if (response.outcome == "failed") {
                                markPermanentFailure(
                                    clientCaptureId = item.clientCaptureId,
                                    audioFilePath = item.audioFilePath,
                                    errorMessage = response.displaySummary.ifBlank { "Integration error" },
                                )
                                failedPermanentCount++
                            } else {
                                val answer = response.answer
                                val conversationId = response.conversationId
                                if (!answer.isNullOrBlank() && conversationId.isNullOrBlank()) {
                                    return QueueSyncOutcome.RetryLater("Answer has no conversation reference", uploadedCount)
                                }
                                recordCompletedStopRace(
                                    ownerUserId = item.ownerUserId,
                                    clientCaptureId = item.clientCaptureId,
                                    conversationId = conversationId.takeIf { !answer.isNullOrBlank() },
                                    audioFilePath = item.audioFilePath,
                                )
                                uploadedCount++
                            }
                        }
                        is CaptureApiOutcome.UnauthorizedDevice -> {
                            handleAuthFailureForUser(credential.userId)
                            return QueueSyncOutcome.AuthRevoked(uploadedCount)
                        }
                        is CaptureApiOutcome.GoogleAuthRequired,
                        is CaptureApiOutcome.ApprovalRequired -> {
                            dao.deleteById(item.clientCaptureId)
                            if (item.audioFilePath.isNotBlank()) deleteAudioFile(item.audioFilePath)
                            failedPermanentCount++
                        }
                        is CaptureApiOutcome.PermanentError -> {
                            if (captureOutcome.errorCode == "write_outcome_unknown") {
                                markUnknownOutcome(item.clientCaptureId, captureOutcome.displaySummary)
                                if (item.audioFilePath.isNotBlank()) deleteAudioFile(item.audioFilePath)
                            } else {
                                markPermanentFailure(
                                    clientCaptureId = item.clientCaptureId,
                                    audioFilePath = item.audioFilePath,
                                    errorMessage = captureOutcome.displaySummary,
                                )
                            }
                            failedPermanentCount++
                        }
                        is CaptureApiOutcome.RetryableError -> {
                            dao.updateStatus(
                                clientCaptureId = item.clientCaptureId,
                                status = CaptureSyncStatus.STOP_PENDING.name,
                                lastError = captureOutcome.message,
                            )
                            return QueueSyncOutcome.RetryLater(captureOutcome.message, uploadedCount)
                        }
                    }
                }
                is StopCaptureOutcome.Pending -> {
                    dao.updateStatus(
                        clientCaptureId = item.clientCaptureId,
                        status = CaptureSyncStatus.STOP_PENDING.name,
                        lastError = "Stop pending",
                    )
                    return QueueSyncOutcome.RetryLater("Stop pending", uploadedCount)
                }
                is StopCaptureOutcome.RetryableError -> {
                    dao.updateStatus(
                        clientCaptureId = item.clientCaptureId,
                        status = CaptureSyncStatus.STOP_PENDING.name,
                        lastError = stopOutcome.message,
                    )
                    return QueueSyncOutcome.RetryLater(stopOutcome.message, uploadedCount)
                }
                is StopCaptureOutcome.Unauthorized -> {
                    handleAuthFailureForUser(credential.userId)
                    return QueueSyncOutcome.AuthRevoked(uploadedCount)
                }
                is StopCaptureOutcome.NotFound -> {
                    dao.deleteById(item.clientCaptureId)
                    if (item.audioFilePath.isNotBlank()) deleteAudioFile(item.audioFilePath)
                }
                is StopCaptureOutcome.PermanentError -> {
                    markPermanentFailure(
                        clientCaptureId = item.clientCaptureId,
                        audioFilePath = item.audioFilePath,
                        errorMessage = stopOutcome.message,
                    )
                    failedPermanentCount++
                }
            }
        }

        val pending = dao.getByOwnerAndStatuses(
            ownerUserId = credential.userId,
            statuses = listOf(CaptureSyncStatus.QUEUED.name),
        )

        for (item in pending) {
            val latest = dao.getById(item.clientCaptureId)
            if (latest == null || latest.ownerUserId != credential.userId || latest.status != CaptureSyncStatus.QUEUED.name) {
                continue
            }
            val audioBytes = readAudioBytes(item.audioFilePath)
            if (audioBytes == null || audioBytes.isEmpty()) {
                dao.updateStatus(
                    clientCaptureId = item.clientCaptureId,
                    status = CaptureSyncStatus.FAILED_PERMANENT.name,
                    lastError = "Audio file missing",
                )
                failedPermanentCount++
                continue
            }

            when (
                val outcome = apiClient.uploadCapture(
                    deviceToken = credential.deviceToken,
                    audioBytes = audioBytes,
                    mimeType = item.mimeType,
                    recordedAtIso = item.recordedAtIso,
                    timezone = item.timezone,
                    previousClientCaptureId = item.previousClientCaptureId,
                    clientCaptureId = item.clientCaptureId,
                )
            ) {
                is CaptureApiOutcome.Success -> {
                    if (outcome.response.outcome == "unknown" || outcome.response.errorCode == "write_outcome_unknown") {
                        markUnknownOutcome(item.clientCaptureId, outcome.response.displaySummary)
                        failedPermanentCount++
                        continue
                    }
                    if (outcome.response.outcome == "failed") {
                        markPermanentFailure(
                            clientCaptureId = item.clientCaptureId,
                            audioFilePath = item.audioFilePath,
                            errorMessage = outcome.response.displaySummary.ifBlank { "Integration error" },
                        )
                        failedPermanentCount++
                        continue
                    }
                    val answer = outcome.response.answer
                    val conversationId = outcome.response.conversationId
                    if (!answer.isNullOrBlank() && conversationId.isNullOrBlank()) {
                        return QueueSyncOutcome.RetryLater("Answer has no conversation reference", uploadedCount)
                    }
                    dao.completeBackgroundCapture(item.ownerUserId, item.clientCaptureId,
                        conversationId.takeIf { !answer.isNullOrBlank() })
                    deleteAudioFile(item.audioFilePath)
                    uploadedCount++
                }

                is CaptureApiOutcome.UnauthorizedDevice -> {
                    handleAuthFailureForUser(credential.userId)
                    return QueueSyncOutcome.AuthRevoked(uploadedCount)
                }

                is CaptureApiOutcome.GoogleAuthRequired -> {
                    if (outcome.connectionId != null) {
                        handleIntegrationAuthFailure(
                            clientCaptureId = item.clientCaptureId,
                            displaySummary = outcome.displaySummary,
                            connectionId = outcome.connectionId,
                            connectionName = outcome.connectionName,
                        )
                    } else {
                        handleGoogleAuthFailureForUser(credential.userId, outcome.displaySummary)
                    }
                    return QueueSyncOutcome.GoogleAuthRequired(
                        setupUrl = outcome.setupUrl,
                        displaySummary = outcome.displaySummary,
                        uploadedCount = uploadedCount,
                        connectionId = outcome.connectionId,
                        connectionName = outcome.connectionName,
                        providerName = outcome.providerName,
                        clientCaptureId = item.clientCaptureId,
                    )
                }

                is CaptureApiOutcome.ApprovalRequired -> {
                    markApprovalRequired(item.clientCaptureId, outcome.displaySummary)
                }

                is CaptureApiOutcome.PermanentError -> {
                    if (outcome.errorCode == "write_outcome_unknown") {
                        markUnknownOutcome(item.clientCaptureId, outcome.displaySummary)
                    } else {
                        markPermanentFailure(
                            clientCaptureId = item.clientCaptureId,
                            audioFilePath = item.audioFilePath,
                            errorMessage = outcome.displaySummary,
                        )
                    }
                    failedPermanentCount++
                }

                is CaptureApiOutcome.RetryableError -> {
                    dao.updateStatus(
                        clientCaptureId = item.clientCaptureId,
                        status = CaptureSyncStatus.QUEUED.name,
                        lastError = outcome.message,
                    )
                    return QueueSyncOutcome.RetryLater(
                        message = outcome.message,
                        uploadedCount = uploadedCount,
                    )
                }
            }
        }

        return QueueSyncOutcome.Completed(
            uploadedCount = uploadedCount,
            failedPermanentCount = failedPermanentCount,
        )
    }

    companion object {
        private val sharedSyncMutex = Mutex()
        private val sharedSyncState = MutableStateFlow(QueueSyncState())
        private val endpointSync = mutableMapOf<String, Pair<Mutex, MutableStateFlow<QueueSyncState>>>()
        val sharedSyncStateFlow: StateFlow<QueueSyncState> = sharedSyncState.asStateFlow()

        @Synchronized
        fun forEndpoint(endpoint: String, credentialStore: DeviceCredentialStore, dao: PendingCaptureDao, apiClient: WorkerApiClient): CaptureQueueManager {
            val key = com.wearosharness.settings.normalizeEndpoint(endpoint)
            val (mutex, state) = endpointSync.getOrPut(key) { Mutex() to MutableStateFlow(QueueSyncState()) }
            return CaptureQueueManager(credentialStore, dao, apiClient, syncMutex = mutex, syncState = state)
        }
    }
}
