package com.wearosharness

import com.wearosharness.network.*
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test

class WorkerApiClientContractTest {
    private lateinit var server: MockWebServer
    private lateinit var client: WorkerApiClient

    @Before fun setUp() { server = MockWebServer().also { it.start() }; client = WorkerApiClient(server.url("/").toString().trimEnd('/')) }
    @After fun tearDown() { server.shutdown() }

    @Test fun healthCheckRequiresOkJsonAndSendsNoAuthorization() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"status":"ok"}"""))
        assertTrue(client.checkHealth())
        assertNull(server.takeRequest().getHeader("Authorization"))
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"status":"unhealthy"}"""))
        assertFalse(client.checkHealth())
    }

    @Test fun healthCheckDoesNotFollowRedirect() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(302).addHeader("Location", "/elsewhere"))
        assertFalse(client.checkHealth())
        assertEquals(1, server.requestCount)
    }

    @Test fun parsesGenericCaptureActions() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap-1","client_capture_id":"client-1","transcript":"do it",
          "actions":[{"domain":"tasks","op":"create","title":"Record","external_id":"r1","provider":"Remote","connection_id":"conn","connection_name":"Remote service"}],
          "mcp_actions":[{"invocationId":"i1","connectionId":"conn","connectionName":"Remote service","toolName":"write_record","isReadOnly":false,"isError":false,"summary":"Created","truncated":false}],
          "outcome":"completed","confirmed_action_count":1
        }"""))
        val result = client.uploadCapture("token", byteArrayOf(1), "audio/mp4", "2026-12-18T12:00:00Z", "UTC", "client-1") as CaptureApiOutcome.Success
        assertEquals("completed", result.response.outcome)
        assertEquals(1, result.response.confirmedActionCount)
        assertEquals("Remote service", result.response.mcpActions.single().connectionName)
        assertEquals("write_record", result.response.mcpActions.single().toolName)
        assertEquals("Remote", result.response.actions.single().provider)
    }

    @Test fun preservesGenericApprovalPreviewAndPartialChanges() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{
          "error":"approval_required","display_summary":"Review action","capture_id":"cap-partial",
          "actions":[{"domain":"calendar","op":"create","title":"Meeting","external_id":"e1","detail":"Added"}],
          "approval":{"id":"approval-1","kind":"mcp_tool","source":"local_permission","service":"Remote","connection_id":"conn","connection_name":"Remote service","tool":"create_record","action_label":"Remote service: create_record","message":"Allow?","question":"Proceed?","arguments_preview":"title=Meeting","redacted_arguments":{"title":"Meeting","token":"[redacted]"},"allow_once":true}
        }"""))
        val result = client.uploadCapture("token", byteArrayOf(2), "audio/mp4", "2026-12-18T12:00:00Z", "UTC", "client-2") as CaptureApiOutcome.ApprovalRequired
        assertEquals("cap-partial", result.partialCaptureId)
        assertEquals("conn", result.approval.connectionId)
        assertEquals("Remote service: create_record", result.approval.actionLabel)
        assertEquals("[redacted]", result.approval.redactedArguments["token"])
        assertEquals("e1", result.partialCapture?.actions?.single()?.externalId)
    }

    @Test fun keepsUnknownOutcomePermanentAndCarriesGenericReconnectDetails() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(502).setBody("""{"error":"write_outcome_unknown","outcome":"unknown","capture_id":"cap-u","display_summary":"Check before retrying"}"""))
        val unknown = client.uploadCapture("token", byteArrayOf(3), "audio/mp4", "2026-12-18T12:00:00Z", "UTC", "client-3") as CaptureApiOutcome.PermanentError
        assertEquals("write_outcome_unknown", unknown.errorCode)
        assertEquals("cap-u", unknown.partialCapture?.captureId)

        server.enqueue(MockResponse().setResponseCode(403).setBody("""{"error":"connection_authorization_required","display_summary":"Reconnect Remote","provider":"mcp","connection_id":"conn","connection_name":"Remote service"}"""))
        val auth = client.uploadCapture("token", byteArrayOf(4), "audio/mp4", "2026-12-18T12:00:00Z", "UTC", "client-4") as CaptureApiOutcome.GoogleAuthRequired
        assertEquals("conn", auth.connectionId)
        assertEquals("Remote service", auth.connectionName)
        assertEquals("mcp", auth.providerName)
        assertEquals("connection_authorization_required", auth.errorCode)
        assertTrue(auth.setupUrl.endsWith("/setup"))
    }

    @Test fun parsesPermanentErrorConnectionMetadata() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{
          "error":"approval_denied","display_summary":"GitHub action declined","message":"User declined",
          "connection_id":"conn-gh","connection_name":"GitHub","tool_name":"create_issue"
        }"""))
        val denied = client.uploadCapture("token", byteArrayOf(5), "audio/mp4", "2026-12-18T12:00:00Z", "UTC", "client-5") as CaptureApiOutcome.PermanentError
        assertEquals("approval_denied", denied.errorCode)
        assertEquals("conn-gh", denied.connectionId)
        assertEquals("GitHub", denied.connectionName)
        assertEquals("create_issue", denied.toolName)
        assertEquals("User declined", denied.message)
    }

    @Test fun distinguishesRateLimitsFromPartialWrites() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(429).setBody("""{"error":"ai_rate_limited","display_summary":"AI rate limit reached"}"""))
        val queued = client.uploadCapture("token", byteArrayOf(1), "audio/mp4", "2026-12-18T12:00:00Z", "UTC", "client-1") as CaptureApiOutcome.RetryableError
        assertEquals("AI rate limit reached", queued.message)

        server.enqueue(MockResponse().setResponseCode(429).setBody("""{"error":"ai_rate_limited","display_summary":"Some changes completed","display_subtitle":"AI rate limit reached","capture_id":"cap-partial","outcome":"partial","confirmed_action_count":1}"""))
        val partial = client.uploadCapture("token", byteArrayOf(1), "audio/mp4", "2026-12-18T12:00:00Z", "UTC", "client-1") as CaptureApiOutcome.PermanentError
        assertEquals("ai_rate_limited", partial.errorCode)
        assertEquals(1, partial.partialCapture?.confirmedActionCount)
        assertEquals("AI rate limit reached", partial.partialCapture?.displaySubtitle)
    }

    @Test fun parsesLegacyResponseAndConversationGenericMetadata() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap-legacy","client_capture_id":"client-legacy","transcript":"Buy milk",
          "actions":[{"domain":"tasks","op":"create","title":"Buy milk","external_id":"t1","detail":"Today"}],
          "display_summary":"Task added","display_subtitle":"Buy milk","connection_name":null
        }"""))
        val legacy = client.uploadCapture("token", byteArrayOf(6), "audio/mp4", "2026-12-18T12:00:00Z", "UTC", "client-legacy") as CaptureApiOutcome.Success
        assertNull(legacy.response.outcome)
        assertNull(legacy.response.connectionName)
        assertTrue(legacy.response.mcpActions.isEmpty())
        assertEquals("tasks", legacy.response.actions.single().domain)

        server.enqueue(MockResponse().setResponseCode(200).setBody("""{
          "conversation_id":"conv-1","title":"Ship it","updated_at":"2026-12-18T12:00:00Z",
          "turns":[{
            "client_capture_id":"c1","question":"Create issue and task","answer":"Both done.","created_at":"2026-12-18T12:00:00Z",
            "capture_id":"cap-1","outcome":"completed","confirmed_action_count":2,
            "actions":[{"domain":"tasks","op":"create","title":"Track","external_id":"t1","detail":"Today","provider":"Google Tasks","connection_id":"c-t","connection_name":"Tasks"}],
            "mcp_actions":[{"invocationId":"inv-1","connectionId":"c-gh","connectionName":"GitHub","toolName":"create_issue","isReadOnly":false,"isError":false,"summary":"Created issue","truncated":false}]
          }]
        }"""))
        val detail = client.getConversation("token", "conv-1") as HistoryResult.Success
        val turn = detail.value.turns.single()
        assertEquals("cap-1", turn.captureId)
        assertEquals("completed", turn.outcome)
        assertEquals(2, turn.confirmedActionCount)
        assertEquals("GitHub", turn.mcpActions.single().connectionName)
        assertEquals("Google Tasks", turn.actions.single().provider)
    }

    @Test fun parsesMcpActionsWithNullJsonFieldsAndSnakeCaseFallback() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap-mcp-null","client_capture_id":"client-mcp-null","transcript":"run",
          "actions":[],
          "mcp_actions":[
            {"invocation_id":"i1","connection_id":"c1","connection_name":"GitHub","tool_name":"create_issue","is_read_only":false,"is_error":false,"summary":"Created","truncated":false},
            {"invocationId":"i2","connectionId":"c2","connectionName":null,"toolName":null,"connection_name":"Slack","tool_name":"post_message","isReadOnly":false,"isError":false,"summary":"Posted","truncated":false},
            {"invocationId":"i3","connectionId":"c3","connectionName":null,"toolName":null,"isReadOnly":false,"isError":false,"summary":"Ignored","truncated":false}
          ],
          "outcome":"completed"
        }"""))
        val res = client.uploadCapture("token", byteArrayOf(7), "audio/mp4", "2026-12-18T12:00:00Z", "UTC", "client-mcp-null") as CaptureApiOutcome.Success
        assertEquals(listOf("GitHub", "Slack"), res.response.mcpActions.map { it.connectionName })
        assertEquals(listOf("create_issue", "post_message"), res.response.mcpActions.map { it.toolName })
    }

    @Test fun ignoresLegacyUndoFieldsAcrossCaptureAndConversationResponses() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap-old-undo","client_capture_id":"client-old-undo","transcript":"Add task",
          "actions":[{"domain":"tasks","op":"create","title":"Prep","external_id":"t1","detail":"Today","reversible":false,"undo_reason":"irreversible"}],
          "mcp_actions":[{"invocationId":"i1","connectionId":"c1","connectionName":"GitHub","toolName":"create_issue","isReadOnly":false,"isError":false,"summary":"Created","truncated":false,"undoAvailable":false}],
          "undo_available":"partial","irreversible_count":1,"outcome":"completed","confirmed_action_count":2,
          "display_summary":"2 actions completed","display_subtitle":""
        }"""))
        val capture = client.uploadCapture("token", byteArrayOf(8), "audio/mp4", "2026-12-18T12:00:00Z", "UTC", "client-old-undo") as CaptureApiOutcome.Success
        assertEquals("cap-old-undo", capture.response.captureId)
        assertEquals(1, capture.response.actions.size)
        assertEquals(1, capture.response.mcpActions.size)
        assertEquals(2, capture.response.confirmedActionCount)

        server.enqueue(MockResponse().setResponseCode(200).setBody("""{
          "conversation_id":"conv-old-undo","title":"Old thread","updated_at":"2026-12-18T12:00:00Z",
          "turns":[{
            "client_capture_id":"t-old","question":"Do it","answer":"Done.","created_at":"2026-12-18T12:00:00Z",
            "capture_id":"cap-old-undo","outcome":"completed","confirmed_action_count":2,
            "undo_available":"partial","irreversible_count":1,"remaining_count":1,"total_reverted_count":0,
            "actions":[{"domain":"tasks","op":"create","title":"Prep","external_id":"t1","detail":"Today","reversible":true,"undo_reason":"legacy"}],
            "mcp_actions":[{"invocationId":"i1","connectionId":"c1","connectionName":"GitHub","toolName":"create_issue","isReadOnly":false,"isError":false,"summary":"Created","truncated":false,"undoAvailable":true}]
          }]
        }"""))
        val detail = client.getConversation("token", "conv-old-undo") as HistoryResult.Success
        val turn = detail.value.turns.single()
        assertEquals("t-old", turn.clientCaptureId)
        assertEquals(1, turn.actions.size)
        assertEquals(1, turn.mcpActions.size)
        assertEquals(2, turn.confirmedActionCount)
    }

    @Test fun parsesPositiveMemoryRecallCountAndIgnoresInvalidValues() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap-mem-pos","client_capture_id":"client-mem-pos","transcript":"What coffee do I like?",
          "answer":"Oat latte.","memory_recall_count":3
        }"""))
        val positive = client.uploadCapture("token", byteArrayOf(1), "audio/mp4", "2026-12-21T00:00:00Z", "UTC", "client-mem-pos") as CaptureApiOutcome.Success
        assertEquals(3, positive.response.memoryRecallCount)

        val invalidValues = listOf(
            null,
            "null",
            "0",
            "-2",
            "1.5",
            "2.0",
            """"3"""",
            "true",
            "false",
        )
        for ((index, rawValue) in invalidValues.withIndex()) {
            val field = if (rawValue == null) "" else ""","memory_recall_count":$rawValue"""
            server.enqueue(MockResponse().setResponseCode(201).setBody(
                """{"capture_id":"cap-mem-$index","client_capture_id":"c-$index","transcript":"q","answer":"a"$field}""",
            ))
            val res = client.uploadCapture("token", byteArrayOf(1), "audio/mp4", "2026-12-21T00:00:00Z", "UTC", "c-$index") as CaptureApiOutcome.Success
            assertNull("capture memory_recall_count=$rawValue should be ignored", res.response.memoryRecallCount)
        }

        server.enqueue(MockResponse().setResponseCode(200).setBody("""{
          "conversation_id":"conv-mem","title":"Coffee","updated_at":"2026-12-21T00:00:00Z",
          "turns":[
            {"client_capture_id":"t-valid","question":"q1","answer":"a1","created_at":"2026-12-21T00:00:00Z","actions":[],"memory_recall_count":2},
            {"client_capture_id":"t-missing","question":"q2","answer":"a2","created_at":"2026-12-21T00:01:00Z","actions":[]},
            {"client_capture_id":"t-null","question":"q3","answer":"a3","created_at":"2026-12-21T00:02:00Z","actions":[],"memory_recall_count":null},
            {"client_capture_id":"t-zero","question":"q4","answer":"a4","created_at":"2026-12-21T00:03:00Z","actions":[],"memory_recall_count":0},
            {"client_capture_id":"t-neg","question":"q5","answer":"a5","created_at":"2026-12-21T00:04:00Z","actions":[],"memory_recall_count":-3},
            {"client_capture_id":"t-float","question":"q6","answer":"a6","created_at":"2026-12-21T00:05:00Z","actions":[],"memory_recall_count":2.5},
            {"client_capture_id":"t-str","question":"q7","answer":"a7","created_at":"2026-12-21T00:06:00Z","actions":[],"memory_recall_count":"2"},
            {"client_capture_id":"t-bool","question":"q8","answer":"a8","created_at":"2026-12-21T00:07:00Z","actions":[],"memory_recall_count":true}
          ]
        }"""))
        val detail = client.getConversation("token", "conv-mem") as HistoryResult.Success
        val turns = detail.value.turns.associateBy { it.clientCaptureId }
        assertEquals(2, turns.getValue("t-valid").memoryRecallCount)
        for (id in listOf("t-missing", "t-null", "t-zero", "t-neg", "t-float", "t-str", "t-bool")) {
            assertNull("turn $id memoryRecallCount should be null", turns.getValue(id).memoryRecallCount)
        }
    }

    @Test fun parsesSourceCountInBoundsAndIgnoresInvalidValuesWithoutAffectingMemoryCount() = runBlocking {
        for (valid in listOf(1, 5, 50)) {
            server.enqueue(MockResponse().setResponseCode(201).setBody(
                """{"capture_id":"cap-src-$valid","client_capture_id":"c-src-$valid","transcript":"q","answer":"a","source_count":$valid,"memory_recall_count":51}""",
            ))
            val res = client.uploadCapture("token", byteArrayOf(1), "audio/mp4", "2026-12-28T00:00:00Z", "UTC", "c-src-$valid") as CaptureApiOutcome.Success
            assertEquals(valid, res.response.sourceCount)
            assertEquals(51, res.response.memoryRecallCount)
        }

        // Missing source_count immediately after a positive source_count yields null (no stale value)
        server.enqueue(MockResponse().setResponseCode(201).setBody(
            """{"capture_id":"cap-src-older","client_capture_id":"c-src-older","transcript":"q","answer":"a"}""",
        ))
        val older = client.uploadCapture("token", byteArrayOf(1), "audio/mp4", "2026-12-28T00:00:00Z", "UTC", "c-src-older") as CaptureApiOutcome.Success
        assertNull(older.response.sourceCount)
        assertNull(older.response.memoryRecallCount)

        val invalidValues = listOf(
            null,
            "null",
            "0",
            "-1",
            "51",
            "1.5",
            "2.0",
            """"3"""",
            "true",
            "false",
            "9007199254740993",
            "99999999999999999999999999",
            "1e2",
            "[]",
            "{}",
        )
        for ((index, rawValue) in invalidValues.withIndex()) {
            val field = if (rawValue == null) "" else ""","source_count":$rawValue"""
            server.enqueue(MockResponse().setResponseCode(201).setBody(
                """{"capture_id":"cap-src-bad-$index","client_capture_id":"c-bad-$index","transcript":"q","answer":"a"$field}""",
            ))
            val res = client.uploadCapture("token", byteArrayOf(1), "audio/mp4", "2026-12-28T00:00:00Z", "UTC", "c-bad-$index") as CaptureApiOutcome.Success
            assertNull("capture source_count=$rawValue should be ignored", res.response.sourceCount)
            assertEquals("a", res.response.answer)
        }

        server.enqueue(MockResponse().setResponseCode(200).setBody("""{
          "conversation_id":"conv-src","title":"Weather","updated_at":"2026-12-28T00:00:00Z",
          "turns":[
            {"client_capture_id":"t-1","question":"q1","answer":"a1","created_at":"2026-12-28T00:00:00Z","actions":[],"source_count":1},
            {"client_capture_id":"t-5","question":"q2","answer":"a2","created_at":"2026-12-28T00:01:00Z","actions":[],"source_count":5},
            {"client_capture_id":"t-missing-after-pos","question":"q3","answer":"a3","created_at":"2026-12-28T00:02:00Z","actions":[]},
            {"client_capture_id":"t-50","question":"q4","answer":"a4","created_at":"2026-12-28T00:03:00Z","actions":[],"source_count":50},
            {"client_capture_id":"t-51","question":"q5","answer":"a5","created_at":"2026-12-28T00:04:00Z","actions":[],"source_count":51},
            {"client_capture_id":"t-null","question":"q6","answer":"a6","created_at":"2026-12-28T00:05:00Z","actions":[],"source_count":null},
            {"client_capture_id":"t-zero","question":"q7","answer":"a7","created_at":"2026-12-28T00:06:00Z","actions":[],"source_count":0},
            {"client_capture_id":"t-neg","question":"q8","answer":"a8","created_at":"2026-12-28T00:07:00Z","actions":[],"source_count":-1},
            {"client_capture_id":"t-float","question":"q9","answer":"a9","created_at":"2026-12-28T00:08:00Z","actions":[],"source_count":1.5},
            {"client_capture_id":"t-float-zero","question":"q10","answer":"a10","created_at":"2026-12-28T00:09:00Z","actions":[],"source_count":2.0},
            {"client_capture_id":"t-str","question":"q11","answer":"a11","created_at":"2026-12-28T00:10:00Z","actions":[],"source_count":"3"},
            {"client_capture_id":"t-bool","question":"q12","answer":"a12","created_at":"2026-12-28T00:11:00Z","actions":[],"source_count":true},
            {"client_capture_id":"t-unsafe","question":"q13","answer":"a13","created_at":"2026-12-28T00:12:00Z","actions":[],"source_count":9007199254740993},
            {"client_capture_id":"t-huge","question":"q14","answer":"a14","created_at":"2026-12-28T00:13:00Z","actions":[],"source_count":99999999999999999999999999}
          ]
        }"""))
        val detail = client.getConversation("token", "conv-src") as HistoryResult.Success
        val turns = detail.value.turns.associateBy { it.clientCaptureId }
        assertEquals(1, turns.getValue("t-1").sourceCount)
        assertEquals(5, turns.getValue("t-5").sourceCount)
        assertEquals(50, turns.getValue("t-50").sourceCount)
        for (id in listOf("t-missing-after-pos", "t-51", "t-null", "t-zero", "t-neg", "t-float", "t-float-zero", "t-str", "t-bool", "t-unsafe", "t-huge")) {
            assertNull("turn $id sourceCount should be null", turns.getValue(id).sourceCount)
        }
    }

    @Test fun mapsCaptureInProgressToRetryableAndKeepsBackgroundUpstreamErrorRetryable() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"error":"capture_in_progress","display_summary":"Still working..."}"""))
        val inProgress = client.uploadCapture("token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "client-busy") as CaptureApiOutcome.RetryableError
        assertEquals("Still working...", inProgress.message)
        assertEquals("application/json", server.takeRequest().getHeader("Accept"))

        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"error":"capture_in_progress"}"""))
        val fallback = client.uploadCapture("token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "client-busy-2") as CaptureApiOutcome.RetryableError
        assertEquals("Still working...", fallback.message)

        server.enqueue(MockResponse().setResponseCode(502).setBody("""{"error":"upstream_error","display_summary":"Upstream error"}"""))
        val upstream = client.uploadCapture("token", byteArrayOf(1), "audio/mp4", "2026-12-26T00:00:00Z", "UTC", "client-502") as CaptureApiOutcome.RetryableError
        assertEquals("Upstream error", upstream.message)
    }
}
