package com.wearosharness.network

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit

data class CaptureActionDto(
    val domain: String,
    val op: String,
    val title: String,
    val externalId: String,
    val backend: String?,
    val detail: String,
    val provider: String? = null,
    val connectionId: String? = null,
    val connectionName: String? = null,
    val reversible: Boolean? = null,
    val undoReason: String? = null,
)

data class CaptureResponseDto(
    val captureId: String,
    val clientCaptureId: String,
    val transcript: String,
    val actions: List<CaptureActionDto>,
    val displaySummary: String,
    val displaySubtitle: String,
    val answer: String? = null,
    val searchUsed: Boolean = false,
    val searchSourceCount: Int? = null,
    val conversationId: String? = null,
    val mcpActions: List<McpActionDto> = emptyList(),
    val undoAvailable: String? = null,
    val outcome: String? = null,
    val confirmedActionCount: Int? = null,
    val irreversibleCount: Int? = null,
    val errorCode: String? = null,
    val connectionId: String? = null,
    val connectionName: String? = null,
    val toolName: String? = null,
)

data class McpActionDto(
    val invocationId: String,
    val connectionId: String,
    val connectionName: String,
    val toolName: String,
    val isReadOnly: Boolean,
    val isError: Boolean,
    val summary: String,
    val truncated: Boolean,
    val undoAvailable: Boolean,
)

data class ConversationSummary(val id: String, val title: String, val updatedAt: String)
data class ConversationTurn(val clientCaptureId: String, val question: String, val answer: String?, val createdAt: String, val actions: List<CaptureActionDto>, val searchUsed: Boolean, val searchSourceCount: Int? = null, val mcpActions: List<McpActionDto> = emptyList(), val captureId: String? = null, val errorCode: String? = null, val outcome: String? = null, val undoAvailable: String? = null, val irreversibleCount: Int? = null, val confirmedActionCount: Int? = null, val remainingCount: Int? = null, val totalRevertedCount: Int? = null)
data class ConversationDetail(val id: String, val title: String, val turns: List<ConversationTurn>)
sealed interface HistoryResult<out T> {
    data class Success<T>(val value: T) : HistoryResult<T>
    data object Unauthorized : HistoryResult<Nothing>
    data object NotFound : HistoryResult<Nothing>
    data object Unavailable : HistoryResult<Nothing>
}
data class ConversationPage(val conversations: List<ConversationSummary>, val nextCursor: String?)

data class ApprovalPromptDto(
    val id: String,
    val service: String,
    val tool: String,
    val message: String,
    val question: String,
    val allowOnce: Boolean,
    val kind: String? = null,
    val source: String? = null,
    val connectionId: String? = null,
    val connectionName: String? = null,
    val actionLabel: String? = null,
    val argumentsPreview: String? = null,
    val redactedArguments: Map<String, Any?> = emptyMap(),
)

data class ApprovalDecisionHeader(
    val id: String,
    val choice: String,
)

sealed interface PairingStartResult {
    data class Started(
        val attemptId: String,
        val userCode: String,
        val pollSecret: String,
        val setupUrl: String,
        val expiresAt: String,
        val expiresInSeconds: Int,
        val intervalSeconds: Int,
    ) : PairingStartResult

    data class RateLimited(val displaySummary: String) : PairingStartResult
    data class Error(val message: String) : PairingStartResult
}

sealed interface PairingPollResult {
    data class Pending(val expiresAt: String) : PairingPollResult

    data class Linked(
        val deviceId: String,
        val userId: String,
        val label: String,
        val deviceToken: String,
    ) : PairingPollResult

    data class Expired(val displaySummary: String) : PairingPollResult
    data class Revoked(val displaySummary: String) : PairingPollResult
    data class UnauthorizedOrNotFound(val statusCode: Int, val displaySummary: String) : PairingPollResult
    data class TransientError(val message: String) : PairingPollResult
}

sealed interface CaptureApiOutcome {
    data class Success(val response: CaptureResponseDto) : CaptureApiOutcome
    data object UnauthorizedDevice : CaptureApiOutcome
    data class GoogleAuthRequired(
        val displaySummary: String,
        val setupUrl: String,
        val connectionId: String? = null,
        val connectionName: String? = null,
        val providerName: String? = null,
        val partialCapture: CaptureResponseDto? = null,
        val errorCode: String? = null,
    ) : CaptureApiOutcome

