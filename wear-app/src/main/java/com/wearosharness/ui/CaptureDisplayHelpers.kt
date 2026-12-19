package com.wearosharness.ui

import com.wearosharness.network.ApprovalPromptDto
import com.wearosharness.network.CaptureActionDto
import com.wearosharness.network.McpActionDto

private val RAW_TOOL_NAME_REGEX = Regex("^[a-zA-Z0-9_-]+$")
private val REVERSIBLE_OPS = setOf("create", "update", "delete")
private val SENSITIVE_PREVIEW_KEY_REGEX = Regex(
    "(^|_)(token|secret|password|passwd|pwd|api_?key|access_?key|private_?key|client_?secret|authorization|auth_?header|auth_?token|cookie|set_?cookie|credential|credentials|bearer|ssn|cvv|card_?number)(_|$)",
    RegexOption.IGNORE_CASE,
)
private val TECHNICAL_PREVIEW_KEY_REGEX = Regex(
    "(^|_)(uuid|guid|cursor|page_?token|page_?size|etag|hash|checksum|request_?state|time_?zone|timezone|use_?default_?reminders|override_?reminders|all_?day|event_?type|visibility|availability)(_|$)|(^|_)ids?$",
    RegexOption.IGNORE_CASE,
)

data class ConfirmedActionBreakdown(
    val reversibleActions: List<CaptureActionDto>,
    val irreversibleActions: List<CaptureActionDto>,
    val irreversibleMcpActions: List<McpActionDto>,
) {
    val hasIrreversible: Boolean
        get() = irreversibleActions.isNotEmpty() || irreversibleMcpActions.isNotEmpty()

    val isMixed: Boolean
        get() = reversibleActions.isNotEmpty() && hasIrreversible

    val totalConfirmedCount: Int
        get() = reversibleActions.size + irreversibleActions.size + irreversibleMcpActions.size
}

fun analyzeConfirmedActions(
    actions: List<CaptureActionDto>,
    mcpActions: List<McpActionDto>,
): ConfirmedActionBreakdown {
    val reversible = actions.filter { it.reversible ?: (it.op in REVERSIBLE_OPS) }
    val irreversibleRows = actions.filter { it.reversible == false }
    val irreversibleMcp = mcpActions.filter { !it.isReadOnly && !it.isError }
    return ConfirmedActionBreakdown(
        reversibleActions = reversible,
        irreversibleActions = irreversibleRows,
        irreversibleMcpActions = irreversibleMcp,
    )
}

fun isUndoExplicitlyAvailable(
    undoAvailability: String?,
    actions: List<CaptureActionDto>,
    mcpActions: List<McpActionDto> = emptyList(),
): Boolean = when (undoAvailability) {
    "available", "partial" -> true
    "unavailable" -> false
    else -> {
        val hasReversible = actions.any { it.reversible ?: (it.op in REVERSIBLE_OPS) }
        val hasIrreversibleMcp = mcpActions.any { !it.isReadOnly && !it.isError }
        hasReversible || (actions.isEmpty() && !hasIrreversibleMcp)
    }
}

fun isAnswerUndoAvailable(
    undoAvailability: String?,
    actions: List<CaptureActionDto>,
): Boolean = when (undoAvailability) {
    "available", "partial" -> true
    "unavailable" -> false
    else -> actions.any { it.reversible ?: (it.op in REVERSIBLE_OPS) }
}

fun formatPartialCompletedSummary(
    actions: List<CaptureActionDto>,
    mcpActions: List<McpActionDto>,
): String? {
    val breakdown = analyzeConfirmedActions(actions, mcpActions)
    if (breakdown.totalConfirmedCount == 0) return null
    return if (breakdown.totalConfirmedCount == 1) {
        actions.firstOrNull()?.let(::formatActionLine)
            ?: breakdown.irreversibleMcpActions.firstOrNull()?.let(::formatActionLine)
    } else {
        "${breakdown.totalConfirmedCount} earlier actions completed"
    }
}

fun shouldAutoDismissConfirmed(
    state: CaptureState.Confirmed,
    isMixed: Boolean,
    canUndo: Boolean,
): Boolean = !isMixed && canUndo && state.outcome != "partial"

fun humanizeToolName(raw: String): String {
    val cleaned = raw.trim().replace(Regex("[_-]+"), " ").replace(Regex("\\s+"), " ")
    if (cleaned.isEmpty()) return ""
    return cleaned.replaceFirstChar { it.uppercase() }
}

