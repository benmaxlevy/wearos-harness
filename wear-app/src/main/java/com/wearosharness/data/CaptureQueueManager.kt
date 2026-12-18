package com.wearosharness.data

import com.wearosharness.auth.DeviceCredentialStore
import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.network.CaptureApiOutcome
import com.wearosharness.network.WorkerApiClient
import java.io.File

sealed interface QueueSyncOutcome {
    data class Completed(val uploadedCount: Int, val failedPermanentCount: Int) : QueueSyncOutcome
    data class RetryLater(val message: String, val uploadedCount: Int) : QueueSyncOutcome
    data object LinkRequired : QueueSyncOutcome
    data class AuthRevoked(val uploadedCount: Int) : QueueSyncOutcome
    data class GoogleAuthRequired(
        val setupUrl: String,
        val displaySummary: String,
        val uploadedCount: Int,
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
) {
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
        dao.updateStatusForOwner(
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

    suspend fun unreadForUser(userId: String): List<UnreadAnswerEntity> = dao.getUnread(userId)

    suspend fun markAnswersRead(userId: String, conversationId: String, captureIds: List<String>) {
        if (captureIds.isNotEmpty()) dao.markAnswersRead(userId, conversationId, captureIds)
    }

    suspend fun markConversationRead(userId: String, conversationId: String) {
        dao.markConversationRead(userId, conversationId)
    }

    /**
     * Uploads queued captures owned by the currently linked account only.
     */
    suspend fun syncPendingCaptures(): QueueSyncOutcome {
        val credential = credentialStore.getCredential()
        if (credential == null || credentialStore.isAuthPaused()) {
            return QueueSyncOutcome.LinkRequired
        }

        val pending = dao.getByOwnerAndStatuses(
            ownerUserId = credential.userId,
            statuses = listOf(CaptureSyncStatus.QUEUED.name),
        )

        var uploadedCount = 0
        var failedPermanentCount = 0

        for (item in pending) {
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
                    handleGoogleAuthFailureForUser(credential.userId, outcome.displaySummary)
                    return QueueSyncOutcome.GoogleAuthRequired(
                        setupUrl = outcome.setupUrl,
                        displaySummary = outcome.displaySummary,
                        uploadedCount = uploadedCount,
                    )
                }

                is CaptureApiOutcome.ApprovalRequired -> {
                    markApprovalRequired(item.clientCaptureId, outcome.displaySummary)
                }

                is CaptureApiOutcome.PermanentError -> {
                    markPermanentFailure(
                        clientCaptureId = item.clientCaptureId,
                        audioFilePath = item.audioFilePath,
                        errorMessage = outcome.displaySummary,
                    )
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
}