    data class ApprovalRequired(
        val displaySummary: String,
        val approval: ApprovalPromptDto,
        val partialCaptureId: String?,
        val partialCapture: CaptureResponseDto? = null,
    ) : CaptureApiOutcome

    data class PermanentError(
        val errorCode: String,
        val displaySummary: String,
        val partialCapture: CaptureResponseDto? = null,
        val connectionId: String? = null,
        val connectionName: String? = null,
        val toolName: String? = null,
        val message: String? = null,
    ) : CaptureApiOutcome

    data class RetryableError(val message: String) : CaptureApiOutcome
}

sealed interface UndoApiOutcome {
    data class Success(
        val captureId: String,
        val undone: Boolean,
        val revertedCount: Int,
        val undoAvailable: String? = null,
        val partial: Boolean = false,
        val irreversibleCount: Int? = null,
        val reversibleCount: Int? = null,
        val remainingCount: Int? = null,
        val totalRevertedCount: Int? = null,
    ) : UndoApiOutcome

    data object UnauthorizedDevice : UndoApiOutcome
    data class GoogleAuthRequired(
        val displaySummary: String,
        val setupUrl: String,
        val connectionId: String? = null,
        val connectionName: String? = null,
        val providerName: String? = null,
        val partial: Boolean? = null,
        val undoAvailable: String? = null,
        val remainingCount: Int? = null,
        val irreversibleCount: Int? = null,
        val errorCode: String? = null,
    ) : UndoApiOutcome

    data class ApprovalRequired(
        val displaySummary: String,
        val approval: ApprovalPromptDto,
        val partial: Boolean? = null,
        val undoAvailable: String? = null,
        val remainingCount: Int? = null,
        val irreversibleCount: Int? = null,
        val totalRevertedCount: Int? = null,
    ) : UndoApiOutcome

    data class Error(
        val errorCode: String,
        val displaySummary: String,
        val partial: Boolean? = null,
        val undoAvailable: String? = null,
        val remainingCount: Int? = null,
        val irreversibleCount: Int? = null,
        val totalRevertedCount: Int? = null,
        val connectionId: String? = null,
        val connectionName: String? = null,
        val toolName: String? = null,
    ) : UndoApiOutcome

    data class RetryableError(val message: String) : UndoApiOutcome
}

/**
 * HTTP client for the Cloudflare Worker pairing, capture, and Undo endpoints.
 */