fun truncateForWatch(text: String, maxChars: Int = 72): String {
    val normalized = text.trim().replace(Regex("\\s+"), " ")
    return if (normalized.length <= maxChars) normalized
    else normalized.take((maxChars - 1).coerceAtLeast(1)).trimEnd() + "…"
}

fun formatActionLine(action: CaptureActionDto): String {
    val provider = action.connectionName?.takeIf { it.isNotBlank() }
        ?: action.provider?.takeIf { it.isNotBlank() }
        ?: action.backend?.takeIf { it.isNotBlank() && it != "mcp" }
        ?: action.domain.replaceFirstChar(Char::uppercase)
    val noun = when (action.domain) {
        "tasks" -> "Task"
        "calendar" -> "Event"
        "keep" -> "Note"
        else -> action.domain.replaceFirstChar(Char::uppercase)
    }
    val label = when (action.op) {
        "create" -> "$noun added"
        "update" -> "$noun updated"
        "delete" -> "$noun removed"
        else -> humanizeToolName(action.op).ifBlank { "Action completed" }
    }
    return truncateForWatch("$label · $provider")
}

fun formatActionLine(action: McpActionDto): String {
    val connection = action.connectionName.trim()
    val rawSummary = action.summary.trim()
    val looksLikeJson = rawSummary.startsWith("{") || rawSummary.startsWith("[")
    val strippedSummary = when {
        rawSummary.isBlank() || looksLikeJson -> humanizeToolName(action.toolName)
        connection.isNotEmpty() && rawSummary.startsWith("$connection: ", ignoreCase = true) ->
            rawSummary.substring(connection.length + 2).trim()
        else -> rawSummary
    }.ifBlank { humanizeToolName(action.toolName).ifBlank { "Action completed" } }
    val parts = listOf(strippedSummary, connection).filter { it.isNotBlank() }.distinct()
    return truncateForWatch(parts.joinToString(" · "))
}

fun formatRevertedSummary(action: CaptureActionDto): String {
    val noun = when (action.domain) {
        "tasks" -> "Task"
        "calendar" -> "Event"
        "keep" -> "Note"
        else -> "Action"
    }
    return when (action.op) {
        "create" -> "$noun removed"
        "update", "delete" -> "$noun restored"
        else -> "$noun undone"
    }
}

fun formatMixedUndoHint(undoAvailability: String?, reversibleActions: List<CaptureActionDto>): String =
    when {
        reversibleActions.size == 1 && reversibleActions.first().domain == "tasks" ->
            "Only the task can be undone."
        reversibleActions.size == 1 && reversibleActions.first().domain == "calendar" ->
            "Only the event can be undone."
        undoAvailability == "partial" -> "Only some actions can be undone."
        else -> "Only some actions can be undone."
    }

fun formatMixedUndoButton(reversibleActions: List<CaptureActionDto>): String =
    if (reversibleActions.size == 1) {
        when (reversibleActions.first().domain) {
            "tasks" -> "Undo task"
            "calendar" -> "Undo event"
            else -> "Undo"
        }
    } else {
        "Undo"
    }

fun formatDeclinedActionLabel(
    toolName: String?,
    approval: ApprovalPromptDto?,
    providerName: String,
): String {
    val candidate = approval?.actionLabel?.takeIf { it.isNotBlank() }
        ?.let { stripProviderPrefix(it, providerName) }
        ?: toolName?.takeIf { it.isNotBlank() }
        ?: approval?.tool?.takeIf { it.isNotBlank() }
        ?: ""
    if (candidate.isBlank()) return "Action not completed"
    val clean = if (RAW_TOOL_NAME_REGEX.matches(candidate)) {
        humanizeToolName(candidate)
    } else {
        candidate.trim()
    }
    return truncateForWatch("$clean not completed")
}

private fun stripProviderPrefix(text: String, provider: String): String {
    val trimmed = text.trim()
    return if (provider.isNotBlank() && trimmed.startsWith("$provider: ", ignoreCase = true)) {
        trimmed.substring(provider.length + 2).trim()
    } else {
        trimmed
    }
}

data class ApprovalDisplayCopy(
    val title: String,
    val primaryText: String,
    val detailText: String?,
    val argumentsPreview: String?,
)

