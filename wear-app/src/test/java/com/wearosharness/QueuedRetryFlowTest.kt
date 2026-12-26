package com.wearosharness

import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.CaptureQueueManager
import com.wearosharness.network.WorkerApiClient
import com.wearosharness.testutil.InMemoryAudioFiles
import com.wearosharness.testutil.InMemoryDeviceCredentialStore
import com.wearosharness.testutil.InMemoryPendingCaptureDao
import com.wearosharness.ui.CaptureController
import com.wearosharness.ui.CaptureState
import com.wearosharness.ui.formatQueueSyncError
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class QueuedRetryFlowTest {

    private lateinit var server: MockWebServer
    private lateinit var apiClient: WorkerApiClient
    private lateinit var store: InMemoryDeviceCredentialStore
    private lateinit var dao: InMemoryPendingCaptureDao
    private lateinit var files: InMemoryAudioFiles
    private lateinit var mutex: Mutex
    private lateinit var queueManager: CaptureQueueManager

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        apiClient = WorkerApiClient(server.url("/").toString())
        store = InMemoryDeviceCredentialStore(
            StoredDeviceCredential("tok_a", "user_a", "dev_a", "Watch", "2026-12-19T00:00:00Z"),
        )
        dao = InMemoryPendingCaptureDao()
        files = InMemoryAudioFiles()
        mutex = Mutex()
        queueManager = CaptureQueueManager(
            credentialStore = store,
            dao = dao,
            apiClient = apiClient,
            readAudioBytes = files.reader,
            deleteAudioFile = files.deleter,
            syncMutex = mutex,
        )
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun initializationSchedulesQueuedCapturesEvenWhenOffline() = runTest {
        files.put("/tmp/recovery.m4a", byteArrayOf(1, 2, 3))
        queueManager.enqueueRecording("recovery", "/tmp/recovery.m4a", "audio/mp4", "2026-12-19T00:00:00Z", "UTC")
        var scheduled = 0
        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = store,
            queueManager = queueManager,
            scope = this,
            isOnlineProvider = { false },
            enqueueBackgroundSync = { scheduled++ },
            readAudioBytes = files.reader,
            deleteAudioFile = files.deleter,
        )

        val ready = controller.initialize() as CaptureState.Ready
        assertEquals(1, ready.pendingCount)
        assertEquals(1, scheduled)
    }

    @Test
    fun retryQueuedCapturesSuccessClearsCountAndSetsUnreadDot() = runTest {
        files.put("/tmp/q_ans.m4a", byteArrayOf(1, 2, 3))
        queueManager.enqueueRecording("cap_q_ans", "/tmp/q_ans.m4a", "audio/mp4", "2026-12-19T00:00:00Z", "UTC")

        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = store,
            queueManager = queueManager,
            scope = this,
            isOnlineProvider = { false },
            readAudioBytes = files.reader,
            deleteAudioFile = files.deleter,
        )
        val initial = controller.initialize() as CaptureState.Ready
        assertEquals(1, initial.pendingCount)
        assertFalse(initial.hasUnread)

        server.enqueue(
            MockResponse().setBody(
                """
                {
                  "capture_id": "srv_1",
                  "client_capture_id": "cap_q_ans",
                  "conversation_id": "conv_1",
                  "transcript": "What time is it in Tokyo?",
                  "answer": "It is 9:00 AM in Tokyo.",
                  "actions": [],
                  "display_summary": "Answer",
                  "display_subtitle": ""
                }
                """.trimIndent(),
            ),
        )

        val result = controller.retryQueuedCaptures() as CaptureState.Ready
        assertEquals(0, result.pendingCount)
        assertFalse(result.isSyncingQueued)
        assertNull(result.queueSyncError)
        assertTrue(result.hasUnread)
        assertEquals(1, server.requestCount)
    }

    @Test
    fun retryRunsWhenOfflineProviderIsFalseAndMapsError() = runTest {
        files.put("/tmp/q_fail.m4a", byteArrayOf(1, 2, 3))
        queueManager.enqueueRecording("cap_q_fail", "/tmp/q_fail.m4a", "audio/mp4", "2026-12-19T00:00:00Z", "UTC")

        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = store,
            queueManager = queueManager,
            scope = this,
            isOnlineProvider = { false },
            readAudioBytes = files.reader,
            deleteAudioFile = files.deleter,
        )
        controller.initialize()

        server.enqueue(
            MockResponse().setResponseCode(503).setBody(
                """{"error":"upstream_error","display_summary":"Server unavailable"}""",
            ),
        )

        val result = controller.retryQueuedCaptures() as CaptureState.Ready
        assertEquals(1, server.requestCount)
        assertEquals(1, result.pendingCount)
        assertFalse(result.isSyncingQueued)
        assertEquals("Service unavailable", result.queueSyncError)
    }

    @Test
    fun secondRetryWhileSyncingIsNoOp() = runTest {
        files.put("/tmp/q_dup.m4a", byteArrayOf(1, 2, 3))
        queueManager.enqueueRecording("cap_q_dup", "/tmp/q_dup.m4a", "audio/mp4", "2026-12-19T00:00:00Z", "UTC")

        val requestStarted = CountDownLatch(1)
        val allowResponse = CountDownLatch(1)
        val calls = AtomicInteger(0)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                calls.incrementAndGet()
                requestStarted.countDown()
                allowResponse.await(5, TimeUnit.SECONDS)
                return MockResponse().setBody(
                    """{"capture_id":"srv_dup","client_capture_id":"cap_q_dup","transcript":"Add milk","actions":[],"display_summary":"Done","display_subtitle":""}""",
                )
            }
        }

        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = store,
            queueManager = queueManager,
            scope = this,
            readAudioBytes = files.reader,
            deleteAudioFile = files.deleter,
        )
        controller.initialize()

        val firstJob = launch { controller.retryQueuedCaptures() }
        try {
            val syncing = controller.state.first { it is CaptureState.Ready && it.isSyncingQueued } as CaptureState.Ready
            assertTrue(syncing.isSyncingQueued)
            assertNull(syncing.queueSyncError)
            assertTrue(requestStarted.await(5, TimeUnit.SECONDS))

            // Second tap while in flight must be ignored
            val secondResult = controller.retryQueuedCaptures() as CaptureState.Ready
            assertTrue(secondResult.isSyncingQueued)
        } finally {
            allowResponse.countDown()
            firstJob.join()
        }

        assertEquals(1, calls.get())
        val done = controller.state.value as CaptureState.Ready
        assertEquals(0, done.pendingCount)
        assertFalse(done.isSyncingQueued)
        assertNull(done.queueSyncError)
    }

    @Test
    fun retryAwaitsInFlightBackgroundSyncAndRefreshesOnFirstTap() = runTest {
        files.put("/tmp/q_bg.m4a", byteArrayOf(1, 2, 3))
        queueManager.enqueueRecording("cap_q_bg", "/tmp/q_bg.m4a", "audio/mp4", "2026-12-19T00:00:00Z", "UTC")

        val requestStarted = CountDownLatch(1)
        val allowResponse = CountDownLatch(1)
        val calls = AtomicInteger(0)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                calls.incrementAndGet()
                requestStarted.countDown()
                allowResponse.await(5, TimeUnit.SECONDS)
                return MockResponse().setBody(
                    """
                    {
                      "capture_id": "srv_bg",
                      "client_capture_id": "cap_q_bg",
                      "conversation_id": "conv_bg",
                      "transcript": "What is the weather?",
                      "answer": "Sunny.",
                      "actions": [],
                      "display_summary": "Answer",
                      "display_subtitle": ""
                    }
                    """.trimIndent(),
                )
            }
        }

        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = store,
            queueManager = queueManager,
            scope = this,
            readAudioBytes = files.reader,
            deleteAudioFile = files.deleter,
        )
        controller.initialize()

        val bgJob = launch { queueManager.syncPendingCapturesIfIdle() }
        val retryJob = try {
            queueManager.syncStateFlow.first { it.isSyncing }
            assertTrue(requestStarted.await(5, TimeUnit.SECONDS))
            val job = launch { controller.retryQueuedCaptures() }
            val syncing = controller.state.first { it is CaptureState.Ready && it.isSyncingQueued } as CaptureState.Ready
            assertTrue(syncing.isSyncingQueued)
            assertNull(syncing.queueSyncError)
            assertEquals(1, calls.get())
            job
        } finally {
            allowResponse.countDown()
            bgJob.join()
        }
        retryJob.join()

        assertEquals(1, calls.get())
        val done = controller.state.value as CaptureState.Ready
        assertFalse(done.isSyncingQueued)
        assertNull(done.queueSyncError)
        assertEquals(0, done.pendingCount)
        assertTrue(done.hasUnread)
    }

    @Test
    fun retryAwaitsInFlightBackgroundSyncAndSurfacesRetryLaterError() = runTest {
        files.put("/tmp/q_bg_err.m4a", byteArrayOf(1, 2, 3))
        queueManager.enqueueRecording("cap_q_bg_err", "/tmp/q_bg_err.m4a", "audio/mp4", "2026-12-19T00:00:00Z", "UTC")

        val requestStarted = CountDownLatch(1)
        val allowResponse = CountDownLatch(1)
        val calls = AtomicInteger(0)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                calls.incrementAndGet()
                requestStarted.countDown()
                allowResponse.await(5, TimeUnit.SECONDS)
                return MockResponse().setResponseCode(503).setBody(
                    """{"error":"upstream_error","display_summary":"Server unavailable"}""",
                )
            }
        }

        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = store,
            queueManager = queueManager,
            scope = this,
            readAudioBytes = files.reader,
            deleteAudioFile = files.deleter,
        )
        controller.initialize()

        val bgJob = launch { queueManager.syncPendingCapturesIfIdle() }
        val retryJob = try {
            queueManager.syncStateFlow.first { it.isSyncing }
            assertTrue(requestStarted.await(5, TimeUnit.SECONDS))
            val job = launch { controller.retryQueuedCaptures() }
            controller.state.first { it is CaptureState.Ready && it.isSyncingQueued }
            job
        } finally {
            allowResponse.countDown()
            bgJob.join()
        }
        retryJob.join()

        assertEquals(1, calls.get())
        val done = controller.state.value as CaptureState.Ready
        assertFalse(done.isSyncingQueued)
        assertEquals(1, done.pendingCount)
        assertEquals("Service unavailable", done.queueSyncError)
    }

    @Test
    fun retryAwaitsRawMutexWithoutDuplicateUpload() = runTest {
        files.put("/tmp/q_lock.m4a", byteArrayOf(1, 2, 3))
        queueManager.enqueueRecording("cap_q_lock", "/tmp/q_lock.m4a", "audio/mp4", "2026-12-19T00:00:00Z", "UTC")

        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = store,
            queueManager = queueManager,
            scope = this,
            readAudioBytes = files.reader,
            deleteAudioFile = files.deleter,
        )
        controller.initialize()

        mutex.lock()
        val retryJob = try {
            assertNull(queueManager.syncPendingCapturesIfIdle())
            val job = launch { controller.retryQueuedCaptures() }
            val syncing = controller.state.first { it is CaptureState.Ready && it.isSyncingQueued } as CaptureState.Ready
            assertTrue(syncing.isSyncingQueued)
            assertEquals(0, server.requestCount)
            job
        } finally {
            mutex.unlock()
        }
        retryJob.join()

        val state = controller.state.value as CaptureState.Ready
        assertFalse(state.isSyncingQueued)
        assertNull(state.queueSyncError)
        assertEquals(1, state.pendingCount)
        assertEquals(0, server.requestCount)
    }

    @Test
    fun backgroundSyncStateUpdatesReadyLoadingAndClearsPending() = runTest {
        files.put("/tmp/q_obs.m4a", byteArrayOf(1, 2, 3))
        queueManager.enqueueRecording("cap_q_obs", "/tmp/q_obs.m4a", "audio/mp4", "2026-12-19T00:00:00Z", "UTC")

        val requestStarted = CountDownLatch(1)
        val allowResponse = CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requestStarted.countDown()
                allowResponse.await(5, TimeUnit.SECONDS)
                return MockResponse().setBody(
                    """
                    {
                      "capture_id": "srv_obs",
                      "client_capture_id": "cap_q_obs",
                      "conversation_id": "conv_obs",
                      "transcript": "Ping",
                      "answer": "Pong",
                      "actions": [],
                      "display_summary": "Answer",
                      "display_subtitle": ""
                    }
                    """.trimIndent(),
                )
            }
        }

        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = store,
            queueManager = queueManager,
            scope = this,
            readAudioBytes = files.reader,
            deleteAudioFile = files.deleter,
        )
        controller.initialize()

        val bgJob = launch { queueManager.syncPendingCapturesIfIdle() }
        try {
            queueManager.syncStateFlow.first { it.isSyncing }
            assertTrue(requestStarted.await(5, TimeUnit.SECONDS))
            controller.onBackgroundSyncStateChanged(queueManager.syncStateFlow.value)
            val syncing = controller.state.value as CaptureState.Ready
            assertTrue(syncing.isSyncingQueued)
        } finally {
            allowResponse.countDown()
            bgJob.join()
        }

        controller.onBackgroundSyncStateChanged(queueManager.syncStateFlow.value)
        val done = controller.state.value as CaptureState.Ready
        assertFalse(done.isSyncingQueued)
        assertEquals(0, done.pendingCount)
        assertTrue(done.hasUnread)
    }

    @Test
    fun startingRecordingMidRetryIsNotClobbered() = runTest {
        files.put("/tmp/q_rec.m4a", byteArrayOf(1, 2, 3))
        queueManager.enqueueRecording("cap_q_rec", "/tmp/q_rec.m4a", "audio/mp4", "2026-12-19T00:00:00Z", "UTC")

        val requestStarted = CountDownLatch(1)
        val allowResponse = CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requestStarted.countDown()
                allowResponse.await(5, TimeUnit.SECONDS)
                return MockResponse().setBody(
                    """{"capture_id":"srv_rec","client_capture_id":"cap_q_rec","transcript":"Ping","actions":[],"display_summary":"Done","display_subtitle":""}""",
                )
            }
        }

        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = store,
            queueManager = queueManager,
            scope = this,
            readAudioBytes = files.reader,
            deleteAudioFile = files.deleter,
        )
        controller.initialize()

        val retryJob = launch { controller.retryQueuedCaptures() }
        val activeRecording: CaptureState.Recording?
        try {
            controller.state.first { it is CaptureState.Ready && it.isSyncingQueued }
            assertTrue(requestStarted.await(5, TimeUnit.SECONDS))
            activeRecording = controller.beginRecording()
            assertTrue(controller.state.value is CaptureState.Recording)
        } finally {
            allowResponse.countDown()
            retryJob.join()
        }

        val finalState = controller.state.value as CaptureState.Recording
        assertEquals(activeRecording!!.clientCaptureId, finalState.clientCaptureId)
    }

    @Test
    fun retryTransitionsOnIntegrationReconnectGoogleReconnectAndAuthRevoked() = runTest {
        files.put("/tmp/q_conn.m4a", byteArrayOf(1, 2, 3))
        queueManager.enqueueRecording("cap_q_conn", "/tmp/q_conn.m4a", "audio/mp4", "2026-12-19T00:00:00Z", "UTC")

        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = store,
            queueManager = queueManager,
            scope = this,
            readAudioBytes = files.reader,
            deleteAudioFile = files.deleter,
        )
        controller.initialize()

        server.enqueue(
            MockResponse().setResponseCode(403).setBody(
                """
                {
                  "error": "connection_authorization_required",
                  "display_summary": "Reconnect Notion",
                  "setup_url": "https://example.test/setup",
                  "connection_id": "conn_1",
                  "connection_name": "Notion"
                }
                """.trimIndent(),
            ),
        )
        val integrationState = controller.retryQueuedCaptures() as CaptureState.ReconnectIntegration
        assertEquals("Notion", integrationState.providerName)
        assertEquals("conn_1", integrationState.connectionId)
        assertEquals("cap_q_conn", integrationState.retryClientCaptureId)

        // Legacy Google reconnect path
        controller.dismissReconnect()
        queueManager.resumeIntegrationCapture("cap_q_conn")
        server.enqueue(
            MockResponse().setResponseCode(403).setBody(
                """
                {
                  "error": "google_authorization_required",
                  "display_summary": "Reconnect Google",
                  "setup_url": "https://example.test/setup"
                }
                """.trimIndent(),
            ),
        )
        val googleState = controller.retryQueuedCaptures() as CaptureState.ReconnectIntegration
        assertEquals("Reconnect Google", googleState.displaySummary)

        // Revoked device credential path
        controller.dismissReconnect()
        queueManager.onGoogleReconnected("user_a")
        server.enqueue(
            MockResponse().setResponseCode(401).setBody(
                """{"error":"unauthorized","display_summary":"Revoked"}""",
            ),
        )
        val linkState = controller.retryQueuedCaptures() as CaptureState.LinkRequired
        assertEquals("Watch link revoked. Link again.", linkState.errorMessage)
        assertTrue(store.isAuthPaused())
    }

    @Test
    fun formatQueueSyncErrorMapsMessagesConcisely() {
        assertEquals("Still offline", formatQueueSyncError("Unable to resolve host \"example.com\""))
        assertEquals("Still offline", formatQueueSyncError("java.net.UnknownHostException: host"))
        assertEquals("Still offline", formatQueueSyncError("Device is offline"))
        assertEquals("Still offline", formatQueueSyncError("Network error"))
        assertEquals("AI rate limit reached", formatQueueSyncError("AI rate limit reached"))
        assertEquals("Service unavailable", formatQueueSyncError("Service unavailable"))
        assertEquals("Integration unavailable", formatQueueSyncError("Integration unavailable"))
        assertEquals("Search unavailable", formatQueueSyncError("Search unavailable"))
        assertEquals("Timed out", formatQueueSyncError("Read timed out"))
        assertEquals("Timed out", formatQueueSyncError("timeout"))
        assertEquals("Still working…", formatQueueSyncError("Still working..."))
        assertEquals("Still working…", formatQueueSyncError("still working…"))
        assertEquals("Can’t reach server", formatQueueSyncError("HTTP 503 Service Unavailable"))
        assertEquals("Can’t reach server", formatQueueSyncError("Connection refused"))
    }
}
