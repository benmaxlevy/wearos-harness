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
    ) : CaptureState

    data class Answer(
        val clientCaptureId: String,
        val captureId: String,
        val text: String,
        val searchUsed: Boolean,
        val actionSummary: String?,
        val canUndo: Boolean,
        val fromHistory: Boolean = false,
        val historyTurns: List<ConversationTurn> = emptyList(),
        val searchSourceCount: Int? = null,
        val conversationId: String? = null,
        val undoAvailability: String? = null,
        val outcome: String? = null,
        val confirmedActionCount: Int? = null,
        val mcpActions: List<McpActionDto> = emptyList(),
        val actions: List<CaptureActionDto> = emptyList(),
    ) : CaptureState

    data class Confirmed(
        val captureId: String,
        val displaySummary: String,
        val displaySubtitle: String,
        val undoAvailability: String? = null,
        val outcome: String? = null,
        val confirmedActionCount: Int? = null,
        val mcpActions: List<McpActionDto> = emptyList(),
        val actions: List<CaptureActionDto> = emptyList(),
    ) : CaptureState

    data class UnknownOutcome(
        val displaySummary: String,
        val captureId: String? = null,
        val confirmedActionCount: Int? = null,
        val undoAvailability: String? = null,
        val actions: List<CaptureActionDto> = emptyList(),
        val mcpActions: List<McpActionDto> = emptyList(),
        val connectionName: String? = null,
        val toolName: String? = null,
    ) : CaptureState

    data class Declined(
        val providerName: String,
        val actionLabel: String,
        val displaySummary: String,
        val partialCaptureId: String? = null,
        val completedSummary: String? = null,
        val partialUndoAvailable: String? = null,
        val partialActions: List<CaptureActionDto> = emptyList(),
        val partialMcpActions: List<McpActionDto> = emptyList(),
    ) : CaptureState

    data class NoIntegrations(val setupUrl: String, val displaySummary: String) : CaptureState

    data class PartialUndo(
        val captureId: String,
        val revertedCount: Int,
        val remainingCount: Int,
        val irreversibleCount: Int,
        val displaySummary: String,
        val revertedSummary: String? = null,
        val irreversibleLabels: List<String> = emptyList(),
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
        val partialCapture: com.wearosharness.network.CaptureResponseDto? = null,
        val previousClientCaptureId: String? = null,
    ) : CaptureState

    data class QueuedOffline(
        val clientCaptureId: String,
    ) : CaptureState

    data class ReconnectGoogle(
        val setupUrl: String,
        val displaySummary: String,
        val partialCompletedSummary: String? = null,
    ) : CaptureState

    data class ReconnectIntegration(
        val setupUrl: String,
        val providerName: String,
        val displaySummary: String,
        val retryClientCaptureId: String?,
        val isUndo: Boolean = false,
        val connectionId: String? = null,
        val partialCompletedSummary: String? = null,
    ) : CaptureState

    data class Error(
        val message: String,
        val canRetryLink: Boolean = false,
    ) : CaptureState
}