private fun normalizePreviewKey(key: String): String =
    key.replace(Regex("([a-z0-9])([A-Z])"), "$1_$2")
        .replace(Regex("[^a-zA-Z0-9]+"), "_")
        .lowercase()

private fun isTechnicalPreviewKey(key: String): Boolean {
    val normalized = normalizePreviewKey(key)
    return key.startsWith("_") ||
        SENSITIVE_PREVIEW_KEY_REGEX.containsMatchIn(normalized) ||
        TECHNICAL_PREVIEW_KEY_REGEX.containsMatchIn(normalized)
}

private fun collectHumanPreviewValues(value: Any?, out: MutableList<String>) {
    when (value) {
        is String -> {
            val trimmed = value.trim()
            if (trimmed.isNotEmpty() &&
                !trimmed.equals("[REDACTED]", ignoreCase = true) &&
                !trimmed.equals("[TRUNCATED]", ignoreCase = true)
            ) {
                out.add(trimmed)
            }
        }
        is Number -> out.add(value.toString())
        is List<*> -> value.forEach { collectHumanPreviewValues(it, out) }
        is Map<*, *> -> value.forEach { (k, v) ->
            val key = k as? String ?: return@forEach
            if (!isTechnicalPreviewKey(key)) {
                collectHumanPreviewValues(v, out)
            }
        }
    }
}

private fun formatApprovalArgumentsPreview(approval: ApprovalPromptDto): String? {
    val raw = approval.argumentsPreview?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    val looksLikeJson = raw.startsWith("{") || raw.startsWith("[")
    if (!looksLikeJson) {
        return truncateForWatch(raw, maxChars = 96)
    }
    if (approval.redactedArguments.isEmpty()) return null
    val parts = mutableListOf<String>()
    collectHumanPreviewValues(approval.redactedArguments, parts)
    val joined = parts.joinToString(" · ").trim()
    return joined.takeIf { it.isNotEmpty() }?.let { truncateForWatch(it, maxChars = 96) }
}

fun formatApprovalDisplayCopy(approval: ApprovalPromptDto): ApprovalDisplayCopy {
    val provider = approval.connectionName?.takeIf { it.isNotBlank() }
        ?: approval.service.trim().replaceFirstChar(Char::uppercase).ifBlank { "Integration" }
    val rawAction = approval.actionLabel?.takeIf { it.isNotBlank() }
        ?.let { stripProviderPrefix(it, provider) }
        .orEmpty()
    val primary = when {
        rawAction.isNotBlank() && RAW_TOOL_NAME_REGEX.matches(rawAction) -> humanizeToolName(rawAction)
        rawAction.isNotBlank() -> rawAction
        approval.message.isNotBlank() -> approval.message
        else -> approval.question
    }
    val detail = if (
        approval.source == "server_elicitation" &&
        approval.message.isNotBlank() &&
        !approval.message.equals(primary, ignoreCase = true)
    ) {
        approval.message
    } else {
        null
    }
    val argsPreview = formatApprovalArgumentsPreview(approval)
    return ApprovalDisplayCopy(
        title = "$provider approval",
        primaryText = primary,
        detailText = detail,
        argumentsPreview = argsPreview,
    )
}

fun formatNoIntegrationsSubtitle(displaySummary: String): String =
    if (displaySummary.isBlank() || displaySummary.equals("No integrations", ignoreCase = true)) {
        "Connect a service in browser setup."
    } else {
        displaySummary
    }

fun formatPartialUndoRevertedText(state: CaptureState.PartialUndo): String =
    state.revertedSummary?.takeIf { it.isNotBlank() } ?: when (state.revertedCount) {
        0 -> "No actions undone"
        1 -> "1 action undone"
        else -> "${state.revertedCount} actions undone"
    }

fun formatUnknownOutcomeLines(state: CaptureState.UnknownOutcome): Pair<String, String> {
    val provider = state.connectionName?.takeIf { it.isNotBlank() }
    return if (provider != null) {
        "$provider may have completed the action." to "Check $provider before trying again."
    } else {
        state.displaySummary.ifBlank { "The action may have completed." } to "Check the service before trying again."
    }
}

fun formatConfirmedSubtitle(state: CaptureState.Confirmed): String? = when {
    state.displaySubtitle.isNotBlank() -> state.displaySubtitle
    state.actions.isNotEmpty() -> formatActionLine(state.actions.first())
    state.mcpActions.isNotEmpty() -> formatActionLine(state.mcpActions.first())
    else -> null
}
