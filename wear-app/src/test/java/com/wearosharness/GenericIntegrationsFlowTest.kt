package com.wearosharness

import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.CaptureQueueManager
import com.wearosharness.data.CaptureSyncStatus
import com.wearosharness.data.QueueSyncOutcome
import com.wearosharness.network.ApprovalPromptDto
import com.wearosharness.network.CaptureActionDto
import com.wearosharness.network.McpActionDto
import com.wearosharness.network.WorkerApiClient
import com.wearosharness.testutil.InMemoryAudioFiles
import com.wearosharness.testutil.InMemoryDeviceCredentialStore
import com.wearosharness.testutil.InMemoryPendingCaptureDao
import com.wearosharness.ui.CaptureController
import com.wearosharness.ui.CaptureState
import com.wearosharness.ui.analyzeConfirmedActions
import com.wearosharness.ui.formatActionLine
import com.wearosharness.ui.formatApprovalDisplayCopy
import com.wearosharness.ui.formatConfirmedSubtitle
import com.wearosharness.ui.formatDeclinedActionLabel
import com.wearosharness.ui.formatMixedUndoButton
import com.wearosharness.ui.formatMixedUndoHint
import com.wearosharness.ui.formatNoIntegrationsSubtitle
import com.wearosharness.ui.formatPartialUndoRevertedText
import com.wearosharness.ui.formatUnknownOutcomeLines
import com.wearosharness.ui.humanizeToolName
import com.wearosharness.ui.isAnswerUndoAvailable
import com.wearosharness.ui.isUndoExplicitlyAvailable
import com.wearosharness.ui.shouldAutoDismissConfirmed
import com.wearosharness.ui.truncateForWatch
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class GenericIntegrationsFlowTest {

    private lateinit var server: MockWebServer
    private lateinit var apiClient: WorkerApiClient
    private lateinit var store: InMemoryDeviceCredentialStore
    private lateinit var dao: InMemoryPendingCaptureDao
    private lateinit var files: InMemoryAudioFiles
    private lateinit var queueManager: CaptureQueueManager

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        apiClient = WorkerApiClient(server.url("/").toString().trimEnd('/'))
        store = InMemoryDeviceCredentialStore(
            StoredDeviceCredential("tok_owner", "user_owner", "dev_1", "Watch", "2026-12-18T12:00:00Z"),
        )
        dao = InMemoryPendingCaptureDao()
        files = InMemoryAudioFiles()
        queueManager = CaptureQueueManager(store, dao, apiClient, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun askPromptsPerInvocation_allowSkipsPrompt_denyTransitionsToDeclined_andServerElicitationWorks() = runTest {
        val controller = CaptureController(apiClient, store, queueManager, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)

        // 1. Ask invocation #1 -> ApprovalRequired with redacted preview
        val cap1 = "11111111-1111-4111-8111-111111111101"
        files.put("/tmp/$cap1.m4a", byteArrayOf(1, 2))
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{
          "error":"approval_required","display_summary":"GitHub approval needed",
          "approval":{"id":"a1111111-1111-4111-8111-111111111101","kind":"mcp_tool","source":"local_permission","service":"GitHub","connection_id":"conn-gh","connection_name":"GitHub","tool":"create_issue","action_label":"GitHub: create_issue","message":"Allow?","question":"Proceed?","arguments_preview":"title=Fix login token=[redacted]","redacted_arguments":{"title":"Fix login","token":"[redacted]"},"allow_once":true}
        }"""))
        val ask1 = controller.submitRecording(cap1, "/tmp/$cap1.m4a") as CaptureState.ApprovalRequired
        assertEquals("GitHub", ask1.approval.connectionName)
        assertEquals("[redacted]", ask1.approval.redactedArguments["token"])
        assertEquals("title=Fix login token=[redacted]", ask1.approval.argumentsPreview)

        // Approve invocation #1 -> irreversible confirmed result
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap_gh_1","client_capture_id":"$cap1","transcript":"Open issue",
          "actions":[],
          "mcp_actions":[{"invocationId":"inv1","connectionId":"conn-gh","connectionName":"GitHub","toolName":"create_issue","isReadOnly":false,"isError":false,"summary":"GitHub: Issue created","truncated":false,"undoAvailable":false}],
          "undo_available":"unavailable","outcome":"completed","confirmed_action_count":1,"irreversible_count":1,
          "display_summary":"Issue created","display_subtitle":"GitHub · Fix login"
        }"""))
        val done1 = controller.submitApprovalDecision("allow_once") as CaptureState.Confirmed
        assertEquals("unavailable", done1.undoAvailability)
        assertFalse(isUndoExplicitlyAvailable(done1.undoAvailability, done1.actions))
        assertFalse(shouldAutoDismissConfirmed(done1, false, false))
        server.takeRequest()
        val replay1 = server.takeRequest()
        assertEquals("a1111111-1111-4111-8111-111111111101", replay1.getHeader("X-Approval-Id"))
        assertEquals("allow_once", replay1.getHeader("X-Approval-Decision"))

        // 2. Ask invocation #2 -> prompts again with a new approval id, then Deny -> Declined (even without partialCapture)
        val cap2 = "11111111-1111-4111-8111-111111111102"
        files.put("/tmp/$cap2.m4a", byteArrayOf(3, 4))
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{
          "error":"approval_required","display_summary":"GitHub approval needed",
          "approval":{"id":"a2222222-2222-4222-8222-222222222202","kind":"mcp_tool","source":"local_permission","service":"GitHub","connection_id":"conn-gh","connection_name":"GitHub","tool":"create_issue","action_label":"GitHub: create_issue","message":"Allow?","question":"Proceed?","allow_once":true}
        }"""))
        val ask2 = controller.submitRecording(cap2, "/tmp/$cap2.m4a") as CaptureState.ApprovalRequired
        assertEquals("a2222222-2222-4222-8222-222222222202", ask2.approval.id)

        server.enqueue(MockResponse().setResponseCode(403).setBody("""{
          "error":"approval_denied","display_summary":"GitHub action declined",
          "connection_id":"conn-gh","connection_name":"GitHub","tool_name":"create_issue"
        }"""))
        val declined = controller.submitApprovalDecision("deny") as CaptureState.Declined
        assertEquals("GitHub", declined.providerName)
        assertEquals("Create issue not completed", declined.actionLabel)
        assertNull(declined.partialCaptureId)
        server.takeRequest()
        val denyReq = server.takeRequest()
        assertEquals("deny", denyReq.getHeader("X-Approval-Decision"))

        // 3. Allow skips harness approval prompt directly -> Confirmed
        val cap3 = "11111111-1111-4111-8111-111111111103"
        files.put("/tmp/$cap3.m4a", byteArrayOf(5, 6))
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap_allow","client_capture_id":"$cap3","transcript":"Add task",
          "actions":[{"domain":"tasks","op":"create","title":"Fix login","external_id":"t1","backend":"mcp","provider":"Google Tasks","connection_id":"conn-t","connection_name":"Google Tasks","reversible":true}],
          "undo_available":"available","outcome":"completed","confirmed_action_count":1,"irreversible_count":0,
          "display_summary":"Task added","display_subtitle":"Google Tasks · Fix login"
        }"""))
        val allowed = controller.submitRecording(cap3, "/tmp/$cap3.m4a") as CaptureState.Confirmed
        assertEquals("available", allowed.undoAvailability)
        assertTrue(isUndoExplicitlyAvailable(allowed.undoAvailability, allowed.actions))
        assertTrue(shouldAutoDismissConfirmed(allowed, false, true))

        // 4. Server-required elicitation still prompts and displays distinct message
        val cap4 = "11111111-1111-4111-8111-111111111104"
        files.put("/tmp/$cap4.m4a", byteArrayOf(7, 8))
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{
          "error":"approval_required","display_summary":"Google Calendar approval needed",
          "approval":{"id":"a4444444-4444-4444-8444-444444444404","kind":"mcp_tool","source":"server_elicitation","service":"Google Calendar","connection_id":"conn-cal","connection_name":"Google Calendar","tool":"delete_event","action_label":"Google Calendar: delete_event","message":"Delete Standup?","question":"Confirm?","allow_once":true}
        }"""))
        val elicitation = controller.submitRecording(cap4, "/tmp/$cap4.m4a") as CaptureState.ApprovalRequired
        assertEquals("server_elicitation", elicitation.approval.source)
        val copy = formatApprovalDisplayCopy(elicitation.approval)
        assertEquals("Google Calendar approval", copy.title)
        assertEquals("Delete event", copy.primaryText)
        assertEquals("Delete Standup?", copy.detailText)
    }

    @Test
    fun deniedAfterPartialMcpSuccess_usesDeniedProviderNotLastCompletedMcpAction() = runTest {
        val controller = CaptureController(apiClient, store, queueManager, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
        val cap = "22222222-2222-4222-8222-222222222201"
        files.put("/tmp/$cap.m4a", byteArrayOf(1, 2))
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{
          "error":"approval_required","display_summary":"GitHub approval needed","capture_id":"cap_partial",
          "actions":[{"domain":"tasks","op":"create","title":"Prep","external_id":"t1","backend":"mcp","provider":"Google Tasks","connection_id":"conn-t","connection_name":"Google Tasks","reversible":true}],
          "mcp_actions":[{"invocationId":"i1","connectionId":"conn-sl","connectionName":"Slack","toolName":"post_message","isReadOnly":false,"isError":false,"summary":"Posted update","truncated":false,"undoAvailable":false}],
          "undo_available":"partial",
          "approval":{"id":"b1111111-1111-4111-8111-111111111101","kind":"mcp_tool","source":"local_permission","service":"GitHub","connection_id":"conn-gh","connection_name":"GitHub","tool":"create_issue","action_label":"GitHub: create_issue","message":"Allow?","question":"Proceed?","allow_once":true}
        }"""))
        assertTrue(controller.submitRecording(cap, "/tmp/$cap.m4a") is CaptureState.ApprovalRequired)

        server.enqueue(MockResponse().setResponseCode(403).setBody("""{
          "error":"approval_denied","display_summary":"GitHub action declined","capture_id":"cap_partial",
          "actions":[{"domain":"tasks","op":"create","title":"Prep","external_id":"t1","backend":"mcp","provider":"Google Tasks","connection_id":"conn-t","connection_name":"Google Tasks","reversible":true}],
          "mcp_actions":[{"invocationId":"i1","connectionId":"conn-sl","connectionName":"Slack","toolName":"post_message","isReadOnly":false,"isError":false,"summary":"Posted update","truncated":false,"undoAvailable":false}],
          "undo_available":"partial",
          "connection_id":"conn-gh","connection_name":"GitHub","tool_name":"create_issue"
        }"""))
        val declined = controller.submitApprovalDecision("deny") as CaptureState.Declined
        assertEquals("GitHub", declined.providerName)
        assertEquals("Create issue not completed", declined.actionLabel)
        assertEquals("cap_partial", declined.partialCaptureId)
        assertEquals("partial", declined.partialUndoAvailable)
        assertEquals("2 earlier actions completed", declined.completedSummary)
    }

    @Test
    fun reconnectIntegrationUsesConnectionNameNotMcp_isolatesPause_andResumesCaptureAndUndo() = runTest {
        val controller = CaptureController(apiClient, store, queueManager, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
        // Unrelated queued capture stays QUEUED when GitHub requires reconnect
        val unrelated = "33333333-3333-4333-8333-333333333300"
        files.put("/tmp/$unrelated.m4a", byteArrayOf(9))
        queueManager.enqueueRecording(unrelated, "/tmp/$unrelated.m4a", "audio/mp4", "2026-12-18T12:00:00Z", "UTC")

        val cap = "33333333-3333-4333-8333-333333333301"
        files.put("/tmp/$cap.m4a", byteArrayOf(1, 2))
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{
          "error":"connection_authorization_required","display_summary":"Reconnect GitHub",
          "provider":"mcp","connection_id":"conn-gh","connection_name":"GitHub"
        }"""))
        val reconnect = controller.submitRecording(cap, "/tmp/$cap.m4a", previousClientCaptureId = "prev-cap-1") as CaptureState.ReconnectIntegration
        assertEquals("GitHub", reconnect.providerName)
        assertEquals("conn-gh", reconnect.connectionId)
        assertEquals(CaptureSyncStatus.PAUSED_GOOGLE_AUTH.name, dao.getById(cap)?.status)
        assertEquals(CaptureSyncStatus.QUEUED.name, dao.getById(unrelated)?.status)

        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap_gh_ok","client_capture_id":"$cap","transcript":"Create issue",
          "actions":[],"mcp_actions":[{"invocationId":"i1","connectionId":"conn-gh","connectionName":"GitHub","toolName":"create_issue","isReadOnly":false,"isError":false,"summary":"Created","truncated":false,"undoAvailable":false}],
          "undo_available":"unavailable","outcome":"completed","confirmed_action_count":1,"display_summary":"Issue created"
        }"""))
        val resumed = controller.retryAfterIntegrationReconnect() as CaptureState.Confirmed
        assertEquals("cap_gh_ok", resumed.captureId)
        server.takeRequest()
        val retryReq = server.takeRequest().body.readUtf8()
        assertTrue(retryReq.contains(cap))
        assertTrue(retryReq.contains("prev-cap-1"))
        assertEquals(CaptureSyncStatus.QUEUED.name, dao.getById(unrelated)?.status)

        // Undo requiring reconnect on a specific connection resumes that Undo without pausing unrelated captures
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{
          "error":"connection_authorization_required","display_summary":"Reconnect Google Tasks",
          "provider":"mcp","connection_id":"conn-tasks","connection_name":"Google Tasks"
        }"""))
        val undoReconnect = controller.submitUndo("cap_undo_1") as CaptureState.ReconnectIntegration
        assertTrue(undoReconnect.isUndo)
        assertEquals("Google Tasks", undoReconnect.providerName)
        assertEquals(CaptureSyncStatus.QUEUED.name, dao.getById(unrelated)?.status)

        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"capture_id":"cap_undo_1","undone":true,"reverted_count":1}"""))
        val undone = controller.retryAfterIntegrationReconnect() as CaptureState.Undone
        assertEquals("cap_undo_1", undone.captureId)
    }

    @Test
    fun syncReconnectIntegrationTransitionsToReconnectIntegrationState() = runTest {
        val controller = CaptureController(apiClient, store, queueManager, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
        val queued = "33333333-3333-4333-8333-333333333309"
        files.put("/tmp/$queued.m4a", byteArrayOf(1))
        queueManager.enqueueRecording(queued, "/tmp/$queued.m4a", "audio/mp4", "2026-12-18T12:00:00Z", "UTC")
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{
          "error":"connection_authorization_required","display_summary":"Reconnect Notion",
          "provider":"mcp","connection_id":"conn-n","connection_name":"Notion"
        }"""))
        val state = controller.retryAfterGoogleReconnect() as CaptureState.ReconnectIntegration
        assertEquals("Notion", state.providerName)
        assertEquals("conn-n", state.connectionId)
    }

    @Test
    fun noIntegrationsVsGeneralAnswerAndMixedPartialUndoAndErrors() = runTest {
        val controller = CaptureController(apiClient, store, queueManager, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)

        // No integrations
        val c1 = "44444444-4444-4444-8444-444444444401"
        files.put("/tmp/$c1.m4a", byteArrayOf(1))
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"error":"no_integrations","display_summary":"No integrations"}"""))
        val noInt = controller.submitRecording(c1, "/tmp/$c1.m4a") as CaptureState.NoIntegrations
        assertEquals("Connect a service in browser setup.", formatNoIntegrationsSubtitle(noInt.displaySummary))

        // General answer without integrations
        val c2 = "44444444-4444-4444-8444-444444444402"
        files.put("/tmp/$c2.m4a", byteArrayOf(2))
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap_ans","client_capture_id":"$c2","transcript":"What is a lunar eclipse?",
          "answer":"A lunar eclipse occurs when Earth’s shadow falls on the Moon.",
          "actions":[],"outcome":"answer","undo_available":"unavailable","display_summary":"Answer","display_subtitle":""
        }"""))
        val ans = controller.submitRecording(c2, "/tmp/$c2.m4a") as CaptureState.Answer
        assertFalse(ans.canUndo)
        assertNull(ans.actionSummary)

        // Mixed answer + irreversible MCP write shows actionSummary without Undo; read-only MCP does not show actionSummary
        val cRead = "44444444-4444-4444-8444-444444444403"
        files.put("/tmp/$cRead.m4a", byteArrayOf(3))
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap_read","client_capture_id":"$cRead","transcript":"Open issues?",
          "answer":"You have two open issues.","actions":[],
          "mcp_actions":[{"invocationId":"r1","connectionId":"gh","connectionName":"GitHub","toolName":"list_issues","isReadOnly":true,"isError":false,"summary":"2 issues","truncated":false,"undoAvailable":false}],
          "outcome":"answer","undo_available":"unavailable","display_summary":"2 issues"
        }"""))
        assertNull((controller.submitRecording(cRead, "/tmp/$cRead.m4a") as CaptureState.Answer).actionSummary)

        val cMixAns = "44444444-4444-4444-8444-444444444404"
        files.put("/tmp/$cMixAns.m4a", byteArrayOf(4))
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap_mix_ans","client_capture_id":"$cMixAns","transcript":"Check & send",
          "answer":"Sent.","actions":[],
          "mcp_actions":[{"invocationId":"w1","connectionId":"gm","connectionName":"Gmail","toolName":"send_email","isReadOnly":false,"isError":false,"summary":"Email sent","truncated":false,"undoAvailable":false}],
          "outcome":"completed","undo_available":"unavailable","confirmed_action_count":1,"irreversible_count":1,"display_summary":"Email sent"
        }"""))
        val mixAns = controller.submitRecording(cMixAns, "/tmp/$cMixAns.m4a") as CaptureState.Answer
        assertEquals("Email sent", mixAns.actionSummary)
        assertFalse(mixAns.canUndo)

        // Mixed reversible task + irreversible email -> Partial Undo preserves exact reverted & irreversible labels
        val cMix = "44444444-4444-4444-8444-444444444405"
        files.put("/tmp/$cMix.m4a", byteArrayOf(5))
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap_mix","client_capture_id":"$cMix","transcript":"Add task & send email",
          "actions":[{"domain":"tasks","op":"create","title":"Follow up","external_id":"t1","backend":"mcp","provider":"Google Tasks","connection_id":"c-t","connection_name":"Google Tasks","reversible":true}],
          "mcp_actions":[{"invocationId":"m1","connectionId":"c-gm","connectionName":"Gmail","toolName":"send_email","isReadOnly":false,"isError":false,"summary":"Email sent","truncated":false,"undoAvailable":false}],
          "undo_available":"partial","outcome":"completed","confirmed_action_count":2,"irreversible_count":1,
          "display_summary":"2 actions completed","display_subtitle":""
        }"""))
        val mixed = controller.submitRecording(cMix, "/tmp/$cMix.m4a") as CaptureState.Confirmed
        val breakdown = analyzeConfirmedActions(mixed.actions, mixed.mcpActions)
        assertTrue(breakdown.isMixed)
        assertFalse(shouldAutoDismissConfirmed(mixed, breakdown.isMixed, true))
        assertEquals("Only the task can be undone.", formatMixedUndoHint(mixed.undoAvailability, breakdown.reversibleActions))
        assertEquals("Undo task", formatMixedUndoButton(breakdown.reversibleActions))

        server.enqueue(MockResponse().setResponseCode(200).setBody("""{
          "capture_id":"cap_mix","undone":false,"partial":true,"reverted_count":1,
          "undo_available":"unavailable","irreversible_count":1,"reversible_count":1,"remaining_count":0,"total_reverted_count":1
        }"""))
        val partialUndo = controller.submitUndo("cap_mix") as CaptureState.PartialUndo
        assertEquals("Task removed", partialUndo.revertedSummary)
        assertEquals("Task removed", formatPartialUndoRevertedText(partialUndo))
        assertEquals(listOf("Email sent · Gmail"), partialUndo.irreversibleLabels)
        assertEquals(0, partialUndo.remainingCount)
        assertEquals(1, partialUndo.irreversibleCount)

        // Partial Undo error (HTTP 403 with partial=true) still routes to PartialUndo
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{
          "error":"connection_disabled","display_summary":"Task connection disabled",
          "partial":true,"undo_available":"partial","remaining_count":1,"irreversible_count":1,"total_reverted_count":1
        }"""))
        val partialErr = controller.submitUndo("cap_mix_2") as CaptureState.PartialUndo
        assertEquals(1, partialErr.revertedCount)
        assertEquals(1, partialErr.remainingCount)
    }

    @Test
    fun unknownOutcomeInForegroundBackgroundAndUndo_neverDeletesAudioOrBlindlyRetries() = runTest {
        val controller = CaptureController(apiClient, store, queueManager, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
        val fgId = "55555555-5555-4555-8555-555555555501"
        files.put("/tmp/$fgId.m4a", byteArrayOf(1, 2))
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{
          "error":"write_outcome_unknown","display_summary":"Outcome unknown; check the integration before re…",
          "connection_id":"conn-gh","connection_name":"GitHub","tool_name":"create_issue"
        }"""))
        val unknown = controller.submitRecording(fgId, "/tmp/$fgId.m4a") as CaptureState.UnknownOutcome
        assertEquals("GitHub", unknown.connectionName)
        assertEquals("create_issue", unknown.toolName)
        assertEquals(CaptureSyncStatus.UNKNOWN_OUTCOME.name, dao.getById(fgId)?.status)
        assertTrue(files.exists("/tmp/$fgId.m4a"))
        val (primary, secondary) = formatUnknownOutcomeLines(unknown)
        assertEquals("GitHub may have completed the action.", primary)
        assertEquals("Check GitHub before trying again.", secondary)

        // Background sync marks unknown outcome without deleting audio and never retries it
        val bgId = "55555555-5555-4555-8555-555555555502"
        files.put("/tmp/$bgId.m4a", byteArrayOf(3, 4))
        queueManager.enqueueRecording(bgId, "/tmp/$bgId.m4a", "audio/mp4", "2026-12-18T12:00:00Z", "UTC")
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"error":"write_outcome_unknown","display_summary":"Check GitHub"}"""))
        assertEquals(QueueSyncOutcome.Completed(0, 1), queueManager.syncPendingCaptures())
        assertEquals(CaptureSyncStatus.UNKNOWN_OUTCOME.name, dao.getById(bgId)?.status)
        assertTrue(files.exists("/tmp/$bgId.m4a"))

        val bg200Id = "55555555-5555-4555-8555-555555555503"
        files.put("/tmp/$bg200Id.m4a", byteArrayOf(5, 6))
        queueManager.enqueueRecording(bg200Id, "/tmp/$bg200Id.m4a", "audio/mp4", "2026-12-18T12:00:00Z", "UTC")
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"capture_id":"cap-u","outcome":"unknown","display_summary":"Outcome unknown"}"""))
        assertEquals(QueueSyncOutcome.Completed(0, 1), queueManager.syncPendingCaptures())
        assertEquals(CaptureSyncStatus.UNKNOWN_OUTCOME.name, dao.getById(bg200Id)?.status)
        assertTrue(queueManager.unreadForUser("user_owner").isEmpty())

        val requestsBefore = server.requestCount
        assertEquals(QueueSyncOutcome.Completed(0, 0), queueManager.syncPendingCaptures())
        assertEquals(requestsBefore, server.requestCount)

        // Undo returning write_outcome_unknown routes to UnknownOutcome
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{
          "error":"write_outcome_unknown","display_summary":"Check Tasks before retrying",
          "connection_id":"conn-t","connection_name":"Google Tasks","tool_name":"delete_task"
        }"""))
        val undoUnknown = controller.submitUndo("cap_u_undo") as CaptureState.UnknownOutcome
        assertEquals("Google Tasks", undoUnknown.connectionName)
        assertEquals("delete_task", undoUnknown.toolName)
    }

    @Test
    fun offlineQueueWaitsForInteractiveDecisions_andForegroundInitializeResumesWithContext() = runTest {
        val approvalId = "66666666-6666-4666-8666-666666666601"
        val pausedAuthId = "66666666-6666-4666-8666-666666666602"
        val unknownId = "66666666-6666-4666-8666-666666666603"
        val queuedId = "66666666-6666-4666-8666-666666666604"

        files.put("/tmp/$approvalId.m4a", byteArrayOf(1))
        files.put("/tmp/$pausedAuthId.m4a", byteArrayOf(2))
        files.put("/tmp/$unknownId.m4a", byteArrayOf(3))
        files.put("/tmp/$queuedId.m4a", byteArrayOf(4))

        queueManager.enqueueRecording(approvalId, "/tmp/$approvalId.m4a", "audio/mp4", "2026-12-18T12:00:00Z", "UTC", previousClientCaptureId = "prev-turn-1")
        queueManager.markApprovalRequired(approvalId, "Approval needed")
        queueManager.enqueueRecording(pausedAuthId, "/tmp/$pausedAuthId.m4a", "audio/mp4", "2026-12-18T12:00:00Z", "UTC")
        queueManager.handleIntegrationAuthFailure(pausedAuthId, "Reconnect GitHub")
        queueManager.enqueueRecording(unknownId, "/tmp/$unknownId.m4a", "audio/mp4", "2026-12-18T12:00:00Z", "UTC")
        queueManager.markUnknownOutcome(unknownId, "Outcome unknown")
        queueManager.enqueueRecording(queuedId, "/tmp/$queuedId.m4a", "audio/mp4", "2026-12-18T12:00:00Z", "UTC")

        // Background sync uploads ONLY queuedId
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"capture_id":"cap_q","client_capture_id":"$queuedId","transcript":"hi","actions":[],"display_summary":"Done"}"""))
        assertEquals(QueueSyncOutcome.Completed(1, 0), queueManager.syncPendingCaptures())
        assertEquals(CaptureSyncStatus.APPROVAL_REQUIRED.name, dao.getById(approvalId)?.status)
        assertEquals(CaptureSyncStatus.PAUSED_GOOGLE_AUTH.name, dao.getById(pausedAuthId)?.status)
        assertEquals(CaptureSyncStatus.UNKNOWN_OUTCOME.name, dao.getById(unknownId)?.status)
        assertNull(dao.getById(queuedId))
        val bgReq = server.takeRequest().body.readUtf8()
        assertTrue(bgReq.contains(queuedId))

        // Foreground initialize on transient network failure keeps Ready + APPROVAL_REQUIRED (no QueuedOffline auto-exit)
        val controller = CaptureController(apiClient, store, queueManager, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
        server.enqueue(MockResponse().setResponseCode(503).setBody("""{"error":"upstream_error","display_summary":"Offline"}"""))
        assertTrue(controller.initialize() is CaptureState.Ready)
        assertEquals(CaptureSyncStatus.APPROVAL_REQUIRED.name, dao.getById(approvalId)?.status)
        server.takeRequest()

        // Foreground initialize when online restores ApprovalRequired with previousClientCaptureId preserved
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{
          "error":"approval_required","display_summary":"GitHub approval needed",
          "approval":{"id":"c1111111-1111-4111-8111-111111111101","kind":"mcp_tool","source":"local_permission","service":"GitHub","connection_id":"gh","connection_name":"GitHub","tool":"create_issue","action_label":"GitHub: create_issue","message":"Allow?","question":"Proceed?","allow_once":true}
        }"""))
        val resumedPrompt = controller.initialize() as CaptureState.ApprovalRequired
        assertEquals("prev-turn-1", resumedPrompt.previousClientCaptureId)
        val initReq = server.takeRequest().body.readUtf8()
        assertTrue(initReq.contains("prev-turn-1"))

        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap_resumed_fu","client_capture_id":"$approvalId","transcript":"Do it","answer":"Done.",
          "actions":[],"outcome":"answer","undo_available":"unavailable","display_summary":"Done"
        }"""))
        val finalAns = controller.submitApprovalDecision("allow_once") as CaptureState.Answer
        assertEquals("Done.", finalAns.text)
        val decisionReq = server.takeRequest()
        assertEquals("allow_once", decisionReq.getHeader("X-Approval-Decision"))
        assertTrue(decisionReq.body.readUtf8().contains("prev-turn-1"))
    }

    @Test
    fun reopenedHistoryCarriesGenericMetadataAndDisplayHelpersHandleAllEdgeCases() = runTest {
        val controller = CaptureController(apiClient, store, queueManager, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
        controller.initialize()
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{
          "conversation_id":"conv-mcp","title":"Issue and task","updated_at":"2026-12-18T12:00:00Z",
          "turns":[{"client_capture_id":"t1","question":"Open issue","answer":"Created.","created_at":"2026-12-18T12:00:00Z",
            "capture_id":"cap-h","outcome":"completed","undo_available":"partial","confirmed_action_count":2,"irreversible_count":1,"actions":[],
            "mcp_actions":[{"invocationId":"m1","connectionId":"gh","connectionName":"GitHub","toolName":"create_issue","isReadOnly":false,"isError":false,"summary":"GitHub: Issue created","truncated":false,"undoAvailable":false}]
          }]
        }"""))
        controller.openConversation("conv-mcp")
        val answer = controller.state.value as CaptureState.Answer
        assertEquals("cap-h", answer.captureId)
        assertEquals("partial", answer.undoAvailability)
        assertEquals("completed", answer.outcome)
        assertEquals(2, answer.confirmedActionCount)
        assertEquals("GitHub", answer.mcpActions.single().connectionName)
        assertEquals("Issue created · GitHub", answer.actionSummary)
        assertFalse(answer.canUndo)

        // Pure display helper checks
        assertEquals("Create issue", humanizeToolName("create_issue"))
        assertEquals("Event added · Work Calendar", formatActionLine(CaptureActionDto("calendar", "create", "Sync", "e1", "mcp", "", connectionName = "Work Calendar", reversible = true)))
        assertEquals("Send email · Gmail", formatActionLine(McpActionDto("i1", "c1", "Gmail", "send_email", false, false, "{\"ok\":true}", false, false)))
        assertEquals("Issue created · GitHub", formatActionLine(McpActionDto("i2", "c2", "GitHub", "create_issue", false, false, "GitHub: Issue created", false, false)))
        assertEquals("Only the event can be undone.", formatMixedUndoHint("partial", listOf(CaptureActionDto("calendar", "create", "Sync", "e1", "mcp", ""))))
        assertEquals("Undo event", formatMixedUndoButton(listOf(CaptureActionDto("calendar", "create", "Sync", "e1", "mcp", ""))))
        assertEquals("Only some actions can be undone.", formatMixedUndoHint("partial", listOf(
            CaptureActionDto("tasks", "create", "A", "1", "mcp", ""),
            CaptureActionDto("calendar", "create", "B", "2", "mcp", ""),
        )))
        val mixedRows = analyzeConfirmedActions(
            listOf(
                CaptureActionDto("tasks", "create", "A", "1", "mcp", "", reversible = true),
                CaptureActionDto("calendar", "create", "B", "2", "mcp", "", reversible = false),
            ),
            emptyList(),
        )
        assertTrue(mixedRows.isMixed)
        assertEquals(2, mixedRows.totalConfirmedCount)

        val localApproval = formatApprovalDisplayCopy(ApprovalPromptDto("id", "GitHub", "create_issue", "Allow GitHub?", "Allow?", true, "mcp_tool", "local_permission", "gh", "GitHub", "GitHub: create_issue", "title=Fix login"))
        assertEquals("GitHub approval", localApproval.title)
        assertEquals("Create issue", localApproval.primaryText)
        assertNull(localApproval.detailText)
        assertEquals("title=Fix login", localApproval.argumentsPreview)

        val undoTaskApproval = formatApprovalDisplayCopy(
            ApprovalPromptDto(
                id = "id2",
                service = "Google Tasks",
                tool = "delete_task",
                message = "Allow Google Tasks to run delete_task?",
                question = "Allow delete_task on Google Tasks?",
                allowOnce = true,
                kind = "mcp_tool",
                source = "local_permission",
                connectionId = "conn-t",
                connectionName = "Google Tasks",
                actionLabel = "Google Tasks: delete_task",
                argumentsPreview = """{"taskId":"MDM2MjM5ODQ="}""",
                redactedArguments = mapOf("taskId" to "MDM2MjM5ODQ="),
            ),
        )
        assertNull(undoTaskApproval.argumentsPreview)

        val createTaskApproval = formatApprovalDisplayCopy(
            ApprovalPromptDto(
                id = "id3",
                service = "Google Tasks",
                tool = "create_task",
                message = "Allow Google Tasks to run create_task?",
                question = "Allow create_task on Google Tasks?",
                allowOnce = true,
                kind = "mcp_tool",
                source = "local_permission",
                connectionId = "conn-t",
                connectionName = "Google Tasks",
                actionLabel = "Google Tasks: create_task",
                argumentsPreview = """{"taskListId":"~default","title":"Buy milk","scheduledDate":"2026-12-20","timeZone":"UTC","apiKey":"[REDACTED]"}""",
                redactedArguments = mapOf(
                    "taskListId" to "~default",
                    "title" to "Buy milk",
                    "scheduledDate" to "2026-12-20",
                    "timeZone" to "UTC",
                    "apiKey" to "[REDACTED]",
                ),
            ),
        )
        assertEquals("Buy milk · 2026-12-20", createTaskApproval.argumentsPreview)

        val rawJsonOnly = formatApprovalDisplayCopy(
            ApprovalPromptDto(
                id = "id4",
                service = "Google Calendar",
                tool = "delete_event",
                message = "Allow?",
                question = "Allow?",
                allowOnce = true,
                kind = "mcp_tool",
                source = "local_permission",
                connectionId = "conn-cal",
                connectionName = "Google Calendar",
                actionLabel = "Google Calendar: delete_event",
                argumentsPreview = """{"calendarId":"primary","eventId":"evt_123"}""",
            ),
        )
        assertNull(rawJsonOnly.argumentsPreview)

        assertEquals("Create issue not completed", formatDeclinedActionLabel("create_issue", null, "GitHub"))
        assertEquals("Issue created · GitHub", formatConfirmedSubtitle(CaptureState.Confirmed("cap", "Issue created", "", "unavailable", "completed", 1, listOf(McpActionDto("i", "c", "GitHub", "create_issue", false, false, "Issue created", false, false)))))
        assertEquals("No actions undone", formatPartialUndoRevertedText(CaptureState.PartialUndo("cap", 0, 1, 0, "Incomplete")))
        assertEquals("2 actions undone", formatPartialUndoRevertedText(CaptureState.PartialUndo("cap", 2, 1, 0, "Incomplete")))
        assertEquals("Hello…", truncateForWatch("Hello world this is long", maxChars = 6))
        assertNotNull(formatUnknownOutcomeLines(CaptureState.UnknownOutcome("Something happened")).first)
    }

    @Test
    fun connectionScopedUndoAndSyncReconnectDoNotUnpauseOtherConnections_andLegacyDoesNotUnpauseIntegration() = runTest {
        val controller = CaptureController(apiClient, store, queueManager, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
        val ghPaused = "77777777-7777-4777-8777-777777777701"
        val notionQueued = "77777777-7777-4777-8777-777777777702"
        files.put("/tmp/$ghPaused.m4a", byteArrayOf(1))
        files.put("/tmp/$notionQueued.m4a", byteArrayOf(2))

        queueManager.enqueueRecording(ghPaused, "/tmp/$ghPaused.m4a", "audio/mp4", "2026-12-18T12:00:00Z", "UTC")
        queueManager.handleIntegrationAuthFailure(ghPaused, "Reconnect GitHub", "conn-gh", "GitHub")
        assertEquals("conn-gh", dao.getById(ghPaused)?.connectionId)
        assertEquals("GitHub", dao.getById(ghPaused)?.connectionName)

        // Connection-scoped Undo reconnect must NOT unpause ghPaused
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{
          "error":"connection_authorization_required","display_summary":"Reconnect Google Tasks",
          "provider":"mcp","connection_id":"conn-tasks","connection_name":"Google Tasks"
        }"""))
        val undoReconnect = controller.submitUndo("cap_undo_scoped") as CaptureState.ReconnectIntegration
        assertEquals("conn-tasks", undoReconnect.connectionId)
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"capture_id":"cap_undo_scoped","undone":true,"reverted_count":1}"""))
        assertTrue(controller.retryAfterIntegrationReconnect() is CaptureState.Undone)
        assertEquals(CaptureSyncStatus.PAUSED_GOOGLE_AUTH.name, dao.getById(ghPaused)?.status)

        // Legacy Google reconnect must NOT unpause integration-scoped ghPaused
        queueManager.onGoogleReconnected("user_owner")
        assertEquals(CaptureSyncStatus.PAUSED_GOOGLE_AUTH.name, dao.getById(ghPaused)?.status)

        // Queue sync reconnect for Notion pauses Notion with connectionId and retry resumes ONLY Notion
        queueManager.enqueueRecording(notionQueued, "/tmp/$notionQueued.m4a", "audio/mp4", "2026-12-18T12:01:00Z", "UTC")
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{
          "error":"connection_authorization_required","display_summary":"Reconnect Notion",
          "provider":"mcp","connection_id":"conn-notion","connection_name":"Notion"
        }"""))
        val syncReconnect = controller.retryAfterGoogleReconnect() as CaptureState.ReconnectIntegration
        assertEquals(notionQueued, syncReconnect.retryClientCaptureId)
        assertEquals("conn-notion", syncReconnect.connectionId)
        assertEquals("conn-notion", dao.getById(notionQueued)?.connectionId)
        assertEquals(CaptureSyncStatus.PAUSED_GOOGLE_AUTH.name, dao.getById(ghPaused)?.status)

        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"capture_id":"cap_notion","client_capture_id":"$notionQueued","transcript":"ok","actions":[],"display_summary":"Saved"}"""))
        val afterRetry = controller.retryAfterIntegrationReconnect() as CaptureState.Ready
        assertEquals(1, afterRetry.pausedAuthCount)
        assertNull(dao.getById(notionQueued))
        assertEquals(CaptureSyncStatus.PAUSED_GOOGLE_AUTH.name, dao.getById(ghPaused)?.status)
    }

    @Test
    fun laterOnReconnectIntegrationPersistsAndReopenResumesOriginalCapture() = runTest {
        val controller = CaptureController(apiClient, store, queueManager, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
        val cap = "88888888-8888-4888-8888-888888888801"
        files.put("/tmp/$cap.m4a", byteArrayOf(1, 2, 3))
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{
          "error":"connection_authorization_required","display_summary":"Reconnect GitHub",
          "provider":"mcp","connection_id":"conn-gh","connection_name":"GitHub",
          "capture_id":"cap_part_auth",
          "actions":[{"domain":"tasks","op":"create","title":"Prep","external_id":"t1","backend":"mcp","provider":"Google Tasks","connection_id":"conn-t","connection_name":"Google Tasks","reversible":true}]
        }"""))
        val firstPrompt = controller.submitRecording(cap, "/tmp/$cap.m4a", previousClientCaptureId = "prev-auth") as CaptureState.ReconnectIntegration
        assertEquals("Task added · Google Tasks", firstPrompt.partialCompletedSummary)

        // Tap Later -> returns to Ready with pausedAuthCount = 1 (capture remains PAUSED_GOOGLE_AUTH)
        controller.dismissReconnect()
        val ready = controller.state.value as CaptureState.Ready
        assertEquals(1, ready.pausedAuthCount)
        assertEquals(CaptureSyncStatus.PAUSED_GOOGLE_AUTH.name, dao.getById(cap)?.status)

        // Reopen watch (new CaptureController instance) -> surfaces ReconnectIntegration for the paused capture
        val relaunched = CaptureController(apiClient, store, queueManager, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
        val reopened = relaunched.initialize() as CaptureState.ReconnectIntegration
        assertEquals("GitHub", reopened.providerName)
        assertEquals("conn-gh", reopened.connectionId)
        assertEquals(cap, reopened.retryClientCaptureId)

        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"capture_id":"cap_gh_resumed","client_capture_id":"$cap","transcript":"done","actions":[],"display_summary":"Issue created","undo_available":"unavailable","outcome":"completed"}"""))
        val resumed = relaunched.retryAfterIntegrationReconnect() as CaptureState.Confirmed
        assertEquals("cap_gh_resumed", resumed.captureId)
        server.takeRequest()
        val retryBody = server.takeRequest().body.readUtf8()
        assertTrue(retryBody.contains(cap))
        assertTrue(retryBody.contains("prev-auth"))
        assertNull(dao.getById(cap))
    }

    @Test
    fun failed201OutcomeAndLiveUnknownAnswerAndUndoAvailabilityHelpers() = runTest {
        val controller = CaptureController(apiClient, store, queueManager, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)

        // Foreground 201 outcome="failed" -> Error (NOT Confirmed) and FAILED_PERMANENT
        val failFg = "99999999-9999-4999-8999-999999999901"
        files.put("/tmp/$failFg.m4a", byteArrayOf(1))
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap_fail","client_capture_id":"$failFg","transcript":"run tool",
          "actions":[],"mcp_actions":[{"invocationId":"i1","connectionId":"gh","connectionName":"GitHub","toolName":"create_issue","isReadOnly":false,"isError":true,"summary":"Denied","truncated":false,"undoAvailable":false}],
          "outcome":"failed","undo_available":"unavailable","display_summary":"Integration error"
        }"""))
        val err = controller.submitRecording(failFg, "/tmp/$failFg.m4a") as CaptureState.Error
        assertEquals("Integration error", err.message)
        assertEquals(CaptureSyncStatus.FAILED_PERMANENT.name, dao.getById(failFg)?.status)

        // Background 201 outcome="failed" -> markPermanentFailure (not uploadedCount++)
        val failBg = "99999999-9999-4999-8999-999999999902"
        files.put("/tmp/$failBg.m4a", byteArrayOf(2))
        queueManager.enqueueRecording(failBg, "/tmp/$failBg.m4a", "audio/mp4", "2026-12-18T12:00:00Z", "UTC")
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap_fail_bg","client_capture_id":"$failBg","transcript":"run tool",
          "actions":[],"outcome":"failed","undo_available":"unavailable","display_summary":"Integration error"
        }"""))
        assertEquals(QueueSyncOutcome.Completed(0, 1), queueManager.syncPendingCaptures())
        assertEquals(CaptureSyncStatus.FAILED_PERMANENT.name, dao.getById(failBg)?.status)

        // Live Answer with outcome="unknown" keeps Answer with outcome="unknown" and marks UNKNOWN_OUTCOME (keeps audio)
        val unkAnsId = "99999999-9999-4999-8999-999999999903"
        files.put("/tmp/$unkAnsId.m4a", byteArrayOf(3))
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{
          "capture_id":"cap_unk_ans","client_capture_id":"$unkAnsId","transcript":"do it",
          "answer":"Attempted the action.","actions":[],"outcome":"unknown","undo_available":"unavailable","display_summary":"Outcome unknown"
        }"""))
        val unkAns = controller.submitRecording(unkAnsId, "/tmp/$unkAnsId.m4a") as CaptureState.Answer
        assertEquals("unknown", unkAns.outcome)
        assertEquals(CaptureSyncStatus.UNKNOWN_OUTCOME.name, dao.getById(unkAnsId)?.status)
        assertTrue(files.exists("/tmp/$unkAnsId.m4a"))

        // Undo availability helper rejects irreversible MCP writes and reversible==false on null undoAvailability
        assertFalse(isUndoExplicitlyAvailable(null, emptyList(), listOf(McpActionDto("i1", "gh", "GitHub", "create_issue", false, false, "Created", false, false))))
        assertTrue(isUndoExplicitlyAvailable(null, emptyList(), emptyList()))
        assertFalse(isAnswerUndoAvailable(null, listOf(CaptureActionDto("tasks", "create", "X", "1", "mcp", "", reversible = false))))
        assertFalse(isAnswerUndoAvailable(null, emptyList()))
        assertTrue(isAnswerUndoAvailable(null, listOf(CaptureActionDto("tasks", "create", "X", "1", "mcp", ""))))
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun resumeInteractiveQueueStopsAfterFirstResult_marksMissingAudioFailed_andNeverClobbersRecording() = runTest {
        val missingId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01"
        val firstId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02"
        val secondId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03"
        files.put("/tmp/$firstId.m4a", byteArrayOf(1))
        files.put("/tmp/$secondId.m4a", byteArrayOf(2))

        queueManager.enqueueRecording(missingId, "/tmp/missing.m4a", "audio/mp4", "2026-12-18T12:00:00Z", "UTC")
        queueManager.markApprovalRequired(missingId, "Approval needed")
        queueManager.enqueueRecording(firstId, "/tmp/$firstId.m4a", "audio/mp4", "2026-12-18T12:01:00Z", "UTC")
        queueManager.markApprovalRequired(firstId, "Approval needed")
        queueManager.enqueueRecording(secondId, "/tmp/$secondId.m4a", "audio/mp4", "2026-12-18T12:02:00Z", "UTC")
        queueManager.markApprovalRequired(secondId, "Approval needed")

        val controller = CaptureController(apiClient, store, queueManager, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"capture_id":"cap_first","client_capture_id":"$firstId","transcript":"done","actions":[],"display_summary":"First done"}"""))
        val state = controller.initialize() as CaptureState.Confirmed
        assertEquals("cap_first", state.captureId)
        assertEquals(CaptureSyncStatus.FAILED_PERMANENT.name, dao.getById(missingId)?.status)
        assertNull(dao.getById(firstId))
        // secondId must NOT have been uploaded over firstId's Confirmed screen
        assertEquals(CaptureSyncStatus.APPROVAL_REQUIRED.name, dao.getById(secondId)?.status)
        assertEquals(1, server.requestCount)

        // Race guard: if user starts recording while initialize()'s upload is in flight, Recording is NOT clobbered
        val requestStarted = CountDownLatch(1)
        val allowResponse = CountDownLatch(1)
        val racingServer = MockWebServer()
        racingServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requestStarted.countDown()
                allowResponse.await(5, TimeUnit.SECONDS)
                return MockResponse().setResponseCode(201).setBody("""{"capture_id":"cap_late","client_capture_id":"$secondId","transcript":"late","actions":[],"display_summary":"Late"}""")
            }
        }
        racingServer.start()
        try {
            val racingApi = WorkerApiClient(racingServer.url("/").toString().trimEnd('/'))
            val racingQueue = CaptureQueueManager(store, dao, racingApi, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            val racingController = CaptureController(racingApi, store, racingQueue, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            val initJob = async { racingController.initialize() }
            runCurrent()
            assertTrue(requestStarted.await(5, TimeUnit.SECONDS))
            val recording = racingController.beginRecording()
            assertNotNull(recording)
            allowResponse.countDown()
            val resultState = initJob.await()
            assertTrue(resultState is CaptureState.Recording)
            assertEquals(CaptureSyncStatus.APPROVAL_REQUIRED.name, dao.getById(secondId)?.status)
        } finally {
            racingServer.shutdown()
        }
    }

    @Test
    fun undoEarlierFromUnknownOutcomeAndDeclinedPreservesPartialUndoContext() = runTest {
        val controller = CaptureController(apiClient, store, queueManager, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)

        // From UnknownOutcome
        val uId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01"
        files.put("/tmp/$uId.m4a", byteArrayOf(1))
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{
          "error":"write_outcome_unknown","display_summary":"Outcome unknown","capture_id":"cap_u_ctx",
          "actions":[{"domain":"tasks","op":"create","title":"Prep","external_id":"t1","backend":"mcp","provider":"Google Tasks","connection_id":"c-t","connection_name":"Google Tasks","reversible":true}],
          "mcp_actions":[{"invocationId":"m1","connectionId":"gh","connectionName":"GitHub","toolName":"create_issue","isReadOnly":false,"isError":false,"summary":"Issue created","truncated":false,"undoAvailable":false}],
          "undo_available":"partial","connection_id":"gm","connection_name":"Gmail","tool_name":"send_email"
        }"""))
        assertTrue(controller.submitRecording(uId, "/tmp/$uId.m4a") is CaptureState.UnknownOutcome)
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{
          "capture_id":"cap_u_ctx","undone":false,"partial":true,"reverted_count":1,"irreversible_count":1,"remaining_count":0,"total_reverted_count":1
        }"""))
        val partialFromUnknown = controller.submitUndo("cap_u_ctx") as CaptureState.PartialUndo
        assertEquals("Task removed", partialFromUnknown.revertedSummary)
        assertEquals(listOf("Issue created · GitHub"), partialFromUnknown.irreversibleLabels)

        // From Declined
        val dId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02"
        files.put("/tmp/$dId.m4a", byteArrayOf(2))
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{
          "error":"approval_required","display_summary":"Approval needed",
          "approval":{"id":"d1111111-1111-4111-8111-111111111101","kind":"mcp_tool","source":"local_permission","service":"Gmail","connection_id":"gm","connection_name":"Gmail","tool":"send_email","action_label":"Gmail: send_email","message":"Allow?","question":"Proceed?","allow_once":true}
        }"""))
        assertTrue(controller.submitRecording(dId, "/tmp/$dId.m4a") is CaptureState.ApprovalRequired)
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{
          "error":"approval_denied","display_summary":"Gmail action declined","capture_id":"cap_d_ctx",
          "actions":[{"domain":"calendar","op":"create","title":"Meeting","external_id":"e1","backend":"mcp","provider":"Google Calendar","connection_id":"c-cal","connection_name":"Google Calendar","reversible":true}],
          "mcp_actions":[{"invocationId":"m2","connectionId":"gh","connectionName":"GitHub","toolName":"create_issue","isReadOnly":false,"isError":false,"summary":"Issue created","truncated":false,"undoAvailable":false}],
          "undo_available":"partial","connection_id":"gm","connection_name":"Gmail","tool_name":"send_email"
        }"""))
        assertTrue(controller.submitApprovalDecision("deny") is CaptureState.Declined)
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{
          "capture_id":"cap_d_ctx","undone":false,"partial":true,"reverted_count":1,"irreversible_count":1,"remaining_count":0,"total_reverted_count":1
        }"""))
        val partialFromDeclined = controller.submitUndo("cap_d_ctx") as CaptureState.PartialUndo
        assertEquals("Event removed", partialFromDeclined.revertedSummary)
        assertEquals(listOf("Issue created · GitHub"), partialFromDeclined.irreversibleLabels)
    }
}
