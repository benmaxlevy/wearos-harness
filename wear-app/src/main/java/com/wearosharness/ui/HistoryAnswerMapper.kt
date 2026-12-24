package com.wearosharness.ui

import com.wearosharness.network.ConversationDetail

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
    return CaptureState.Answer(
        clientCaptureId = latest.clientCaptureId,
        captureId = latest.captureId.orEmpty(),
        text = latest.answer ?: "",
        searchUsed = latest.searchUsed,
        actionSummary = summary,
        fromHistory = true,
        historyTurns = turns,
        searchSourceCount = latest.searchSourceCount,
        memoryRecallCount = latest.memoryRecallCount,
        conversationId = detail.id,
        outcome = latest.outcome,
        confirmedActionCount = latest.confirmedActionCount,
        mcpActions = latest.mcpActions,
        actions = latest.actions,
    )
}
