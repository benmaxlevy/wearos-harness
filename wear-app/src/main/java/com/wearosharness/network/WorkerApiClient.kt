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
import okio.BufferedSource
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
    val memoryRecallCount: Int? = null,
    val conversationId: String? = null,
    val mcpActions: List<McpActionDto> = emptyList(),
    val outcome: String? = null,
    val confirmedActionCount: Int? = null,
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
)

data class NotificationMemory(val id: String, val content: String, val version: Long)

data class ConversationSummary(val id: String, val title: String, val updatedAt: String)
data class ConversationTurn(val clientCaptureId: String, val question: String, val answer: String?, val createdAt: String, val actions: List<CaptureActionDto>, val searchUsed: Boolean, val searchSourceCount: Int? = null, val mcpActions: List<McpActionDto> = emptyList(), val captureId: String? = null, val errorCode: String? = null, val outcome: String? = null, val confirmedActionCount: Int? = null, val memoryRecallCount: Int? = null)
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

sealed interface StopCaptureOutcome {
    data class Pending(val clientCaptureId: String) : StopCaptureOutcome
    data class Settled(val outcome: CaptureApiOutcome) : StopCaptureOutcome
    data class RetryableError(val message: String) : StopCaptureOutcome
    data object Unauthorized : StopCaptureOutcome
    data object NotFound : StopCaptureOutcome
    data class PermanentError(val message: String, val errorCode: String? = null) : StopCaptureOutcome
}

sealed interface CaptureStreamEventDto {
    data class Stage(val stage: String, val label: String) : CaptureStreamEventDto
    data class Transcript(val text: String) : CaptureStreamEventDto
    data class AnswerDelta(val text: String) : CaptureStreamEventDto
    data class Result(val outcome: CaptureApiOutcome) : CaptureStreamEventDto
    data class ApprovalRequired(val outcome: CaptureApiOutcome) : CaptureStreamEventDto
    data class Error(val status: Int, val outcome: CaptureApiOutcome) : CaptureStreamEventDto
}

/**
 * HTTP client for the Cloudflare Worker pairing, capture, and conversation history endpoints.
 */
