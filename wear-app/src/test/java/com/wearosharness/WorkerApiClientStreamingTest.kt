package com.wearosharness

import com.wearosharness.network.ApprovalDecisionHeader
import com.wearosharness.network.CaptureApiOutcome
import com.wearosharness.network.CaptureStreamEventDto
import com.wearosharness.network.StopCaptureOutcome
import com.wearosharness.network.WorkerApiClient
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class WorkerApiClientStreamingTest {
    private lateinit var server: MockWebServer
    private lateinit var client: WorkerApiClient

    @Before
    fun setUp() {
        server = MockWebServer().also { it.start() }
        client = WorkerApiClient(server.url("/").toString().trimEnd('/'))
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun sendsEventStreamAcceptHeaderAuthApprovalAndMultipartFields() = runBlocking {
        val tempAudio = File.createTempFile("capture-stream", ".m4a").apply {
            writeBytes(byteArrayOf(9, 8, 7))
            deleteOnExit()
        }
        server.enqueue(
            sseResponse(
                frame("result", """{"capture_id":"cap-file","client_capture_id":"c-file","transcript":"Hi","actions":[],"display_summary":"Done","display_subtitle":""}"""),
            ),
        )

        val events = mutableListOf<CaptureStreamEventDto>()
        val outcome = client.uploadCaptureStreaming(
            deviceToken = "tok-123",
            audioFile = tempAudio,
            mimeType = "audio/mp4",
            recordedAtIso = "2026-12-26T00:00:00Z",
            timezone = "America/New_York",
            clientCaptureId = "c-file",
            approvalDecision = ApprovalDecisionHeader(id = "appr-1", choice = "allow_once"),
            previousClientCaptureId = "c-prev",
            onEvent = events::add,
        )

        assertTrue(outcome is CaptureApiOutcome.Success)
        val req = server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/v1/capture", req.path)
        assertEquals("text/event-stream", req.getHeader("Accept"))
        assertEquals("Bearer tok-123", req.getHeader("Authorization"))
        assertEquals("c-file", req.getHeader("Idempotency-Key"))
        assertEquals("appr-1", req.getHeader("X-Approval-Id"))
        assertEquals("allow_once", req.getHeader("X-Approval-Decision"))
        val body = req.body.readUtf8()
        assertTrue(body.contains("name=\"previous_client_capture_id\""))
        assertTrue(body.contains("c-prev"))
        assertTrue(body.contains("name=\"client_capture_id\""))
        assertTrue(body.contains("c-file"))
        assertTrue(body.contains("name=\"timezone\""))
        assertTrue(body.contains("America/New_York"))
        assertEquals(1, events.size)
        assertTrue(events.single() is CaptureStreamEventDto.Result)
    }

    @Test
    fun parsesOrderedStagesTranscriptAnswerDeltasWithWhitespaceAndSplitChunks() = runBlocking {
        val streamBody = buildString {
            append(": keepalive\r\n\r\n")
            append("event: stage\r\ndata: {\"stage\":\"analyzing\",\"label\":\"Thinking...\"}\r\n\r\n")
            append("event: transcript\ndata: {\"text\":\"What time is lunch?\"}\n\n")
            append("event: stage\ndata: {\"stage\":\"loading_tools\",\"label\":\"Loading Calendar...\"}\n\n")
            append("event: stage\ndata: {\"stage\":\"running_tool\",\"label\":\"Checking Calendar...\"}\n\n")
            append("event: stage\ndata:{\"stage\":\"generating\",\"label\":\"Writing answer...\"}\n\n")
            append("event: future_event\ndata: {\"ignored\":true}\n\n")
            append("event: stage\ndata: not-json\n\n")
            append("event: answer_delta\ndata: {\"text\":\"Lunch is \"}\n\n")
            append("event: answer_delta\ndata: {\"text\":\"  at 12:30\\n\"}\n\n")
            append("event: answer_delta\ndata: {\"text\":\"UTC 🌍\"}\n\n")
            append("event: result\n")
            append("data: {\"capture_id\":\"cap-1\",\n")
            append("data: \"client_capture_id\":\"c-1\",\"transcript\":\"What time is lunch?\",\n")
            append("data: \"answer\":\"Lunch is   at 12:30\\nUTC 🌍\",\"actions\":[],\"display_summary\":\"Lunch is at 12:30\",\"display_subtitle\":\"\"}\n\n")
            append("event: answer_delta\ndata: {\"text\":\"TRAILING SHOULD BE IGNORED\"}\n\n")
        }
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "text/event-stream; charset=utf-8")
                .setChunkedBody(streamBody, 5),
        )

        val events = mutableListOf<CaptureStreamEventDto>()
        val outcome = client.uploadCaptureStreaming(
            deviceToken = "token",
            audioBytes = byteArrayOf(1),
            mimeType = "audio/mp4",
            recordedAtIso = "2026-12-26T00:00:00Z",
            timezone = "UTC",
            clientCaptureId = "c-1",
            onEvent = events::add,
        )

        val success = outcome as CaptureApiOutcome.Success
        assertEquals("cap-1", success.response.captureId)
        assertEquals("Lunch is   at 12:30\nUTC 🌍", success.response.answer)

        assertEquals(
            listOf(
                CaptureStreamEventDto.Stage("analyzing", "Thinking..."),
                CaptureStreamEventDto.Transcript("What time is lunch?"),
                CaptureStreamEventDto.Stage("loading_tools", "Loading Calendar..."),
                CaptureStreamEventDto.Stage("running_tool", "Checking Calendar..."),
                CaptureStreamEventDto.Stage("generating", "Writing answer..."),
                CaptureStreamEventDto.AnswerDelta("Lunch is "),
                CaptureStreamEventDto.AnswerDelta("  at 12:30\n"),
                CaptureStreamEventDto.AnswerDelta("UTC 🌍"),
                CaptureStreamEventDto.Result(success),
            ),
            events,
        )
    }

    @Test
    fun parsesStreamsWithoutEarlyTranscriptAndIgnoresMalformedOrBlankOptionalEvents() = runBlocking {
        val streamBody = buildString {
            append(frame("stage", """{"stage":"analyzing","label":"Thinking..."}"""))
            append(frame("transcript", """{"text":"   "}"""))
            append(frame("transcript", """{"text":null}"""))
            append(frame("stage", """{"stage":"running_tool","label":"Checking availability..."}"""))
            append(frame("stage", """{"stage":"","label":"Ignored"}"""))
            append(frame("answer_delta", """{"text":""}"""))
            append(frame("answer_delta", """{"text":"Sunny."}"""))
            append(frame("result", """{"capture_id":"cap-no-tr","client_capture_id":"c-no-tr","transcript":"Weather?","answer":"Sunny.","actions":[],"display_summary":"Sunny.","display_subtitle":""}"""))
        }
        server.enqueue(sseResponse(streamBody))

        val events = mutableListOf<CaptureStreamEventDto>()
        val outcome = client.uploadCaptureStreaming(
            "token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-no-tr",
            onEvent = events::add,
        ) as CaptureApiOutcome.Success

        assertEquals("Weather?", outcome.response.transcript)
        assertEquals(
            listOf(
                CaptureStreamEventDto.Stage("analyzing", "Thinking..."),
                CaptureStreamEventDto.Stage("running_tool", "Checking availability..."),
                CaptureStreamEventDto.AnswerDelta("Sunny."),
                CaptureStreamEventDto.Result(outcome),
            ),
            events,
        )
    }

    @Test
    fun deliversEventsIncrementallyBeforeEofAndStopsAtFirstTerminalEvent() = runBlocking {
        val sawStage = CompletableDeferred<Unit>()
        val releaseResult = CountDownLatch(1)
        val allowServerClose = CountDownLatch(1)
        val serverSocket = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            serverSocket.accept().use { socket ->
                val input = socket.getInputStream()
                drainHttpRequest(input)
                val out = socket.getOutputStream()
                val headers = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nConnection: close\r\n\r\n"
                out.write(headers.toByteArray(Charsets.UTF_8))
                out.write(frame("stage", """{"stage":"analyzing","label":"Thinking..."}""").toByteArray(Charsets.UTF_8))
                out.flush()
                assertTrue("Timed out waiting for incremental stage callback", releaseResult.await(5, TimeUnit.SECONDS))
                out.write(frame("result", """{"capture_id":"cap-inc","client_capture_id":"c-inc","transcript":"Hi","actions":[],"display_summary":"Done","display_subtitle":""}""").toByteArray(Charsets.UTF_8))
                out.flush()
                // Hold the socket open until the client has already returned from the terminal event.
                allowServerClose.await(5, TimeUnit.SECONDS)
            }
        }.apply { isDaemon = true; start() }

        try {
            val directClient = WorkerApiClient("http://127.0.0.1:${serverSocket.localPort}")
            val events = mutableListOf<CaptureStreamEventDto>()
            val deferred = async(Dispatchers.IO) {
                directClient.uploadCaptureStreaming(
                    "token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-inc",
                ) { event ->
                    events.add(event)
                    if (event is CaptureStreamEventDto.Stage) {
                        sawStage.complete(Unit)
                    }
                }
            }

            withTimeout(5_000) { sawStage.await() }
            assertEquals(listOf(CaptureStreamEventDto.Stage("analyzing", "Thinking...")), events)
            releaseResult.countDown()

            val outcome = withTimeout(5_000) { deferred.await() } as CaptureApiOutcome.Success
            assertEquals("cap-inc", outcome.response.captureId)
            assertEquals(2, events.size)
            assertTrue(events[1] is CaptureStreamEventDto.Result)
        } finally {
            releaseResult.countDown()
            allowServerClose.countDown()
            serverThread.interrupt()
            serverSocket.close()
        }
    }

    @Test
    fun parsesApprovalRequiredTerminalEventWithPartialCapture() = runBlocking {
        val approvalBody = """{
          "error":"approval_required","display_summary":"Review action","capture_id":"cap-partial",
          "actions":[{"domain":"calendar","op":"create","title":"Meeting","external_id":"e1","detail":"Added"}],
          "approval":{"id":"approval-1","kind":"mcp_tool","source":"local_permission","service":"Remote","connection_id":"conn","connection_name":"Remote service","tool":"create_record","action_label":"Remote service: create_record","message":"Allow?","question":"Proceed?","arguments_preview":"title=Meeting","redacted_arguments":{"title":"Meeting","token":"[redacted]"},"allow_once":true}
        }""".replace("\n", "")
        server.enqueue(
            sseResponse(
                frame("stage", """{"stage":"running_tool","label":"Checking Remote service..."}""") +
                    frame("approval_required", approvalBody) +
                    frame("result", """{"capture_id":"ignored","client_capture_id":"ignored","transcript":"x","actions":[],"display_summary":"Ignored","display_subtitle":""}"""),
            ),
        )

        val events = mutableListOf<CaptureStreamEventDto>()
        val outcome = client.uploadCaptureStreaming(
            "token", byteArrayOf(2), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-appr",
            onEvent = events::add,
        ) as CaptureApiOutcome.ApprovalRequired

        assertEquals("cap-partial", outcome.partialCaptureId)
        assertEquals("approval-1", outcome.approval.id)
        assertEquals("conn", outcome.approval.connectionId)
        assertEquals("[redacted]", outcome.approval.redactedArguments["token"])
        assertEquals("e1", outcome.partialCapture?.actions?.single()?.externalId)
        assertEquals(2, events.size)
        assertEquals(CaptureStreamEventDto.ApprovalRequired(outcome), events[1])
    }

    @Test
    fun routesErrorTerminalEventsThroughSharedOutcomeMapper() = runBlocking {
        // Unknown write outcome (permanent)
        server.enqueue(
            sseResponse(
                frame("error", """{"status":502,"body":{"error":"write_outcome_unknown","outcome":"unknown","capture_id":"cap-u","display_summary":"Check before retrying"}}"""),
            ),
        )
        val events1 = mutableListOf<CaptureStreamEventDto>()
        val unknown = client.uploadCaptureStreaming(
            "token", byteArrayOf(3), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-u", onEvent = events1::add,
        ) as CaptureApiOutcome.PermanentError
        assertEquals("write_outcome_unknown", unknown.errorCode)
        assertEquals("cap-u", unknown.partialCapture?.captureId)
        assertEquals(CaptureStreamEventDto.Error(502, unknown), events1.single())

        // Partial write on 429 (permanent)
        server.enqueue(
            sseResponse(
                frame("error", """{"status":429,"body":{"error":"ai_rate_limited","display_summary":"Some changes completed","capture_id":"cap-p","outcome":"partial","confirmed_action_count":1}}"""),
            ),
        )
        val partial = client.uploadCaptureStreaming(
            "token", byteArrayOf(3), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-p",
        ) as CaptureApiOutcome.PermanentError
        assertEquals("ai_rate_limited", partial.errorCode)
        assertEquals(1, partial.partialCapture?.confirmedActionCount)

        // Authorization required (403)
        server.enqueue(
            sseResponse(
                frame("error", """{"status":403,"body":{"error":"connection_authorization_required","display_summary":"Reconnect Remote","provider":"mcp","connection_id":"conn","connection_name":"Remote service"}}"""),
            ),
        )
        val auth = client.uploadCaptureStreaming(
            "token", byteArrayOf(3), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-auth",
        ) as CaptureApiOutcome.GoogleAuthRequired
        assertEquals("conn", auth.connectionId)
        assertEquals("Remote service", auth.connectionName)
        assertEquals("connection_authorization_required", auth.errorCode)

        // Retryable 502 upstream_error
        server.enqueue(
            sseResponse(
                frame("error", """{"status":502,"body":{"error":"upstream_error","display_summary":"Upstream error"}}"""),
            ),
        )
        val retryable502 = client.uploadCaptureStreaming(
            "token", byteArrayOf(3), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-502",
        ) as CaptureApiOutcome.RetryableError
        assertEquals("Upstream error", retryable502.message)

        // Retryable 429 without partial write
        server.enqueue(
            sseResponse(
                frame("error", """{"status":429,"body":{"error":"ai_rate_limited","display_summary":"AI rate limit reached"}}"""),
            ),
        )
        val retryable429 = client.uploadCaptureStreaming(
            "token", byteArrayOf(3), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-429",
        ) as CaptureApiOutcome.RetryableError
        assertEquals("AI rate limit reached", retryable429.message)

        // Permanent 400 and 403
        server.enqueue(
            sseResponse(
                frame("error", """{"status":400,"body":{"error":"invalid_arguments","display_summary":"Bad request"}}"""),
            ),
        )
        val badReq = client.uploadCaptureStreaming(
            "token", byteArrayOf(3), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-400",
        ) as CaptureApiOutcome.PermanentError
        assertEquals("invalid_arguments", badReq.errorCode)

        server.enqueue(
            sseResponse(
                frame("error", """{"status":403,"body":{"error":"tool_denied","display_summary":"Denied","connection_id":"c1","tool_name":"delete_item"}}"""),
            ),
        )
        val denied = client.uploadCaptureStreaming(
            "token", byteArrayOf(3), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-403",
        ) as CaptureApiOutcome.PermanentError
        assertEquals("tool_denied", denied.errorCode)
        assertEquals("delete_item", denied.toolName)

        // 409 capture_in_progress inside SSE error envelope
        server.enqueue(
            sseResponse(
                frame("error", """{"status":409,"body":{"error":"capture_in_progress","display_summary":"Still working..."}}"""),
            ),
        )
        val busy = client.uploadCaptureStreaming(
            "token", byteArrayOf(3), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-busy",
        ) as CaptureApiOutcome.RetryableError
        assertEquals("Still working...", busy.message)
    }

    @Test
    fun handlesNonSseJsonResponsesAndCaptureInProgressConflict() = runBlocking {
        // 201 JSON fallback (older Worker)
        server.enqueue(
            MockResponse()
                .setResponseCode(201)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"capture_id":"cap-json","client_capture_id":"c-json","transcript":"Hi","actions":[],"display_summary":"Done","display_subtitle":""}"""),
        )
        val success = client.uploadCaptureStreaming(
            "token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-json",
        ) as CaptureApiOutcome.Success
        assertEquals("cap-json", success.response.captureId)

        // 401
        server.enqueue(MockResponse().setResponseCode(401).setHeader("Content-Type", "application/json").setBody("""{"error":"unauthorized","display_summary":"Revoked"}"""))
        assertEquals(
            CaptureApiOutcome.UnauthorizedDevice,
            client.uploadCaptureStreaming("token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-401"),
        )

        // 400
        server.enqueue(MockResponse().setResponseCode(400).setHeader("Content-Type", "application/json").setBody("""{"error":"invalid_audio","display_summary":"Bad audio"}"""))
        val bad = client.uploadCaptureStreaming("token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-400") as CaptureApiOutcome.PermanentError
        assertEquals("invalid_audio", bad.errorCode)

        // 409 capture_in_progress -> RetryableError("Still working...")
        server.enqueue(MockResponse().setResponseCode(409).setHeader("Content-Type", "application/json").setBody("""{"error":"capture_in_progress","display_summary":"Still working..."}"""))
        val busy = client.uploadCaptureStreaming("token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-busy") as CaptureApiOutcome.RetryableError
        assertEquals("Still working...", busy.message)

        // 429 & 502
        server.enqueue(MockResponse().setResponseCode(429).setHeader("Content-Type", "application/json").setBody("""{"error":"ai_rate_limited","display_summary":"AI rate limit reached"}"""))
        val rate = client.uploadCaptureStreaming("token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-429") as CaptureApiOutcome.RetryableError
        assertEquals("AI rate limit reached", rate.message)

        server.enqueue(MockResponse().setResponseCode(502).setHeader("Content-Type", "application/json").setBody("""{"error":"upstream_error","display_summary":"Upstream error"}"""))
        val upstream = client.uploadCaptureStreaming("token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-502") as CaptureApiOutcome.RetryableError
        assertEquals("Upstream error", upstream.message)
    }

    @Test
    fun mapsEofWithoutTerminalEventMalformedTerminalAndIoErrorsToRetryable() = runBlocking {
        // EOF after partial non-terminal events
        server.enqueue(
            sseResponse(
                frame("stage", """{"stage":"analyzing","label":"Thinking..."}""") +
                    frame("answer_delta", """{"text":"Partial"}"""),
            ),
        )
        val eof = client.uploadCaptureStreaming(
            "token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-eof",
        ) as CaptureApiOutcome.RetryableError
        assertTrue(eof.message.contains("Stream ended"))

        // EOF on terminal frame missing trailing blank line
        server.enqueue(
            sseResponse(
                """event: result""" + "\n" + """data: {"capture_id":"cap-trunc","client_capture_id":"c-trunc","transcript":"Hi","actions":[],"display_summary":"Done","display_subtitle":""}""",
            ),
        )
        assertTrue(
            client.uploadCaptureStreaming("token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-trunc")
                is CaptureApiOutcome.RetryableError,
        )

        // Malformed result JSON
        server.enqueue(sseResponse(frame("result", "{not-json")))
        val badResultEvents = mutableListOf<CaptureStreamEventDto>()
        val badResult = client.uploadCaptureStreaming(
            "token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-bad-res",
            onEvent = badResultEvents::add,
        )
        assertTrue(badResult is CaptureApiOutcome.RetryableError)
        assertTrue(badResultEvents.isEmpty())

        // Malformed error status (200 is not an error status)
        server.enqueue(sseResponse(frame("error", """{"status":200,"body":{"capture_id":"nope"}}""")))
        assertTrue(
            client.uploadCaptureStreaming("token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-bad-err")
                is CaptureApiOutcome.RetryableError,
        )

        // Malformed error body (non-object)
        server.enqueue(sseResponse(frame("error", """{"status":502,"body":"oops"}""")))
        assertTrue(
            client.uploadCaptureStreaming("token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-bad-body")
                is CaptureApiOutcome.RetryableError,
        )

        // Result missing capture_id
        server.enqueue(sseResponse(frame("result", """{"transcript":"hi","actions":[]}""")))
        assertTrue(
            client.uploadCaptureStreaming("token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-no-id")
                is CaptureApiOutcome.RetryableError,
        )

        // Mid-stream disconnect (IOException)
        val fastClient = WorkerApiClient(
            server.url("/").toString().trimEnd('/'),
            OkHttpClient.Builder().readTimeout(2, TimeUnit.SECONDS).build(),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "text/event-stream; charset=utf-8")
                .setBody(frame("stage", """{"stage":"analyzing","label":"Thinking..."}"""))
                .setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY),
        )
        val ioOutcome = fastClient.uploadCaptureStreaming(
            "token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "c-io",
        )
        assertTrue(ioOutcome is CaptureApiOutcome.RetryableError)
        assertNull((ioOutcome as? CaptureApiOutcome.Success)?.response)
    }

    @Test
    fun stopCaptureMaps202StoppedCompletedErrorsAndConflicts() = runBlocking {
        // 202 Accepted
        server.enqueue(
            MockResponse()
                .setResponseCode(202)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"status":"stopping","client_capture_id":"c-stop-1"}"""),
        )
        val pending = client.stopCapture("tok-1", "c-stop-1") as StopCaptureOutcome.Pending
        assertEquals("c-stop-1", pending.clientCaptureId)
        val req = server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/v1/capture/stop", req.path)
        assertEquals("Bearer tok-1", req.getHeader("Authorization"))
        assertTrue(req.body.readUtf8().contains(""""client_capture_id":"c-stop-1""""))

        // 200 stopped with actions and write_outcome_unknown
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"capture_id":"srv-s","client_capture_id":"c-stop-1","outcome":"stopped","display_summary":"You stopped this response.","transcript":"Add milk","conversation_id":"conv-1","error":"write_outcome_unknown","confirmed_action_count":1,"actions":[{"domain":"tasks","op":"create","title":"Milk","external_id":"t1","detail":"Tasks"}]}"""),
        )
        val stopped = client.stopCapture("tok-1", "c-stop-1") as StopCaptureOutcome.Settled
        val stoppedResp = (stopped.outcome as CaptureApiOutcome.Success).response
        assertEquals("stopped", stoppedResp.outcome)
        assertEquals("You stopped this response.", stoppedResp.displaySummary)
        assertEquals("Add milk", stoppedResp.transcript)
        assertNull(stoppedResp.answer)
        assertEquals("conv-1", stoppedResp.conversationId)
        assertEquals("write_outcome_unknown", stoppedResp.errorCode)
        assertEquals(1, stoppedResp.confirmedActionCount)
        assertEquals(1, stoppedResp.actions.size)

        // 200 completed capture won race
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"capture_id":"srv-win","client_capture_id":"c-stop-1","transcript":"Hi","answer":"Done!","actions":[],"display_summary":"Done","display_subtitle":""}"""),
        )
        val won = client.stopCapture("tok-1", "c-stop-1") as StopCaptureOutcome.Settled
        assertEquals("Done!", (won.outcome as CaptureApiOutcome.Success).response.answer)

        // 401 unauthorized
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"unauthorized"}"""))
        assertEquals(StopCaptureOutcome.Unauthorized, client.stopCapture("tok-1", "c-stop-1"))

        // 404 context_not_found
        server.enqueue(MockResponse().setResponseCode(404).setBody("""{"error":"context_not_found"}"""))
        assertEquals(StopCaptureOutcome.NotFound, client.stopCapture("tok-1", "c-stop-1"))

        // 400 invalid_request
        server.enqueue(MockResponse().setResponseCode(400).setBody("""{"error":"invalid_request","display_summary":"Bad id"}"""))
        val bad = client.stopCapture("tok-1", "c-stop-1") as StopCaptureOutcome.PermanentError
        assertEquals("invalid_request", bad.errorCode)
        assertEquals("Bad id", bad.message)

        // 409 saved error
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"error":"ambiguous_target","display_summary":"Ambiguous target"}"""))
        val conflict = client.stopCapture("tok-1", "c-stop-1") as StopCaptureOutcome.Settled
        assertEquals("ambiguous_target", (conflict.outcome as CaptureApiOutcome.PermanentError).errorCode)

        // 503 retryable
        server.enqueue(MockResponse().setResponseCode(503).setBody("""{"error":"upstream_error","display_summary":"Busy"}"""))
        val retry = client.stopCapture("tok-1", "c-stop-1") as StopCaptureOutcome.RetryableError
        assertEquals("Busy", retry.message)
    }

    @Test
    fun parsesSourceCountOnTerminalSseResultAndIgnoresInvalidOrMissingValues() = runBlocking {
        for (valid in listOf(1, 5, 50)) {
            server.enqueue(
                sseResponse(
                    frame("stage", """{"stage":"generating","label":"Writing answer..."}""") +
                        frame("result", """{"capture_id":"cap-sse-$valid","client_capture_id":"c-sse-$valid","transcript":"Hi","answer":"Done","actions":[],"display_summary":"Done","display_subtitle":"","source_count":$valid,"memory_recall_count":2}"""),
                ),
            )
            val outcome = client.uploadCaptureStreaming(
                "token", byteArrayOf(1), "audio/mp4", "2026-12-28T00:00:00Z", "UTC", "c-sse-$valid",
            ) as CaptureApiOutcome.Success
            assertEquals(valid, outcome.response.sourceCount)
            assertEquals(2, outcome.response.memoryRecallCount)
        }

        // Missing source_count after a positive SSE result yields null
        server.enqueue(
            sseResponse(
                frame("result", """{"capture_id":"cap-sse-missing","client_capture_id":"c-sse-missing","transcript":"Hi","answer":"Plain","actions":[],"display_summary":"Plain","display_subtitle":""}"""),
            ),
        )
        val missing = client.uploadCaptureStreaming(
            "token", byteArrayOf(1), "audio/mp4", "2026-12-28T00:00:00Z", "UTC", "c-sse-missing",
        ) as CaptureApiOutcome.Success
        assertNull(missing.response.sourceCount)

        for ((index, rawValue) in listOf("null", "0", "-1", "51", "1.5", "2.0", """"3"""", "true", "9007199254740993", "99999999999999999999999999").withIndex()) {
            server.enqueue(
                sseResponse(
                    frame("result", """{"capture_id":"cap-sse-bad-$index","client_capture_id":"c-sse-bad-$index","transcript":"Hi","answer":"Still ok","actions":[],"display_summary":"Ok","display_subtitle":"","source_count":$rawValue}"""),
                ),
            )
            val outcome = client.uploadCaptureStreaming(
                "token", byteArrayOf(1), "audio/mp4", "2026-12-28T00:00:00Z", "UTC", "c-sse-bad-$index",
            ) as CaptureApiOutcome.Success
            assertNull("SSE source_count=$rawValue should be ignored", outcome.response.sourceCount)
            assertEquals("Still ok", outcome.response.answer)
        }
    }

    private fun sseResponse(body: String): MockResponse =
        MockResponse()
            .setResponseCode(200)
            .setHeader("Content-Type", "text/event-stream; charset=utf-8")
            .setBody(body)

    private fun frame(event: String, data: String): String =
        "event: $event\ndata: $data\n\n"

    private fun drainHttpRequest(input: java.io.InputStream) {
        val headerBytes = java.io.ByteArrayOutputStream()
        var state = 0
        while (state < 4) {
            val b = input.read()
            if (b == -1) return
            headerBytes.write(b)
            state = when {
                state == 0 && b == '\r'.code -> 1
                state == 1 && b == '\n'.code -> 2
                state == 2 && b == '\r'.code -> 3
                state == 3 && b == '\n'.code -> 4
                b == '\r'.code -> 1
                else -> 0
            }
        }
        val headers = headerBytes.toString(Charsets.ISO_8859_1.name())
        val contentLength = headers.lineSequence()
            .firstOrNull { it.startsWith("Content-Length:", ignoreCase = true) }
            ?.substringAfter(':')
            ?.trim()
            ?.toIntOrNull()
            ?: 0
        var remaining = contentLength
        val buf = ByteArray(1024)
        while (remaining > 0) {
            val read = input.read(buf, 0, minOf(buf.size, remaining))
            if (read == -1) return
            remaining -= read
        }
    }
}
