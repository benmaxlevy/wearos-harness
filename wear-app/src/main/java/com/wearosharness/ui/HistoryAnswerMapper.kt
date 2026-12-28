package com.wearosharness.ui

import com.wearosharness.network.ConversationDetail
import com.wearosharness.network.WorkerApiClient

/** Maps the newest stored turn to the answer shown when opening a conversation. */
internal fun historyAnswer(detail: ConversationDetail): CaptureState.Answer? {
    val turns = detail.turns.asReversed()
    val latest = turns.firstOrNull() ?: return null
    val mcpWrites = latest.mcpActions.filter { !it.isReadOnly && !it.isError }
    val summary = when {
        latest.actions.isNotEmpty() -> latest.actions.joinToString { it.title }
        mcpWrites.isNotEmpty() -> mcpWrites.joinToString { formatActionLine(it) }
        else -> null
    }
    val isStopped = latest.outcome == "stopped"
    val sourceCount = if (isStopped || latest.answer.isNullOrBlank()) null
        else latest.sourceCount?.takeIf { it in 1..WorkerApiClient.MAX_SOURCE_COUNT }
    return CaptureState.Answer(
        clientCaptureId = latest.clientCaptureId,
        captureId = latest.captureId.orEmpty(),
        text = if (isStopped) STOPPED_DISPLAY_SUMMARY else latest.answer ?: "",
        actionSummary = summary,
        fromHistory = true,
        historyTurns = turns,
        memoryRecallCount = latest.memoryRecallCount,
        conversationId = detail.id,
        outcome = latest.outcome,
        confirmedActionCount = latest.confirmedActionCount,
        mcpActions = latest.mcpActions,
        actions = latest.actions,
        transcript = latest.question.takeIf { it.isNotBlank() },
        errorCode = latest.errorCode,
        sourceCount = sourceCount,
    )
}
