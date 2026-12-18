package com.wearosharness

import com.wearosharness.data.CaptureQueueManager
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

class FirstRunPairingAndCaptureTest {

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
        credentialStore = InMemoryDeviceCredentialStore()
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
    fun firstRunWatch_linksPollsCapturesAndUndoesWithRuntimeCredential() = runTest {
        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = credentialStore,
            queueManager = queueManager,
            scope = this,
            nowIsoProvider = { "2026-12-16T10:15:00-05:00" },
            timezoneProvider = { "America/New_York" },
            uuidProvider = { "550e8400-e29b-41d4-a716-446655440000" },
            readAudioBytes = audioFiles.reader,
            deleteAudioFile = audioFiles.deleter,
            delayProvider = { _ -> },
        )

        val initialState = controller.initialize()
        assertTrue(initialState is CaptureState.LinkRequired)
        assertNull(credentialStore.getCredential())

        val baseUrl = server.url("/").toString().trimEnd('/')
        server.enqueue(
            MockResponse()
                .setResponseCode(201)
                .setBody(
                    """
                    {
                      "attempt_id": "att_1",
                      "user_code": "ABCD-EFGH",
                      "poll_secret": "sec_123",
                      "setup_url": "$baseUrl/setup",
                      "expires_at": "2026-12-16T10:25:00.000Z",
                      "expires_in": 600,
                      "interval_seconds": 3
                    }
                    """.trimIndent(),
                ),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(202)
                .setBody("""{"status":"pending","expires_at":"2026-12-16T10:25:00.000Z"}"""),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody(
                    """
                    {
                      "status": "linked",
                      "device_id": "dev_1",
                      "user_id": "user_owner",
                      "label": "Galaxy Watch Ultra",
                      "device_token": "wk_runtime_token_1"
                    }
                    """.trimIndent(),
                ),
        )

        val afterPair = controller.executePairingSession()
        assertTrue(afterPair is CaptureState.Ready)
        val saved = credentialStore.getCredential()
        assertNotNull(saved)
        assertEquals("wk_runtime_token_1", saved?.deviceToken)
        assertEquals("user_owner", saved?.userId)
        assertEquals("dev_1", saved?.deviceId)

        val startReq = server.takeRequest()
        assertEquals("POST", startReq.method)
        assertEquals("/pairing/start", startReq.path)
        assertTrue(startReq.body.readUtf8().contains("Galaxy Watch Ultra"))

        val pollReq1 = server.takeRequest()
        assertEquals("POST", pollReq1.method)
        assertEquals("/pairing/poll", pollReq1.path)
        val pollBody1 = pollReq1.body.readUtf8()
        assertTrue(pollBody1.contains("att_1"))
        assertTrue(pollBody1.contains("sec_123"))

        val pollReq2 = server.takeRequest()
        assertEquals("POST", pollReq2.method)
        assertEquals("/pairing/poll", pollReq2.path)

        val recording = controller.beginRecording()
        assertNotNull(recording)
        val captureIdUuid = recording!!.clientCaptureId
        val audioPath = "/tmp/$captureIdUuid.m4a"
        audioFiles.put(audioPath, byteArrayOf(10, 20, 30, 40))

        server.enqueue(
            MockResponse()
                .setResponseCode(201)
                .setBody(
                    """
                    {
                      "capture_id": "cap_99",
                      "client_capture_id": "$captureIdUuid",
                      "transcript": "Buy milk tomorrow",
                      "actions": [
                        {
                          "domain": "tasks",
                          "op": "create",
                          "title": "Buy milk",
                          "external_id": "task_1",
                          "backend": "mcp",
                          "detail": "2026-12-17"
                        }
                      ],
                      "display_summary": "Added: Buy milk",
                      "display_subtitle": "Tasks"
                    }
                    """.trimIndent(),
                ),
        )