class WorkerApiClient(
    baseUrl: String,
    private val httpClient: OkHttpClient = defaultHttpClient(),
) {
    private val normalizedBaseUrl: String = baseUrl.trim().trimEnd('/')

    val setupPageUrl: String
        get() = "$normalizedBaseUrl/setup"

    suspend fun listConversations(token: String, cursor: String? = null): HistoryResult<ConversationPage> = withContext(Dispatchers.IO) {
        val url = "$normalizedBaseUrl/v1/conversations".toHttpUrl().newBuilder().addQueryParameter("limit", "20")
            .apply { if (cursor != null) addQueryParameter("cursor", cursor) }.build()
        historyRequest(token, url.toString()) { json ->
            val rows = json.getJSONArray("conversations")
            val conversations = (0 until rows.length()).map { i ->
                val row = rows.getJSONObject(i)
                ConversationSummary(row.getString("conversation_id"), row.getString("title"), row.getString("updated_at"))
            }
            ConversationPage(conversations, if (json.isNull("next_cursor")) null else json.getString("next_cursor"))
        }
    }

    suspend fun getConversation(token: String, id: String): HistoryResult<ConversationDetail> = withContext(Dispatchers.IO) {
        val url = "$normalizedBaseUrl/v1/conversations".toHttpUrl().newBuilder().addPathSegment(id).build()
        historyRequest(token, url.toString()) { json ->
            val turns = json.getJSONArray("turns")
            ConversationDetail(json.getString("conversation_id"), json.getString("title"), (0 until turns.length()).map { i ->
                val turn = turns.getJSONObject(i)
                ConversationTurn(turn.getString("client_capture_id"), turn.getString("question"),
                    if (turn.isNull("answer")) null else turn.getString("answer"), turn.getString("created_at"),
                    parseActions(turn.optJSONArray("actions")), turn.optBoolean("search_used", false), sourceCount(turn),
                    parseMcpActions(turn.optJSONArray("mcp_actions")), optionalString(turn, "capture_id"), optionalString(turn, "error"),
                    optionalString(turn, "outcome"), optionalString(turn, "undo_available"), optionalInt(turn, "irreversible_count"),
                    optionalInt(turn, "confirmed_action_count"), optionalInt(turn, "remaining_count"), optionalInt(turn, "total_reverted_count"))
            })
        }
    }

    private fun <T> historyRequest(token: String, url: String, parse: (JSONObject) -> T): HistoryResult<T> {
        val request = Request.Builder().url(url).header("Authorization", "Bearer $token").build()
        return try {
            httpClient.newCall(request).execute().use { response ->
                when (response.code) {
                    200 -> try { HistoryResult.Success(parse(JSONObject(response.body?.string().orEmpty()))) }
                           catch (_: JSONException) { HistoryResult.Unavailable }
                    401 -> HistoryResult.Unauthorized
                    404 -> HistoryResult.NotFound
                    else -> HistoryResult.Unavailable
                }
            }
        } catch (_: IOException) { HistoryResult.Unavailable }
    }

    suspend fun startPairing(label: String = DEFAULT_DEVICE_LABEL): PairingStartResult =
        withContext(Dispatchers.IO) {
            val payload = JSONObject().put("label", label).toString()
            val request = Request.Builder()
                .url("$normalizedBaseUrl/pairing/start")
                .post(payload.toRequestBody(JSON_MEDIA_TYPE))
                .build()

            try {
                httpClient.newCall(request).execute().use { response ->
                    val raw = response.body?.string().orEmpty()
                    val json = parseJsonOrNull(raw)
                    when (response.code) {
                        201 -> parsePairingStartSuccess(json)
                        429 -> PairingStartResult.RateLimited(
                            json?.optString("display_summary").nonBlankOr("Too many pairing attempts"),
                        )
                        else -> PairingStartResult.Error(
                            json?.optString("display_summary").nonBlankOr("Pairing unavailable (${response.code})"),
                        )
                    }
                }
            } catch (e: IOException) {
                PairingStartResult.Error(e.message ?: "Network error")
            }
        }

    suspend fun pollPairing(attemptId: String, pollSecret: String): PairingPollResult =
        withContext(Dispatchers.IO) {
            val payload = JSONObject()
                .put("attempt_id", attemptId)
                .put("poll_secret", pollSecret)
                .toString()
            val request = Request.Builder()
                .url("$normalizedBaseUrl/pairing/poll")
                .post(payload.toRequestBody(JSON_MEDIA_TYPE))
                .build()

            try {
                httpClient.newCall(request).execute().use { response ->
                    val raw = response.body?.string().orEmpty()
                    val json = parseJsonOrNull(raw)
                    val summary = json?.optString("display_summary").orEmpty()
                    when (response.code) {
                        202 -> PairingPollResult.Pending(
                            expiresAt = json?.optString("expires_at").orEmpty(),
                        )
                        200 -> parsePairingPollLinked(json)
                        410 -> PairingPollResult.Expired(
                            summary.ifBlank { "Pairing code expired" },
                        )
                        403 -> PairingPollResult.Revoked(
                            summary.ifBlank { "Device was removed" },
                        )
                        401, 404 -> PairingPollResult.UnauthorizedOrNotFound(
                            statusCode = response.code,
                            displaySummary = summary.ifBlank { "Pairing attempt invalid" },
                        )
                        else -> PairingPollResult.TransientError(
                            summary.ifBlank { "HTTP ${response.code}" },
                        )
                    }
                }
            } catch (e: IOException) {
                PairingPollResult.TransientError(e.message ?: "Network error")
            }
        }

    suspend fun uploadCapture(
        deviceToken: String,
        audioFile: File,
        mimeType: String,
        recordedAtIso: String,
        timezone: String,
        clientCaptureId: String,
        approvalDecision: ApprovalDecisionHeader? = null,
        previousClientCaptureId: String? = null,
    ): CaptureApiOutcome {
        val fileBody = audioFile.asRequestBody(mimeType.toMediaType())
        return executeCaptureUpload(
            deviceToken = deviceToken,
            audioPartBody = fileBody,
            recordedAtIso = recordedAtIso,
            timezone = timezone,
            clientCaptureId = clientCaptureId,
            approvalDecision = approvalDecision,
            previousClientCaptureId = previousClientCaptureId,
        )
    }

    suspend fun uploadCapture(
        deviceToken: String,
        audioBytes: ByteArray,
        mimeType: String,
        recordedAtIso: String,
        timezone: String,
        clientCaptureId: String,
        approvalDecision: ApprovalDecisionHeader? = null,
        previousClientCaptureId: String? = null,
    ): CaptureApiOutcome {
        val byteBody = audioBytes.toRequestBody(mimeType.toMediaType())
        return executeCaptureUpload(
            deviceToken = deviceToken,
            audioPartBody = byteBody,
            recordedAtIso = recordedAtIso,
            timezone = timezone,
            clientCaptureId = clientCaptureId,
            approvalDecision = approvalDecision,
            previousClientCaptureId = previousClientCaptureId,
        )
    }

    private suspend fun executeCaptureUpload(
        deviceToken: String,
        audioPartBody: okhttp3.RequestBody,
        recordedAtIso: String,
        timezone: String,
        clientCaptureId: String,
        approvalDecision: ApprovalDecisionHeader?,
        previousClientCaptureId: String?,
    ): CaptureApiOutcome = withContext(Dispatchers.IO) {
        val multipart = MultipartBody.Builder()
            .setType(MultipartBody.FORM)
            .addFormDataPart("audio", "$clientCaptureId.m4a", audioPartBody)
            .addFormDataPart("recorded_at", recordedAtIso)
            .addFormDataPart("timezone", timezone)
            .addFormDataPart("client_capture_id", clientCaptureId)
            .apply { if (previousClientCaptureId != null) addFormDataPart("previous_client_capture_id", previousClientCaptureId) }
            .build()

        val builder = Request.Builder()
            .url("$normalizedBaseUrl/v1/capture")
            .header("Authorization", "Bearer $deviceToken")
            .header("Idempotency-Key", clientCaptureId)
            .post(multipart)

        if (approvalDecision != null) {
            builder.header("X-Approval-Id", approvalDecision.id)
            builder.header("X-Approval-Decision", approvalDecision.choice)
        }

        try {
            httpClient.newCall(builder.build()).execute().use { response ->
                val raw = response.body?.string().orEmpty()
                val json = parseJsonOrNull(raw)
                when (response.code) {
                    200, 201 -> parseCaptureSuccess(json, clientCaptureId)
                    401 -> CaptureApiOutcome.UnauthorizedDevice
                    403 -> {
                        val errorCode = json?.optString("error").nonBlankOr("forbidden")
                        val summary = json?.optString("display_summary").nonBlankOr("Request blocked")
                        if (errorCode == ERROR_GOOGLE_AUTHORIZATION_REQUIRED || errorCode == ERROR_CONNECTION_AUTHORIZATION_REQUIRED) {
                            CaptureApiOutcome.GoogleAuthRequired(
                                displaySummary = summary,
                                setupUrl = setupPageUrl,
                                connectionId = optionalString(json, "connection_id"),
                                connectionName = optionalString(json, "connection_name"),
                                providerName = optionalString(json, "provider"),
                                partialCapture = parsePartialCapture(json, clientCaptureId),
                                errorCode = errorCode,
                            )
                        } else {
                            parseCapturePermanentError(json, errorCode, summary, clientCaptureId)
                        }
                    }
                    409 -> {
                        val errorCode = json?.optString("error").nonBlankOr("conflict")
                        val summary = json?.optString("display_summary").nonBlankOr("Action could not complete")
                        if (errorCode == ERROR_APPROVAL_REQUIRED) {
                            val approval = parseApprovalPrompt(json?.optJSONObject("approval"))
                            if (approval != null) {
                                CaptureApiOutcome.ApprovalRequired(
                                    displaySummary = summary,
                                    approval = approval,
                                    partialCaptureId = optionalString(json, "capture_id"),
                                    partialCapture = parsePartialCapture(json, clientCaptureId),
                                )
                            } else {
                                parseCapturePermanentError(json, errorCode, summary, clientCaptureId)
                            }
                        } else {
                            parseCapturePermanentError(json, errorCode, summary, clientCaptureId)
                        }
                    }
                    400, 404, 413 -> {
                        val errorCode = json?.optString("error").nonBlankOr("invalid_request")
                        val summary = json?.optString("display_summary").nonBlankOr("Request failed (${response.code})")
                        parseCapturePermanentError(json, errorCode, summary, clientCaptureId)
                    }
                    410 -> parseCapturePermanentError(
                        json,
                        json?.optString("error").nonBlankOr("legacy_integration_removed"),
                        json?.optString("display_summary").nonBlankOr("Integration removed"),
                        clientCaptureId,
                    )
                    else -> {
                        val errorCode = optionalString(json, "error")
                        val partial = parsePartialCapture(json, clientCaptureId)
                        if (errorCode in PERMANENT_CAPTURE_ERRORS || (partial != null && optionalString(json, "outcome") in setOf("partial", "failed", "unknown"))) {
                            parseCapturePermanentError(
                                json,
                                errorCode ?: "capture_failed",
                                json?.optString("display_summary").nonBlankOr("Capture failed"),
                                clientCaptureId,
                            )
                        } else {
                            CaptureApiOutcome.RetryableError(
                                json?.optString("display_summary").nonBlankOr("Server error (${response.code})"),
                            )
                        }
                    }
                }
            }
        } catch (e: IOException) {
            CaptureApiOutcome.RetryableError(e.message ?: "Network error")
        }
    }

    suspend fun undoCapture(
        deviceToken: String,
        captureId: String,
        approvalDecision: ApprovalDecisionHeader? = null,
    ): UndoApiOutcome = withContext(Dispatchers.IO) {
        val builder = Request.Builder()
            .url("$normalizedBaseUrl/v1/capture/$captureId")
            .header("Authorization", "Bearer $deviceToken")
            .delete()

        if (approvalDecision != null) {
            builder.header("X-Approval-Id", approvalDecision.id)
            builder.header("X-Approval-Decision", approvalDecision.choice)
        }

        try {
            httpClient.newCall(builder.build()).execute().use { response ->
                val raw = response.body?.string().orEmpty()
                val json = parseJsonOrNull(raw)
                when (response.code) {
                    200 -> {
                        val id = json?.optString("capture_id").nonBlankOr(captureId)
                        val undone = json?.optBoolean("undone", false) ?: false
                        val revertedCount = json?.optInt("reverted_count", 0) ?: 0
                        UndoApiOutcome.Success(id, undone, revertedCount, optionalString(json, "undo_available"), json?.optBoolean("partial", false) ?: false,
                            optionalInt(json, "irreversible_count"), optionalInt(json, "reversible_count"), optionalInt(json, "remaining_count"), optionalInt(json, "total_reverted_count"))
                    }
                    401 -> UndoApiOutcome.UnauthorizedDevice
                    403 -> {
                        val errorCode = json?.optString("error").nonBlankOr("forbidden")
                        val summary = json?.optString("display_summary").nonBlankOr("Undo blocked")
                        if (errorCode == ERROR_GOOGLE_AUTHORIZATION_REQUIRED || errorCode == ERROR_CONNECTION_AUTHORIZATION_REQUIRED) {
                            UndoApiOutcome.GoogleAuthRequired(
                                displaySummary = summary,
                                setupUrl = setupPageUrl,
                                connectionId = optionalString(json, "connection_id"),
                                connectionName = optionalString(json, "connection_name"),
                                providerName = optionalString(json, "provider"),
                                partial = optionalBoolean(json, "partial"),
                                undoAvailable = optionalString(json, "undo_available"),
                                remainingCount = optionalInt(json, "remaining_count"),
                                irreversibleCount = optionalInt(json, "irreversible_count"),
                                errorCode = errorCode,
                            )
                        } else {
                            parseUndoError(json, errorCode, summary)
                        }
                    }
                    409 -> {
                        val errorCode = json?.optString("error").nonBlankOr("conflict")
                        val summary = json?.optString("display_summary").nonBlankOr("Undo conflict")
                        if (errorCode == ERROR_APPROVAL_REQUIRED) {
                            val approval = parseApprovalPrompt(json?.optJSONObject("approval"))
                            if (approval != null) {
                                UndoApiOutcome.ApprovalRequired(
                                    summary,
                                    approval,
                                    optionalBoolean(json, "partial"),
                                    optionalString(json, "undo_available"),
                                    optionalInt(json, "remaining_count"),
                                    optionalInt(json, "irreversible_count"),
                                    optionalInt(json, "total_reverted_count"),
                                )
                            } else {
                                parseUndoError(json, errorCode, summary)
                            }
                        } else {
                            parseUndoError(json, errorCode, summary)
                        }
                    }
                    400, 404 -> {
                        val errorCode = json?.optString("error").nonBlankOr("not_found")
                        val summary = json?.optString("display_summary").nonBlankOr("Item not found")
                        parseUndoError(json, errorCode, summary)
                    }
                    410 -> parseUndoError(
                        json,
                        json?.optString("error").nonBlankOr("legacy_integration_removed"),
                        json?.optString("display_summary").nonBlankOr("Integration removed"),
                    )
                    else -> {
                        val errorCode = optionalString(json, "error")
                        if (errorCode in PERMANENT_CAPTURE_ERRORS) {
                            parseUndoError(json, errorCode ?: "undo_failed", json?.optString("display_summary").nonBlankOr("Undo failed"))
                        } else {
                            UndoApiOutcome.RetryableError(json?.optString("display_summary").nonBlankOr("Undo failed (${response.code})"))
                        }
                    }
                }
            }
        } catch (e: IOException) {
            UndoApiOutcome.RetryableError(e.message ?: "Network error")
        }
    }

    private fun parsePairingStartSuccess(json: JSONObject?): PairingStartResult {
        if (json == null) return PairingStartResult.Error("Malformed pairing response")
        val attemptId = json.optString("attempt_id", "")
        val userCode = json.optString("user_code", "")
        val pollSecret = json.optString("poll_secret", "")
        val setupUrl = json.optString("setup_url", "").ifBlank { setupPageUrl }
        val expiresAt = json.optString("expires_at", "")
        val expiresIn = json.optInt("expires_in", 600)
        val intervalSeconds = json.optInt("interval_seconds", 3).coerceAtLeast(1)

        if (attemptId.isBlank() || userCode.isBlank() || pollSecret.isBlank()) {
            return PairingStartResult.Error("Incomplete pairing response")
        }
        return PairingStartResult.Started(
            attemptId = attemptId,
            userCode = userCode,
            pollSecret = pollSecret,
            setupUrl = setupUrl,
            expiresAt = expiresAt,
            expiresInSeconds = expiresIn,
            intervalSeconds = intervalSeconds,
        )
    }

    private fun parsePairingPollLinked(json: JSONObject?): PairingPollResult {
        if (json == null) return PairingPollResult.TransientError("Malformed poll response")
        val status = json.optString("status", "")
        if (status != "linked") {
            return PairingPollResult.TransientError("Unexpected status: $status")
        }
        val deviceId = json.optString("device_id", "")
        val userId = json.optString("user_id", "")
        val label = json.optString("label", "")
        val deviceToken = json.optString("device_token", "")
        if (deviceId.isBlank() || userId.isBlank() || deviceToken.isBlank()) {
            return PairingPollResult.TransientError("Incomplete linked credential")
        }
        return PairingPollResult.Linked(
            deviceId = deviceId,
            userId = userId,
            label = label,
            deviceToken = deviceToken,
        )
    }

    private fun sourceCount(json: JSONObject): Int? {
        if (!json.optBoolean("search_used", false)) return null
        val value = json.opt("search_source_count")
        return (value as? Int)?.takeIf { it > 0 }
    }

    private fun parseCaptureSuccess(json: JSONObject?, fallbackClientCaptureId: String): CaptureApiOutcome {
        if (json == null) return CaptureApiOutcome.RetryableError("Malformed capture response")
        val response = parseCaptureResponse(json, fallbackClientCaptureId)
            ?: return CaptureApiOutcome.RetryableError("Missing capture_id")
        return CaptureApiOutcome.Success(response)
    }

    private fun parsePartialCapture(json: JSONObject?, fallbackClientCaptureId: String): CaptureResponseDto? =
        json?.let { parseCaptureResponse(it, fallbackClientCaptureId) }

    private fun parseCaptureResponse(json: JSONObject, fallbackClientCaptureId: String): CaptureResponseDto? {
        val captureId = optionalString(json, "capture_id") ?: return null
        return CaptureResponseDto(
            captureId = captureId,
            clientCaptureId = optionalString(json, "client_capture_id") ?: fallbackClientCaptureId,
            transcript = optionalString(json, "transcript").orEmpty(),
            actions = parseActions(json.optJSONArray("actions")),
            displaySummary = json.optString("display_summary", ""),
            displaySubtitle = json.optString("display_subtitle", ""),
            answer = if (json.has("answer") && !json.isNull("answer")) json.optString("answer") else null,
            searchUsed = json.optBoolean("search_used", false),
            searchSourceCount = sourceCount(json),
            conversationId = optionalString(json, "conversation_id"),
            mcpActions = parseMcpActions(json.optJSONArray("mcp_actions")),
            undoAvailable = optionalString(json, "undo_available"),
            outcome = optionalString(json, "outcome"),
            confirmedActionCount = optionalInt(json, "confirmed_action_count"),
            irreversibleCount = optionalInt(json, "irreversible_count"),
            errorCode = optionalString(json, "error"),
            connectionId = optionalString(json, "connection_id"),
            connectionName = optionalString(json, "connection_name"),
            toolName = optionalString(json, "tool_name"),
        )
    }

    private fun parseCapturePermanentError(
        json: JSONObject?,
        errorCode: String,
        summary: String,
        fallbackClientCaptureId: String,
    ): CaptureApiOutcome.PermanentError = CaptureApiOutcome.PermanentError(
        errorCode = errorCode,
        displaySummary = summary,
        partialCapture = parsePartialCapture(json, fallbackClientCaptureId),
        connectionId = optionalString(json, "connection_id"),
        connectionName = optionalString(json, "connection_name"),
        toolName = optionalString(json, "tool_name"),
        message = optionalString(json, "message"),
    )

    private fun parseUndoError(
        json: JSONObject?,
        errorCode: String,
        summary: String,
    ): UndoApiOutcome.Error = UndoApiOutcome.Error(
        errorCode = errorCode,
        displaySummary = summary,
        partial = optionalBoolean(json, "partial"),
        undoAvailable = optionalString(json, "undo_available"),
        remainingCount = optionalInt(json, "remaining_count"),
        irreversibleCount = optionalInt(json, "irreversible_count"),
        totalRevertedCount = optionalInt(json, "total_reverted_count"),
        connectionId = optionalString(json, "connection_id"),
        connectionName = optionalString(json, "connection_name"),
        toolName = optionalString(json, "tool_name"),
    )

    private fun parseActions(array: JSONArray?): List<CaptureActionDto> {
        if (array == null) return emptyList()
        val list = ArrayList<CaptureActionDto>(array.length())
        for (i in 0 until array.length()) {
            val item = array.optJSONObject(i) ?: continue
            list.add(
                CaptureActionDto(
                    domain = item.optString("domain", ""),
                    op = item.optString("op", ""),
                    title = item.optString("title", ""),
                    externalId = item.optString("external_id", ""),
                    backend = item.optString("backend", "").takeIf { it.isNotEmpty() },
                    detail = item.optString("detail", ""),
                    provider = optionalString(item, "provider"),
                    connectionId = optionalString(item, "connection_id"),
                    connectionName = optionalString(item, "connection_name"),
                    reversible = item.opt("reversible") as? Boolean,
                    undoReason = optionalString(item, "undo_reason"),
                ),
            )
        }
        return list
    }

    private fun parseApprovalPrompt(json: JSONObject?): ApprovalPromptDto? {
        if (json == null) return null
        val id = json.optString("id", "")
        if (id.isBlank()) return null
        return ApprovalPromptDto(
            id = id,
            service = json.optString("service", ""),
            tool = json.optString("tool", ""),
            message = json.optString("message", ""),
            question = json.optString("question", ""),
            allowOnce = json.optBoolean("allow_once", false),
            kind = optionalString(json, "kind"),
            source = optionalString(json, "source"),
            connectionId = optionalString(json, "connection_id"),
            connectionName = optionalString(json, "connection_name"),
            actionLabel = optionalString(json, "action_label"),
            argumentsPreview = optionalString(json, "arguments_preview"),
            redactedArguments = parseJsonObject(json.optJSONObject("redacted_arguments")),
        )
    }

    private fun parseMcpActions(array: JSONArray?): List<McpActionDto> {
        if (array == null) return emptyList()
        return (0 until array.length()).mapNotNull { index ->
            val item = array.optJSONObject(index) ?: return@mapNotNull null
            val tool = optionalString(item, "toolName") ?: optionalString(item, "tool_name") ?: ""
            val connection = optionalString(item, "connectionName") ?: optionalString(item, "connection_name") ?: ""
            if (tool.isBlank() || connection.isBlank()) return@mapNotNull null
            McpActionDto(
                invocationId = optionalString(item, "invocationId") ?: optionalString(item, "invocation_id") ?: "",
                connectionId = optionalString(item, "connectionId") ?: optionalString(item, "connection_id") ?: "",
                connectionName = connection,
                toolName = tool,
                isReadOnly = item.optBoolean("isReadOnly", item.optBoolean("is_read_only", false)),
                isError = item.optBoolean("isError", item.optBoolean("is_error", false)),
                summary = item.optString("summary", ""),
                truncated = item.optBoolean("truncated", false),
                undoAvailable = item.optBoolean("undoAvailable", item.optBoolean("undo_available", false)),
            )
        }
    }

    private fun parseJsonObject(json: JSONObject?): Map<String, Any?> {
        if (json == null) return emptyMap()
        return json.keys().asSequence().associateWith { key -> jsonValue(json.opt(key)) }
    }

    private fun jsonValue(value: Any?): Any? = when (value) {
        JSONObject.NULL -> null
        is JSONObject -> parseJsonObject(value)
        is JSONArray -> (0 until value.length()).map { jsonValue(value.opt(it)) }
        else -> value
    }

    private fun optionalString(json: JSONObject?, key: String): String? =
        if (json == null || !json.has(key) || json.isNull(key)) null else json.optString(key).takeIf { it.isNotBlank() }

    private fun optionalInt(json: JSONObject?, key: String): Int? = when (val value = json?.opt(key)) {
        is Int -> value
        is Long -> value.toInt()
        else -> null
    }

    private fun optionalBoolean(json: JSONObject?, key: String): Boolean? =
        if (json == null || !json.has(key) || json.isNull(key)) null else json.opt(key) as? Boolean

    private fun parseJsonOrNull(raw: String): JSONObject? {
        if (raw.isBlank()) return null
        return try {
            JSONObject(raw)
        } catch (_: JSONException) {
            null
        }
    }

    private fun String?.nonBlankOr(fallback: String): String =
        if (!this.isNullOrBlank()) this else fallback

    companion object {
        const val DEFAULT_DEVICE_LABEL = "Galaxy Watch Ultra"
        const val ERROR_GOOGLE_AUTHORIZATION_REQUIRED = "google_authorization_required"
        const val ERROR_CONNECTION_AUTHORIZATION_REQUIRED = "connection_authorization_required"
        const val ERROR_APPROVAL_REQUIRED = "approval_required"
        private val PERMANENT_CAPTURE_ERRORS = setOf(
            "stale_capture", "write_outcome_unknown", "approval_invalidated", "approval_denied",
            "approval_unavailable", "undo_unavailable", "legacy_integration_removed", "tool_denied",
            "connection_disabled", "connection_authorization_required", "authorization_changed",
        )
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

        fun defaultHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .build()
    }
}