class WorkerApiClient(
    baseUrl: String,
    private val httpClient: OkHttpClient = defaultHttpClient(),
) {
    val normalizedBaseUrl: String = normalizeEndpoint(baseUrl)

    suspend fun registerPushToken(deviceToken: String, token: String): HistoryResult<String> = withContext(Dispatchers.IO) {
        val body = JSONObject().put("token", token).toString().toRequestBody("application/json".toMediaType())
        val request = Request.Builder().url("$normalizedBaseUrl/v1/device/push-token")
            .header("Authorization", "Bearer $deviceToken").put(body).build()
        try {
            httpClient.newBuilder().followRedirects(false).followSslRedirects(false).build().newCall(request).execute().use { response ->
                when (response.code) {
                    200 -> runCatching { JSONObject(response.body?.string().orEmpty()).getString("generation").takeIf { it.isNotBlank() }?.let { HistoryResult.Success(it) } ?: HistoryResult.Unavailable }.getOrDefault(HistoryResult.Unavailable)
                    401 -> HistoryResult.Unauthorized
                    else -> HistoryResult.Unavailable
                }
            }
        } catch (_: IOException) { HistoryResult.Unavailable }
    }

    suspend fun unregisterPushToken(deviceToken: String, generation: String): HistoryResult<Unit> = withContext(Dispatchers.IO) {
        val url = "$normalizedBaseUrl/v1/device/push-token".toHttpUrl().newBuilder().addQueryParameter("generation", generation).build()
        val request = Request.Builder().url(url).header("Authorization", "Bearer $deviceToken").delete().build()
        try {
            httpClient.newBuilder().followRedirects(false).followSslRedirects(false).build().newCall(request).execute().use { response ->
                when (response.code) {
                    204 -> HistoryResult.Success(Unit)
                    401 -> HistoryResult.Unauthorized
                    else -> HistoryResult.Unavailable
                }
            }
        } catch (_: IOException) { HistoryResult.Unavailable }
    }

    suspend fun getMemoryNotification(deviceToken: String, eventId: String): HistoryResult<List<NotificationMemory>> = withContext(Dispatchers.IO) {
        val url = "$normalizedBaseUrl/v1/memory-notifications".toHttpUrl().newBuilder().addPathSegment(eventId).build()
        historyRequest(deviceToken, url.toString()) { json ->
            val rows = json.getJSONArray("memories")
            (0 until rows.length()).map { i -> rows.getJSONObject(i).let { NotificationMemory(it.getString("memory_id"), it.getString("content"), it.getLong("version")) } }
        }
    }

    suspend fun forgetNotificationMemory(deviceToken: String, eventId: String, memoryId: String, version: Long, mutationId: String): HistoryResult<Unit> = withContext(Dispatchers.IO) {
        val url = "$normalizedBaseUrl/v1/memory-notifications".toHttpUrl().newBuilder().addPathSegment(eventId).addPathSegment("memories").addPathSegment(memoryId).build()
        val body = JSONObject().put("version", version).put("mutation_id", mutationId).toString().toRequestBody("application/json".toMediaType())
        val request = Request.Builder().url(url).header("Authorization", "Bearer $deviceToken").delete(body).build()
        try {
            httpClient.newBuilder().followRedirects(false).followSslRedirects(false).build().newCall(request).execute().use { response ->
                when (response.code) { 204 -> HistoryResult.Success(Unit); 401 -> HistoryResult.Unauthorized; 404, 409, 410 -> HistoryResult.NotFound; else -> HistoryResult.Unavailable }
            }
        } catch (_: IOException) { HistoryResult.Unavailable }
    }

    suspend fun checkHealth(): Boolean = withContext(Dispatchers.IO) {
        try {
            val request = Request.Builder().url("$normalizedBaseUrl/health").get().build()
            httpClient.newBuilder().followRedirects(false).followSslRedirects(false).build().newCall(request).execute().use { response ->
                if (!response.isSuccessful || response.request.url.host != normalizedBaseUrl.toHttpUrl().host) return@withContext false
                val body = response.body?.string().orEmpty()
                runCatching { JSONObject(body).optString("status") == "ok" }.getOrDefault(false)
            }
        } catch (_: Exception) { false }
    }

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
                ConversationTurn(turn.getString("client_capture_id"), if (turn.isNull("question")) "" else turn.optString("question", ""),
                    if (turn.isNull("answer")) null else turn.getString("answer"), turn.getString("created_at"),
                    parseActions(turn.optJSONArray("actions")), turn.optBoolean("search_used", false), sourceCount(turn),
                    parseMcpActions(turn.optJSONArray("mcp_actions")), optionalString(turn, "capture_id"), optionalString(turn, "error"),
                    optionalString(turn, "outcome"), optionalInt(turn, "confirmed_action_count"), positiveCount(turn, "memory_recall_count"))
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
                    404, 410 -> HistoryResult.NotFound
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
            acceptHeader = ACCEPT_JSON,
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
            acceptHeader = ACCEPT_JSON,
        )
    }

    suspend fun stopCapture(
        deviceToken: String,
        clientCaptureId: String,
    ): StopCaptureOutcome = withContext(Dispatchers.IO) {
        val payload = JSONObject().put("client_capture_id", clientCaptureId).toString()
        val request = Request.Builder()
            .url("$normalizedBaseUrl/v1/capture/stop")
            .header("Authorization", "Bearer $deviceToken")
            .header("Accept", ACCEPT_JSON)
            .post(payload.toRequestBody(JSON_MEDIA_TYPE))
            .build()

        try {
            httpClient.newCall(request).execute().use { response ->
                val raw = response.body?.string().orEmpty()
                val json = parseJsonOrNull(raw)
                when (response.code) {
                    202 -> StopCaptureOutcome.Pending(
                        clientCaptureId = json?.optString("client_capture_id").nonBlankOr(clientCaptureId),
                    )
                    200 -> when (val mapped = mapCaptureJsonOutcome(200, json, clientCaptureId)) {
                        is CaptureApiOutcome.RetryableError -> StopCaptureOutcome.RetryableError(mapped.message)
                        else -> StopCaptureOutcome.Settled(mapped)
                    }
                    401 -> StopCaptureOutcome.Unauthorized
                    404 -> StopCaptureOutcome.NotFound
                    409 -> when (val mapped = mapCaptureJsonOutcome(409, json, clientCaptureId)) {
                        is CaptureApiOutcome.RetryableError -> StopCaptureOutcome.RetryableError(mapped.message)
                        else -> StopCaptureOutcome.Settled(mapped)
                    }
                    400 -> StopCaptureOutcome.PermanentError(
                        message = json?.optString("display_summary").nonBlankOr("Invalid stop request"),
                        errorCode = optionalString(json, "error"),
                    )
                    429, in 500..599 -> StopCaptureOutcome.RetryableError(
                        json?.optString("display_summary").nonBlankOr(
                            if (response.code == 429) "Rate limit reached" else "Server error (${response.code})",
                        ),
                    )
                    else -> {
                        val errorCode = optionalString(json, "error")
                        if (errorCode in PERMANENT_CAPTURE_ERRORS) {
                            StopCaptureOutcome.PermanentError(
                                message = json?.optString("display_summary").nonBlankOr("Request failed (${response.code})"),
                                errorCode = errorCode,
                            )
                        } else {
                            StopCaptureOutcome.RetryableError(
                                json?.optString("display_summary").nonBlankOr("Server error (${response.code})"),
                            )
                        }
                    }
                }
            }
        } catch (e: IOException) {
            StopCaptureOutcome.RetryableError(e.message ?: "Network error")
        }
    }

    suspend fun uploadCaptureStreaming(
        deviceToken: String,
        audioFile: File,
        mimeType: String,
        recordedAtIso: String,
        timezone: String,
        clientCaptureId: String,
        approvalDecision: ApprovalDecisionHeader? = null,
        previousClientCaptureId: String? = null,
        onCallCreated: ((okhttp3.Call) -> Unit)? = null,
        onEvent: (CaptureStreamEventDto) -> Unit = {},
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
            acceptHeader = ACCEPT_EVENT_STREAM,
            onCallCreated = onCallCreated,
            onStreamEvent = onEvent,
        )
    }

    suspend fun uploadCaptureStreaming(
        deviceToken: String,
        audioBytes: ByteArray,
        mimeType: String,
        recordedAtIso: String,
        timezone: String,
        clientCaptureId: String,
        approvalDecision: ApprovalDecisionHeader? = null,
        previousClientCaptureId: String? = null,
        onCallCreated: ((okhttp3.Call) -> Unit)? = null,
        onEvent: (CaptureStreamEventDto) -> Unit = {},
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
            acceptHeader = ACCEPT_EVENT_STREAM,
            onCallCreated = onCallCreated,
            onStreamEvent = onEvent,
        )
    }

    private fun buildCaptureRequest(
        deviceToken: String,
        audioPartBody: okhttp3.RequestBody,
        recordedAtIso: String,
        timezone: String,
        clientCaptureId: String,
        approvalDecision: ApprovalDecisionHeader?,
        previousClientCaptureId: String?,
        acceptHeader: String,
    ): Request {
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
            .header("Accept", acceptHeader)
            .post(multipart)

        if (approvalDecision != null) {
            builder.header("X-Approval-Id", approvalDecision.id)
            builder.header("X-Approval-Decision", approvalDecision.choice)
        }
        return builder.build()
    }

    private suspend fun executeCaptureUpload(
        deviceToken: String,
        audioPartBody: okhttp3.RequestBody,
        recordedAtIso: String,
        timezone: String,
        clientCaptureId: String,
        approvalDecision: ApprovalDecisionHeader?,
        previousClientCaptureId: String?,
        acceptHeader: String,
        onCallCreated: ((okhttp3.Call) -> Unit)? = null,
        onStreamEvent: ((CaptureStreamEventDto) -> Unit)? = null,
    ): CaptureApiOutcome = withContext(Dispatchers.IO) {
        val request = buildCaptureRequest(
            deviceToken = deviceToken,
            audioPartBody = audioPartBody,
            recordedAtIso = recordedAtIso,
            timezone = timezone,
            clientCaptureId = clientCaptureId,
            approvalDecision = approvalDecision,
            previousClientCaptureId = previousClientCaptureId,
            acceptHeader = acceptHeader,
        )

        val call = httpClient.newCall(request)
        onCallCreated?.invoke(call)
        try {
            call.execute().use { response ->
                if (onStreamEvent != null && response.isSuccessful && isEventStream(response.header("Content-Type"))) {
                    val source = response.body?.source()
                        ?: return@withContext CaptureApiOutcome.RetryableError("Stream ended before completion")
                    parseSseCaptureStream(source, clientCaptureId, onStreamEvent)
                } else {
                    val raw = response.body?.string().orEmpty()
                    mapCaptureJsonOutcome(response.code, parseJsonOrNull(raw), clientCaptureId)
                }
            }
        } catch (e: IOException) {
            CaptureApiOutcome.RetryableError(e.message ?: "Network error")
        }
    }

    private fun parseSseCaptureStream(
        source: BufferedSource,
        clientCaptureId: String,
        onEvent: (CaptureStreamEventDto) -> Unit,
    ): CaptureApiOutcome {
        var currentEvent: String? = null
        val dataLines = mutableListOf<String>()

        while (true) {
            val line = source.readUtf8Line()
                ?: return CaptureApiOutcome.RetryableError("Stream ended before completion")
            if (line.isEmpty()) {
                if (dataLines.isNotEmpty()) {
                    val payload = dataLines.joinToString("\n")
                    val eventName = currentEvent
                    currentEvent = null
                    dataLines.clear()
                    val terminal = dispatchSseFrame(eventName, payload, clientCaptureId, onEvent)
                    if (terminal != null) return terminal
                } else {
                    currentEvent = null
                }
                continue
            }
            if (line.startsWith(':')) continue
            val colon = line.indexOf(':')
            val field = if (colon == -1) line else line.substring(0, colon)
            val value = if (colon == -1) "" else line.substring(colon + 1).removePrefix(" ")
            when (field) {
                "event" -> currentEvent = value
                "data" -> dataLines.add(value)
            }
        }
    }

    private fun dispatchSseFrame(
        eventName: String?,
        payload: String,
        clientCaptureId: String,
        onEvent: (CaptureStreamEventDto) -> Unit,
    ): CaptureApiOutcome? = when (eventName) {
        "stage" -> {
            val json = parseJsonOrNull(payload) ?: return null
            val stage = strictString(json, "stage")?.takeIf { it.isNotBlank() } ?: return null
            val label = strictString(json, "label") ?: return null
            onEvent(CaptureStreamEventDto.Stage(stage = stage, label = label))
            null
        }
        "transcript" -> {
            val json = parseJsonOrNull(payload) ?: return null
            val text = strictString(json, "text")?.takeIf { it.isNotBlank() } ?: return null
            onEvent(CaptureStreamEventDto.Transcript(text = text))
            null
        }
        "answer_delta" -> {
            val json = parseJsonOrNull(payload) ?: return null
            val text = strictString(json, "text")?.takeIf { it.isNotEmpty() } ?: return null
            onEvent(CaptureStreamEventDto.AnswerDelta(text = text))
            null
        }
        "result" -> {
            val json = parseJsonOrNull(payload)
                ?: return CaptureApiOutcome.RetryableError("Malformed capture stream response")
            val outcome = mapCaptureJsonOutcome(200, json, clientCaptureId)
            onEvent(CaptureStreamEventDto.Result(outcome))
            outcome
        }
        "approval_required" -> {
            val json = parseJsonOrNull(payload)
                ?: return CaptureApiOutcome.RetryableError("Malformed capture stream response")
            val outcome = mapCaptureJsonOutcome(409, json, clientCaptureId)
            onEvent(CaptureStreamEventDto.ApprovalRequired(outcome))
            outcome
        }
        "error" -> {
            val json = parseJsonOrNull(payload)
                ?: return CaptureApiOutcome.RetryableError("Malformed capture stream response")
            val status = strictInt(json, "status")?.takeIf { it in 400..599 }
                ?: return CaptureApiOutcome.RetryableError("Malformed capture stream error")
            val hasBody = json.has("body") && !json.isNull("body")
            val bodyJson = if (hasBody) {
                json.optJSONObject("body")
                    ?: return CaptureApiOutcome.RetryableError("Malformed capture stream error")
            } else {
                null
            }
            val outcome = mapCaptureJsonOutcome(status, bodyJson, clientCaptureId)
            onEvent(CaptureStreamEventDto.Error(status = status, outcome = outcome))
            outcome
        }
        else -> null
    }

    private fun mapCaptureJsonOutcome(
        statusCode: Int,
        json: JSONObject?,
        clientCaptureId: String,
    ): CaptureApiOutcome = when (statusCode) {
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
            when (errorCode) {
                ERROR_CAPTURE_IN_PROGRESS -> CaptureApiOutcome.RetryableError(
                    optionalString(json, "display_summary").nonBlankOr("Still working..."),
                )
                ERROR_APPROVAL_REQUIRED -> {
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
                }
                else -> parseCapturePermanentError(json, errorCode, summary, clientCaptureId)
            }
        }
        400, 404, 413 -> {
            val errorCode = json?.optString("error").nonBlankOr("invalid_request")
            val summary = json?.optString("display_summary").nonBlankOr("Request failed ($statusCode)")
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
                    json?.optString("display_summary").nonBlankOr(
                        if (statusCode == 429) "Rate limit reached" else "Server error ($statusCode)",
                    ),
                )
            }
        }
    }

    private fun isEventStream(contentType: String?): Boolean {
        val mediaType = contentType?.substringBefore(';')?.trim() ?: return false
        return mediaType.equals("text/event-stream", ignoreCase = true)
    }

    private fun strictString(json: JSONObject, key: String): String? =
        if (!json.has(key)) null else json.opt(key) as? String

    private fun strictInt(json: JSONObject, key: String): Int? = when (val value = if (json.has(key)) json.opt(key) else null) {
        is Int -> value
        is Long -> value.takeIf { it in Int.MIN_VALUE..Int.MAX_VALUE }?.toInt()
        else -> null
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

    private fun positiveCount(json: JSONObject, key: String): Int? = when (val value = json.opt(key)) {
        is Int -> value.takeIf { it > 0 }
        is Long -> value.takeIf { it > 0L && it <= Int.MAX_VALUE }?.toInt()
        else -> null
    }

    private fun sourceCount(json: JSONObject): Int? {
        if (!json.optBoolean("search_used", false)) return null
        return positiveCount(json, "search_source_count")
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
            memoryRecallCount = positiveCount(json, "memory_recall_count"),
            conversationId = optionalString(json, "conversation_id"),
            mcpActions = parseMcpActions(json.optJSONArray("mcp_actions")),
            outcome = optionalString(json, "outcome"),
            confirmedActionCount = optionalInt(json, "confirmed_action_count"),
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
        const val ERROR_CAPTURE_IN_PROGRESS = "capture_in_progress"
        private const val ACCEPT_JSON = "application/json"
        private const val ACCEPT_EVENT_STREAM = "text/event-stream"
        private val PERMANENT_CAPTURE_ERRORS = setOf(
            "stale_capture", "write_outcome_unknown", "approval_invalidated", "approval_denied",
            "approval_unavailable", "legacy_integration_removed", "tool_denied",
            "connection_disabled", "connection_authorization_required", "authorization_changed",
            "search_attribution_unavailable",
        )
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

        fun defaultHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(55, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .build()

        fun normalizeEndpoint(value: String): String {
            val url = value.trim().trimEnd('/').toHttpUrl()
            require(url.scheme == "https" || url.scheme == "http")
            require(url.username.isEmpty() && url.password.isEmpty() && url.query == null && url.fragment == null)
            return url.toString().trimEnd('/')
        }
    }
}
