package com.wearosharness.ui

import com.wearosharness.network.ApprovalPromptDto

sealed interface CaptureState {
    data class LinkRequired(
        val setupUrl: String,
        val pairingCode: String? = null,
        val statusMessage: String = "Preparing link code...",
        val isLoading: Boolean = true,
        val isExpired: Boolean = false,
        val errorMessage: String? = null,
    ) : CaptureState

    data class Ready(
        val deviceLabel: String,
        val userId: String,
        val pendingCount: Int = 0,
    ) : CaptureState

    data class Recording(
        val clientCaptureId: String,
        val recordedAtIso: String,
        val timezone: String,
        val elapsedSeconds: Int = 0,
        val isFollowUp: Boolean = false,
    ) : CaptureState

    data class Uploading(
        val clientCaptureId: String,
    ) : CaptureState

    data class Answer(
        val clientCaptureId: String,
        val captureId: String,
        val text: String,
        val searchUsed: Boolean,
        val actionSummary: String?,
        val canUndo: Boolean,
        val fromHistory: Boolean = false,
    ) : CaptureState

    data class Confirmed(
        val captureId: String,
        val displaySummary: String,
        val displaySubtitle: String,
    ) : CaptureState

    data class Undoing(
        val captureId: String,
    ) : CaptureState

    data class Undone(
        val captureId: String,
    ) : CaptureState

    data class ApprovalRequired(
        val approval: ApprovalPromptDto,
        val pendingCaptureId: String?,
        val isUndo: Boolean,
        val originalClientCaptureId: String?,
        val audioFilePath: String?,
        val mimeType: String?,
        val recordedAtIso: String?,
        val timezone: String?,
    ) : CaptureState

    data class QueuedOffline(
        val clientCaptureId: String,
    ) : CaptureState

    data class ReconnectGoogle(
        val setupUrl: String,
        val displaySummary: String,
    ) : CaptureState

    data class Error(
        val message: String,
        val canRetryLink: Boolean = false,
    ) : CaptureState
}
