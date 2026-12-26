package com.wearosharness.ui

import com.wearosharness.network.ApprovalPromptDto
import com.wearosharness.network.ConversationSummary
import com.wearosharness.network.ConversationTurn
import com.wearosharness.network.McpActionDto
import com.wearosharness.network.CaptureActionDto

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
        val hasUnread: Boolean = false,
        val pausedAuthCount: Int = 0,
        val isSyncingQueued: Boolean = false,
        val queueSyncError: String? = null,
    ) : CaptureState

    data object HistoryLoading : CaptureState
    data class HistoryList(val conversations: List<ConversationSummary>, val nextCursor: String?, val loadingMore: Boolean = false, val pageError: Boolean = false, val unreadConversationIds: Set<String> = emptySet()) : CaptureState
    data class HistoryUnavailable(val conversationId: String? = null) : CaptureState
    data object ConversationUnavailable : CaptureState

    data class Recording(
        val clientCaptureId: String,
        val recordedAtIso: String,
        val timezone: String,
        val elapsedSeconds: Int = 0,
        val isFollowUp: Boolean = false,
        val isCalibrating: Boolean = false,
        val sendProgress: Float = 0f,
        val cancelProgress: Float = 0f,
    ) : CaptureState

    data class Uploading(
        val clientCaptureId: String,
        val transcript: String? = null,
        val stageLabel: String? = null,
    ) : CaptureState

    data class StreamingAnswer(
        val clientCaptureId: String,
        val partialText: String,
        val transcript: String? = null,
        val stageLabel: String? = null,
    ) : CaptureState

    data class Stopping(
        val clientCaptureId: String,
        val transcript: String? = null,
    ) : CaptureState

    data class StopPending(
        val clientCaptureId: String,
        val transcript: String? = null,
    ) : CaptureState

    data class Stopped(
        val clientCaptureId: String,
        val transcript: String? = null,
        val conversationId: String? = null,
        val actionSummary: String? = null,
        val confirmedActionCount: Int? = null,
        val actions: List<CaptureActionDto> = emptyList(),
        val mcpActions: List<McpActionDto> = emptyList(),
        val isOutcomeUnknown: Boolean = false,
        val errorMessage: String? = null,
    ) : CaptureState

    data class Answer(
        val clientCaptureId: String,
        val captureId: String,
        val text: String,
        val searchUsed: Boolean,
        val actionSummary: String?,
        val fromHistory: Boolean = false,
        val historyTurns: List<ConversationTurn> = emptyList(),
        val searchSourceCount: Int? = null,
        val memoryRecallCount: Int? = null,
        val conversationId: String? = null,
        val outcome: String? = null,
        val confirmedActionCount: Int? = null,
        val mcpActions: List<McpActionDto> = emptyList(),
        val actions: List<CaptureActionDto> = emptyList(),
        val transcript: String? = null,
        val errorCode: String? = null,
    ) : CaptureState

    data class Confirmed(
        val captureId: String,
        val displaySummary: String,
        val displaySubtitle: String,
        val outcome: String? = null,
        val confirmedActionCount: Int? = null,
        val mcpActions: List<McpActionDto> = emptyList(),
        val actions: List<CaptureActionDto> = emptyList(),
        val clientCaptureId: String = "",
    ) : CaptureState

    data class UnknownOutcome(
        val displaySummary: String,
        val captureId: String? = null,
        val confirmedActionCount: Int? = null,
        val actions: List<CaptureActionDto> = emptyList(),
        val mcpActions: List<McpActionDto> = emptyList(),
        val connectionName: String? = null,
        val toolName: String? = null,
    ) : CaptureState

    data class Declined(
        val providerName: String,
        val actionLabel: String,
        val displaySummary: String,
        val completedSummary: String? = null,
    ) : CaptureState

    data class NoIntegrations(val setupUrl: String, val displaySummary: String) : CaptureState

    data class ApprovalRequired(
        val approval: ApprovalPromptDto,
        val originalClientCaptureId: String?,
        val audioFilePath: String?,
        val mimeType: String?,
        val recordedAtIso: String?,
        val timezone: String?,
        val partialCapture: com.wearosharness.network.CaptureResponseDto? = null,
        val previousClientCaptureId: String? = null,
    ) : CaptureState

    data class QueuedOffline(
        val clientCaptureId: String,
        val reason: String? = null,
    ) : CaptureState

    data class ReconnectIntegration(
        val setupUrl: String,
        val providerName: String,
        val displaySummary: String,
        val retryClientCaptureId: String?,
        val connectionId: String? = null,
        val partialCompletedSummary: String? = null,
    ) : CaptureState

    data class Error(
        val message: String,
        val canRetryLink: Boolean = false,
        val detail: String? = null,
    ) : CaptureState
}
