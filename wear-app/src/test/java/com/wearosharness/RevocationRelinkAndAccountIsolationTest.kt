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
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class RevocationRelinkAndAccountIsolationTest {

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
                deviceToken = "wk_user_a_old",
                userId = "user_a",
                deviceId = "dev_a1",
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
    fun revokedDevice401OnForegroundCapture_pausesQueueClearsTokenAndPromptsRelink() = runTest {
        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = credentialStore,
            queueManager = queueManager,
            scope = this,
            nowIsoProvider = { "2026-12-16T10:00:00-05:00" },
            timezoneProvider = { "America/New_York" },
            readAudioBytes = audioFiles.reader,
            deleteAudioFile = audioFiles.deleter,
        )

        val captureId = "11111111-1111-4111-8111-111111111111"
        val audioPath = "/tmp/$captureId.m4a"
        audioFiles.put(audioPath, byteArrayOf(1, 2, 3))

        server.enqueue(
            MockResponse()
                .setResponseCode(401)
                .setBody("""{"error":"unauthorized","display_summary":"Unauthorized"}"""),
        )

        val state = controller.submitRecording(
            clientCaptureId = captureId,
            audioFilePath = audioPath,
        )

        assertTrue(state is CaptureState.LinkRequired)
        assertNull(credentialStore.getCredential())
        assertTrue(credentialStore.isAuthPaused())
        assertEquals("user_a", credentialStore.getLastUserId())

        val storedRow = dao.getById(captureId)
        assertEquals(CaptureSyncStatus.PAUSED_AUTH.name, storedRow?.status)
        assertEquals("user_a", storedRow?.ownerUserId)
        assertTrue(audioFiles.exists(audioPath))
    }

    @Test
    fun revokedDevice401OnUndo_pausesAuthAndPromptsRelink() = runTest {
        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = credentialStore,
            queueManager = queueManager,
            scope = this,
            readAudioBytes = audioFiles.reader,
            deleteAudioFile = audioFiles.deleter,
        )

        server.enqueue(
            MockResponse()
                .setResponseCode(401)
                .setBody("""{"error":"unauthorized","display_summary":"Unauthorized"}"""),
        )

        val state = controller.submitUndo("cap_undo_1")
        assertTrue(state is CaptureState.LinkRequired)
        assertNull(credentialStore.getCredential())
        assertTrue(credentialStore.isAuthPaused())
    }

    @Test
    fun relinkingSameAccount_resumesAndUploadsQueuedCapturesWithNewToken() = runTest {
        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = credentialStore,
            queueManager = queueManager,
            scope = this,
            nowIsoProvider = { "2026-12-16T10:05:00-05:00" },
            timezoneProvider = { "America/New_York" },
            readAudioBytes = audioFiles.reader,
            deleteAudioFile = audioFiles.deleter,
            delayProvider = { _ -> },
        )

        val cap1 = "22222222-2222-4222-8222-222222222222"
        val path1 = "/tmp/$cap1.m4a"
        audioFiles.put(path1, byteArrayOf(5, 6, 7))
        queueManager.enqueueRecording(
            clientCaptureId = cap1,
            audioFilePath = path1,
            mimeType = "audio/mp4",
            recordedAtIso = "2026-12-16T10:01:00-05:00",
            timezone = "America/New_York",
        )

        // Background sync hits 401 -> pauses queue & auth
        server.enqueue(
            MockResponse()
                .setResponseCode(401)
                .setBody("""{"error":"unauthorized","display_summary":"Unauthorized"}"""),
        )
        val firstSync = queueManager.syncPendingCaptures()
        assertTrue(firstSync is QueueSyncOutcome.AuthRevoked)
        assertTrue(credentialStore.isAuthPaused())
        assertEquals(CaptureSyncStatus.PAUSED_AUTH.name, dao.getById(cap1)?.status)

        // Relink to the SAME user_a with a new device token
        val baseUrl = server.url("/").toString().trimEnd('/')
        server.enqueue(
            MockResponse()
                .setResponseCode(201)
                .setBody(
                    """
                    {
                      "attempt_id": "att_relink",
                      "user_code": "SAME-USER",
                      "poll_secret": "sec_relink",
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
                .setResponseCode(200)
                .setBody(
                    """
                    {
                      "status": "linked",
                      "device_id": "dev_a2",
                      "user_id": "user_a",
                      "label": "Galaxy Watch Ultra",
                      "device_token": "wk_user_a_relinked"
                    }
                    """.trimIndent(),
                ),
        )

        val relinkState = controller.executePairingSession()
        assertTrue(relinkState is CaptureState.Ready)
        assertEquals(CaptureSyncStatus.QUEUED.name, dao.getById(cap1)?.status)

        // Consume the failed upload and both pairing requests.
        assertEquals("/v1/capture", server.takeRequest().path)
        assertEquals("/pairing/start", server.takeRequest().path)
        assertEquals("/pairing/poll", server.takeRequest().path)

        server.enqueue(
            MockResponse()
                .setResponseCode(201)
                .setBody(
                    """
                    {
                      "capture_id": "cap_srv_1",
                      "client_capture_id": "$cap1",
                      "transcript": "Call Alice",
                      "actions": [],
                      "display_summary": "Added: Call Alice",
                      "display_subtitle": "Tasks"
                    }
                    """.trimIndent(),
                ),
        )

        val resumeSync = queueManager.syncPendingCaptures()
        assertEquals(QueueSyncOutcome.Completed(uploadedCount = 1, failedPermanentCount = 0), resumeSync)

        val uploadReq = server.takeRequest()
        assertEquals("/v1/capture", uploadReq.path)
        assertEquals("Bearer wk_user_a_relinked", uploadReq.getHeader("Authorization"))
        assertNull(dao.getById(cap1))
        assertFalse(audioFiles.exists(path1))
    }

    @Test
    fun relinkingDifferentAccount_neverUploadsPreviousAccountsQueuedCaptures() = runTest {
        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = credentialStore,
            queueManager = queueManager,
            scope = this,
            nowIsoProvider = { "2026-12-16T10:10:00-05:00" },
            timezoneProvider = { "America/New_York" },
            readAudioBytes = audioFiles.reader,
            deleteAudioFile = audioFiles.deleter,
            delayProvider = { _ -> },
        )

        // Record offline for user_a, then revoke user_a's token
        val capUserA = "33333333-3333-4333-8333-333333333333"
        val pathUserA = "/tmp/$capUserA.m4a"
        audioFiles.put(pathUserA, byteArrayOf(9, 8, 7))
        queueManager.enqueueRecording(
            clientCaptureId = capUserA,
            audioFilePath = pathUserA,
            mimeType = "audio/mp4",
            recordedAtIso = "2026-12-16T10:02:00-05:00",
            timezone = "America/New_York",
        )
        queueManager.handleAuthFailureForUser("user_a")

        // Relink the watch to a DIFFERENT account: user_b
        val baseUrl = server.url("/").toString().trimEnd('/')
        server.enqueue(
            MockResponse()
                .setResponseCode(201)
                .setBody(
                    """
                    {
                      "attempt_id": "att_user_b",
                      "user_code": "USER-B002",
                      "poll_secret": "sec_user_b",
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
                .setResponseCode(200)
                .setBody(
                    """
                    {
                      "status": "linked",
                      "device_id": "dev_b1",
                      "user_id": "user_b",
                      "label": "Galaxy Watch Ultra",
                      "device_token": "wk_user_b_token"
                    }
                    """.trimIndent(),
                ),
        )

        val linkedB = controller.executePairingSession()
        assertTrue(linkedB is CaptureState.Ready)
        server.takeRequest()
        server.takeRequest()
        val requestCountAfterPair = server.requestCount

        // Sync while linked to user_b -> MUST NOT upload user_a's capture!
        val syncWhileUserB = queueManager.syncPendingCaptures()
        assertEquals(QueueSyncOutcome.Completed(uploadedCount = 0, failedPermanentCount = 0), syncWhileUserB)
        assertEquals(requestCountAfterPair, server.requestCount)
        assertEquals(CaptureSyncStatus.PAUSED_AUTH.name, dao.getById(capUserA)?.status)
        assertTrue(audioFiles.exists(pathUserA))

        // Record a new capture as user_b and sync -> only user_b's capture uploads
        val capUserB = "44444444-4444-4444-8444-444444444444"
        val pathUserB = "/tmp/$capUserB.m4a"
        audioFiles.put(pathUserB, byteArrayOf(4, 5, 6))
        queueManager.enqueueRecording(
            clientCaptureId = capUserB,
            audioFilePath = pathUserB,
            mimeType = "audio/mp4",
            recordedAtIso = "2026-12-16T10:12:00-05:00",
            timezone = "America/New_York",
        )

        server.enqueue(
            MockResponse()
                .setResponseCode(201)
                .setBody(
                    """
                    {
                      "capture_id": "cap_srv_b",
                      "client_capture_id": "$capUserB",
                      "transcript": "User B note",
                      "actions": [],
                      "display_summary": "Saved note",
                      "display_subtitle": "Keep"
                    }
                    """.trimIndent(),
                ),
        )

        val syncUserBOnly = queueManager.syncPendingCaptures()
        assertEquals(QueueSyncOutcome.Completed(uploadedCount = 1, failedPermanentCount = 0), syncUserBOnly)
        val reqB = server.takeRequest()
        assertEquals("Bearer wk_user_b_token", reqB.getHeader("Authorization"))
        assertEquals(capUserB, reqB.getHeader("Idempotency-Key"))
        assertNull(dao.getById(capUserB))
        assertEquals(CaptureSyncStatus.PAUSED_AUTH.name, dao.getById(capUserA)?.status)

        // Relinking back to user_a later resumes user_a's capture under user_a's new token
        queueManager.onRelinked(
            StoredDeviceCredential(
                deviceToken = "wk_user_a_restored",
                userId = "user_a",
                deviceId = "dev_a3",
                label = "Watch",
                linkedAtIso = "2026-12-16T10:20:00-05:00",
            ),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(201)
                .setBody(
                    """
                    {
                      "capture_id": "cap_srv_a",
                      "client_capture_id": "$capUserA",
                      "transcript": "User A note",
                      "actions": [],
                      "display_summary": "Saved note",
                      "display_subtitle": "Keep"
                    }
                    """.trimIndent(),
                ),
        )
        val syncUserARestored = queueManager.syncPendingCaptures()
        assertEquals(QueueSyncOutcome.Completed(uploadedCount = 1, failedPermanentCount = 0), syncUserARestored)
        val reqA = server.takeRequest()
        assertEquals("Bearer wk_user_a_restored", reqA.getHeader("Authorization"))
        assertEquals(capUserA, reqA.getHeader("Idempotency-Key"))
        assertNull(dao.getById(capUserA))
    }
}