        val confirmed = controller.submitRecording(
            clientCaptureId = captureIdUuid,
            audioFilePath = audioPath,
        )
        assertTrue(confirmed is CaptureState.Confirmed)
        confirmed as CaptureState.Confirmed
        assertEquals("cap_99", confirmed.captureId)
        assertEquals("Added: Buy milk", confirmed.displaySummary)
        assertEquals("Tasks", confirmed.displaySubtitle)
        assertFalse(audioFiles.exists(audioPath))
        assertNull(dao.getById(captureIdUuid))

        val captureReq = server.takeRequest()
        assertEquals("POST", captureReq.method)
        assertEquals("/v1/capture", captureReq.path)
        assertEquals("Bearer wk_runtime_token_1", captureReq.getHeader("Authorization"))
        assertEquals(captureIdUuid, captureReq.getHeader("Idempotency-Key"))
        val multipartText = captureReq.body.readUtf8()
        assertTrue(multipartText.contains("name=\"recorded_at\""))
        assertTrue(multipartText.contains("2026-12-16T10:15:00-05:00"))
        assertTrue(multipartText.contains("name=\"timezone\""))
        assertTrue(multipartText.contains("America/New_York"))
        assertTrue(multipartText.contains("name=\"client_capture_id\""))
        assertTrue(multipartText.contains(captureIdUuid))

        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"capture_id":"cap_99","undone":true,"reverted_count":1}"""),
        )

        val undone = controller.submitUndo("cap_99")
        assertTrue(undone is CaptureState.Undone)

        val undoReq = server.takeRequest()
        assertEquals("DELETE", undoReq.method)
        assertEquals("/v1/capture/cap_99", undoReq.path)
        assertEquals("Bearer wk_runtime_token_1", undoReq.getHeader("Authorization"))
    }

    @Test
    fun expiredPairingCode_surfacesExpiredStateAndAllowsRequestingFreshCode() = runTest {
        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = credentialStore,
            queueManager = queueManager,
            scope = this,
            nowIsoProvider = { "2026-12-16T10:15:00-05:00" },
            readAudioBytes = audioFiles.reader,
            deleteAudioFile = audioFiles.deleter,
            delayProvider = { _ -> },
        )

        val baseUrl = server.url("/").toString().trimEnd('/')
        server.enqueue(
            MockResponse()
                .setResponseCode(201)
                .setBody(
                    """
                    {
                      "attempt_id": "att_old",
                      "user_code": "OLD1-CODE",
                      "poll_secret": "sec_old",
                      "setup_url": "$baseUrl/setup",
                      "expires_at": "2026-12-16T10:25:00.000Z",
                      "expires_in": 600,
                      "interval_seconds": 3
                    }
                    """.trimIndent(),
                ),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(410)
                .setBody(
                    """
                    {
                      "error": "pairing_expired",
                      "status": "expired",
                      "display_summary": "Pairing code expired"
                    }
                    """.trimIndent(),
                ),
        )

        val expiredState = controller.executePairingSession()
        assertTrue(expiredState is CaptureState.LinkRequired)
        expiredState as CaptureState.LinkRequired
        assertTrue(expiredState.isExpired)
        assertEquals("OLD1-CODE", expiredState.pairingCode)
        assertEquals("Pairing code expired", expiredState.errorMessage)
        assertNull(credentialStore.getCredential())

        server.enqueue(
            MockResponse()
                .setResponseCode(201)
                .setBody(
                    """
                    {
                      "attempt_id": "att_new",
                      "user_code": "NEW2-CODE",
                      "poll_secret": "sec_new",
                      "setup_url": "$baseUrl/setup",
                      "expires_at": "2026-12-16T10:35:00.000Z",
                      "expires_in": 600,
                      "interval_seconds": 3
                    }
                    """.trimIndent(),
                ),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody(
                    """
                    {
                      "status": "linked",
                      "device_id": "dev_2",
                      "user_id": "user_owner",
                      "label": "Galaxy Watch Ultra",
                      "device_token": "wk_fresh_token"
                    }
                    """.trimIndent(),
                ),
        )

        val freshState = controller.executePairingSession()
        assertTrue(freshState is CaptureState.Ready)
        assertEquals("wk_fresh_token", credentialStore.getCredential()?.deviceToken)
    }
}
