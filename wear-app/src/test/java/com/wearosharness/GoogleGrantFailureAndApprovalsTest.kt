package com.wearosharness

import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.CaptureQueueManager
import com.wearosharness.data.CaptureSyncStatus
import com.wearosharness.data.QueueSyncOutcome
import com.wearosharness.network.WorkerApiClient
import com.wearosharness.testutil.InMemoryAudioFiles
import com.wearosharness.testutil.InMemoryDeviceCredentialStore
import com.wearosharness.testutil.InMemoryPendingCaptureDao
import com.wearosharness.ui.CaptureController
import com.wearosharness.ui.CaptureState
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class GoogleGrantFailureAndApprovalsTest {

    private lateinit var server: MockWebServer
    private lateinit var apiClient: WorkerApiClient
    private lateinit var credentialStore: InMemoryDeviceCredentialStore
    private lateinit var dao: InMemoryPendingCaptureDao
    private lateinit var audioFiles: InMemoryAudioFiles
    private lateinit var queueManager: CaptureQueueManager

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        apiClient = WorkerApiClient(server.url("/").toString().trimEnd('/'))
        credentialStore = InMemoryDeviceCredentialStore(
            StoredDeviceCredential(
                deviceToken = "wk_valid_device_token",
                userId = "user_owner",
                deviceId = "dev_1",
                label = "Watch",
                linkedAtIso = "2026-12-16T09:00:00-05:00",
            ),
        )
        dao = InMemoryPendingCaptureDao()
        audioFiles = InMemoryAudioFiles()
        queueManager = CaptureQueueManager(
            credentialStore = credentialStore,
            dao = dao,
            apiClient = apiClient,
            readAudioBytes = audioFiles.reader,
            deleteAudioFile = audioFiles.deleter,
        )
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun googleAuthorizationRequired403_preservesDeviceCredentialPausesQueueAndDirectsToSetup() = runTest {
        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = credentialStore,
            queueManager = queueManager,
            scope = this,
            nowIsoProvider = { "2026-12-16T10:30:00-05:00" },
            timezoneProvider = { "America/New_York" },
            readAudioBytes = audioFiles.reader,
            deleteAudioFile = audioFiles.deleter,
        )

        val captureId = "55555555-5555-4555-8555-555555555555"
        val audioPath = "/tmp/$captureId.m4a"
        audioFiles.put(audioPath, byteArrayOf(1, 2, 3))

        server.enqueue(
            MockResponse()
                .setResponseCode(403)
                .setBody(
                    """
                    {
                      "error": "google_authorization_required",
                      "display_summary": "Reauthorize Google"
                    }
                    """.trimIndent(),
                ),
        )

        val state = controller.submitRecording(
            clientCaptureId = captureId,
            audioFilePath = audioPath,
        )

        assertTrue(state is CaptureState.ReconnectIntegration)
        state as CaptureState.ReconnectIntegration
        assertEquals(apiClient.setupPageUrl, state.setupUrl)
        assertTrue(state.setupUrl.endsWith("/setup"))
        assertEquals("Reauthorize Google", state.displaySummary)

        // Device credential MUST remain valid (watch is still linked!)
        assertNotNull(credentialStore.getCredential())
        assertFalse(credentialStore.isAuthPaused())
        assertEquals(CaptureSyncStatus.PAUSED_GOOGLE_AUTH.name, dao.getById(captureId)?.status)

        // After user reconnects Google in browser and taps Retry:
        server.enqueue(
            MockResponse()
                .setResponseCode(201)
                .setBody(
                    """
                    {
                      "capture_id": "cap_resumed",
                      "client_capture_id": "$captureId",
                      "transcript": "Add dentist tomorrow",
                      "actions": [],
                      "display_summary": "Added: Dentist",
                      "display_subtitle": "Calendar"
                    }
                    """.trimIndent(),
                ),
        )

        val retried = controller.retryAfterGoogleReconnect()
        assertTrue(retried is CaptureState.Confirmed)
        assertEquals("cap_resumed", (retried as CaptureState.Confirmed).captureId)
        assertNull(dao.getById(captureId))
        assertFalse(audioFiles.exists(audioPath))
    }

    @Test
    fun googleAuthorizationRequired403DuringBackgroundSync_pausesWithoutRevokingDevice() = runTest {
        val capId = "66666666-6666-4666-8666-666666666666"
        val path = "/tmp/$capId.m4a"
        audioFiles.put(path, byteArrayOf(7, 8, 9))
        queueManager.enqueueRecording(
            clientCaptureId = capId,
            audioFilePath = path,
            mimeType = "audio/mp4",
            recordedAtIso = "2026-12-16T10:31:00-05:00",
            timezone = "America/New_York",
        )

        server.enqueue(
            MockResponse()
                .setResponseCode(403)
                .setBody("""{"error":"google_authorization_required","display_summary":"Reauthorize Google"}"""),
        )

        val syncOutcome = queueManager.syncPendingCaptures()
        assertTrue(syncOutcome is QueueSyncOutcome.GoogleAuthRequired)
        syncOutcome as QueueSyncOutcome.GoogleAuthRequired
        assertEquals(apiClient.setupPageUrl, syncOutcome.setupUrl)
        assertNotNull(credentialStore.getCredential())
        assertEquals(CaptureSyncStatus.PAUSED_GOOGLE_AUTH.name, dao.getById(capId)?.status)
    }

    @Test
    fun approvalRequired409_promptsAndReplaysWithApprovalHeaders() = runTest {
        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = credentialStore,
            queueManager = queueManager,
            scope = this,
            nowIsoProvider = { "2026-12-16T10:35:00-05:00" },
            timezoneProvider = { "America/New_York" },
            readAudioBytes = audioFiles.reader,
            deleteAudioFile = audioFiles.deleter,
        )

        val capId = "77777777-7777-4777-8777-777777777777"
        val path = "/tmp/$capId.m4a"
        audioFiles.put(path, byteArrayOf(11, 22, 33))

        server.enqueue(
            MockResponse()
                .setResponseCode(409)
                .setBody(
                    """
                    {
                      "error": "approval_required",
                      "display_summary": "Google approval needed",
                      "approval": {
                        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                        "service": "calendar",
                        "tool": "create_event",
                        "message": "Create Dentist on Thu 4pm?",
                        "question": "Approve?",
                        "allow_once": true
                      }
                    }
                    """.trimIndent(),
                ),
        )

        val approvalState = controller.submitRecording(capId, path)
        assertTrue(approvalState is CaptureState.ApprovalRequired)
        approvalState as CaptureState.ApprovalRequired
        assertEquals("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", approvalState.approval.id)

        server.enqueue(
            MockResponse()
                .setResponseCode(201)
                .setBody(
                    """
                    {
                      "capture_id": "cap_approved",
                      "client_capture_id": "$capId",
                      "transcript": "Schedule Dentist",
                      "actions": [],
                      "display_summary": "Added: Dentist",
                      "display_subtitle": "Calendar"
                    }
                    """.trimIndent(),
                ),
        )

        val confirmed = controller.submitApprovalDecision("allow_once")
        assertTrue(confirmed is CaptureState.Confirmed)

        server.takeRequest()
        val replayReq = server.takeRequest()
        assertEquals("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", replayReq.getHeader("X-Approval-Id"))
        assertEquals("allow_once", replayReq.getHeader("X-Approval-Decision"))
        assertNull(dao.getById(capId))
    }

    @Test
    fun approvalDenied403_showsActionDeclined() = runTest {
        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = credentialStore,
            queueManager = queueManager,
            scope = this,
            readAudioBytes = audioFiles.reader,
            deleteAudioFile = audioFiles.deleter,
        )
        val capId = "77777777-7777-4777-8777-777777777778"
        val path = "/tmp/$capId.m4a"
        audioFiles.put(path, byteArrayOf(11, 22, 33))
        server.enqueue(
            MockResponse()
                .setResponseCode(409)
                .setBody(
                    """
                    {
                      "error": "approval_required",
                      "display_summary": "Google approval needed",
                      "approval": {
                        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab",
                        "service": "calendar",
                        "tool": "delete_event",
                        "message": "Delete Dentist?",
                        "question": "Approve?",
                        "allow_once": true
                      }
                    }
                    """.trimIndent(),
                ),
        )
        assertTrue(controller.submitRecording(capId, path) is CaptureState.ApprovalRequired)

        server.enqueue(
            MockResponse()
                .setResponseCode(403)
                .setBody("""{"error":"approval_denied","display_summary":"Action cancelled"}"""),
        )
        val denied = controller.submitApprovalDecision("deny")
        assertTrue(denied is CaptureState.Error)
        assertEquals("Action declined", (denied as CaptureState.Error).message)
    }

    @Test
    fun permanentAndRetryableCaptureErrors_mapAccurately() = runTest {
        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = credentialStore,
            queueManager = queueManager,
            scope = this,
            nowIsoProvider = { "2026-12-16T10:40:00-05:00" },
            timezoneProvider = { "America/New_York" },
            readAudioBytes = audioFiles.reader,
            deleteAudioFile = audioFiles.deleter,
        )

        val capNotFound = "88888888-8888-4888-8888-888888888888"
        val pathNotFound = "/tmp/$capNotFound.m4a"
        audioFiles.put(pathNotFound, byteArrayOf(1, 2))
        server.enqueue(
            MockResponse()
                .setResponseCode(404)
                .setBody("""{"error":"target_not_found","display_summary":"Item not found"}"""),
        )
        val errState = controller.submitRecording(capNotFound, pathNotFound)
        assertTrue(errState is CaptureState.Error)
        assertEquals("Item not found", (errState as CaptureState.Error).message)
        assertEquals(CaptureSyncStatus.FAILED_PERMANENT.name, dao.getById(capNotFound)?.status)
        assertFalse(audioFiles.exists(pathNotFound))

        val cap502 = "99999999-9999-4999-8999-999999999999"
        val path502 = "/tmp/$cap502.m4a"
        audioFiles.put(path502, byteArrayOf(3, 4))
        server.enqueue(
            MockResponse()
                .setResponseCode(502)
                .setBody("""{"error":"upstream_error","display_summary":"Upstream error"}"""),
        )
        val offlineState = controller.submitRecording(cap502, path502)
        assertTrue(offlineState is CaptureState.QueuedOffline)
        assertEquals(CaptureSyncStatus.QUEUED.name, dao.getById(cap502)?.status)
        assertTrue(audioFiles.exists(path502))
    }
}
