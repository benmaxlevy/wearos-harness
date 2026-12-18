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

    @Test fun parsesGenericCaptureActionsAndUndoCounts() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap-1","client_capture_id":"client-1","transcript":"do it",
          "actions":[{"domain":"tasks","op":"create","title":"Record","external_id":"r1","provider":"Remote","connection_id":"conn","connection_name":"Remote service","reversible":false,"undo_reason":"write is irreversible"}],
          "mcp_actions":[{"invocationId":"i1","connectionId":"conn","connectionName":"Remote service","toolName":"write_record","isReadOnly":false,"isError":false,"summary":"Created","truncated":false,"undoAvailable":false}],
          "outcome":"completed","undo_available":"unavailable","confirmed_action_count":1,"irreversible_count":1
        }"""))
        val result = client.uploadCapture("token", byteArrayOf(1), "audio/mp4", "2026-12-18T12:00:00Z", "UTC", "client-1") as CaptureApiOutcome.Success
        assertEquals("completed", result.response.outcome)
        assertEquals(1, result.response.confirmedActionCount)
        assertEquals("Remote service", result.response.mcpActions.single().connectionName)
        assertEquals("write_record", result.response.mcpActions.single().toolName)
        assertEquals(false, result.response.actions.single().reversible)
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"capture_id":"cap-1","undone":false,"partial":true,"reverted_count":1,"undo_available":"partial","irreversible_count":1,"reversible_count":2,"remaining_count":1,"total_reverted_count":1}"""))
        val undo = client.undoCapture("token", "cap-1") as UndoApiOutcome.Success
        assertEquals(1, undo.revertedCount)
        assertEquals(1, undo.remainingCount)
        assertEquals(1, undo.irreversibleCount)
        assertTrue(undo.partial)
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

    @Test fun parsesPermanentErrorConnectionMetadataAndUndoPartialErrorFields() = runBlocking {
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

        server.enqueue(MockResponse().setResponseCode(403).setBody("""{
          "error":"connection_disabled","display_summary":"Disabled",
          "connection_id":"conn-cal","connection_name":"Google Calendar","tool_name":"delete_event",
          "partial":true,"undo_available":"partial","remaining_count":1,"irreversible_count":1,"total_reverted_count":1
        }"""))
        val undoErr = client.undoCapture("token", "cap-1") as UndoApiOutcome.Error
        assertEquals("connection_disabled", undoErr.errorCode)
        assertEquals(true, undoErr.partial)
        assertEquals("partial", undoErr.undoAvailable)
        assertEquals(1, undoErr.remainingCount)
        assertEquals(1, undoErr.irreversibleCount)
        assertEquals(1, undoErr.totalRevertedCount)
        assertEquals("conn-cal", undoErr.connectionId)
        assertEquals("Google Calendar", undoErr.connectionName)
        assertEquals("delete_event", undoErr.toolName)
    }

    @Test fun parsesLegacyResponseAndConversationGenericMetadata() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap-legacy","client_capture_id":"client-legacy","transcript":"Buy milk",
          "actions":[{"domain":"tasks","op":"create","title":"Buy milk","external_id":"t1","detail":"Today"}],
          "display_summary":"Task added","display_subtitle":"Buy milk","connection_name":null
        }"""))
        val legacy = client.uploadCapture("token", byteArrayOf(6), "audio/mp4", "2026-12-18T12:00:00Z", "UTC", "client-legacy") as CaptureApiOutcome.Success
        assertNull(legacy.response.undoAvailable)
        assertNull(legacy.response.outcome)
        assertNull(legacy.response.connectionName)
        assertTrue(legacy.response.mcpActions.isEmpty())
        assertNull(legacy.response.actions.single().reversible)

        server.enqueue(MockResponse().setResponseCode(200).setBody("""{
          "conversation_id":"conv-1","title":"Ship it","updated_at":"2026-12-18T12:00:00Z",
          "turns":[{
            "client_capture_id":"c1","question":"Create issue and task","answer":"Both done.","created_at":"2026-12-18T12:00:00Z",
            "capture_id":"cap-1","outcome":"completed","undo_available":"partial","confirmed_action_count":2,"irreversible_count":1,"remaining_count":1,"total_reverted_count":0,
            "actions":[{"domain":"tasks","op":"create","title":"Track","external_id":"t1","detail":"Today","provider":"Google Tasks","connection_id":"c-t","connection_name":"Tasks","reversible":true}],
            "mcp_actions":[{"invocationId":"inv-1","connectionId":"c-gh","connectionName":"GitHub","toolName":"create_issue","isReadOnly":false,"isError":false,"summary":"Created issue","truncated":false,"undoAvailable":false}]
          }]
        }"""))
        val detail = client.getConversation("token", "conv-1") as HistoryResult.Success
        val turn = detail.value.turns.single()
        assertEquals("cap-1", turn.captureId)
        assertEquals("partial", turn.undoAvailable)
        assertEquals(2, turn.confirmedActionCount)
        assertEquals(1, turn.irreversibleCount)
        assertEquals("GitHub", turn.mcpActions.single().connectionName)
        assertEquals("Google Tasks", turn.actions.single().provider)
    }

    @Test fun parsesMcpActionsWithNullJsonFieldsAndSnakeCaseFallback() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap-mcp-null","client_capture_id":"client-mcp-null","transcript":"run",
          "actions":[],
          "mcp_actions":[
            {"invocation_id":"i1","connection_id":"c1","connection_name":"GitHub","tool_name":"create_issue","is_read_only":false,"is_error":false,"summary":"Created","truncated":false,"undo_available":false},
            {"invocationId":"i2","connectionId":"c2","connectionName":null,"toolName":null,"connection_name":"Slack","tool_name":"post_message","isReadOnly":false,"isError":false,"summary":"Posted","truncated":false,"undoAvailable":false},
            {"invocationId":"i3","connectionId":"c3","connectionName":null,"toolName":null,"isReadOnly":false,"isError":false,"summary":"Ignored","truncated":false,"undoAvailable":false}
          ],
          "undo_available":"unavailable","outcome":"completed"
        }"""))
        val res = client.uploadCapture("token", byteArrayOf(7), "audio/mp4", "2026-12-18T12:00:00Z", "UTC", "client-mcp-null") as CaptureApiOutcome.Success
        assertEquals(listOf("GitHub", "Slack"), res.response.mcpActions.map { it.connectionName })
        assertEquals(listOf("create_issue", "post_message"), res.response.mcpActions.map { it.toolName })
    }
}
