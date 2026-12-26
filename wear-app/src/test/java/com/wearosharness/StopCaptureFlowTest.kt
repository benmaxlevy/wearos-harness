package com.wearosharness

import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.CaptureQueueManager
import com.wearosharness.data.CaptureSyncStatus
import com.wearosharness.data.QueueSyncOutcome
import com.wearosharness.network.CaptureActionDto
import com.wearosharness.network.McpActionDto
import com.wearosharness.network.WorkerApiClient
import com.wearosharness.testutil.InMemoryAudioFiles
import com.wearosharness.testutil.InMemoryDeviceCredentialStore
import com.wearosharness.testutil.InMemoryPendingCaptureDao
import com.wearosharness.ui.CaptureController
import com.wearosharness.ui.CaptureState
import com.wearosharness.ui.STOPPED_DISPLAY_SUMMARY
import com.wearosharness.ui.formatStoppedActionSummary
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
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
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class StopCaptureFlowTest {

    private lateinit var server: MockWebServer
    private lateinit var apiClient: WorkerApiClient
    private lateinit var store: InMemoryDeviceCredentialStore
    private lateinit var dao: InMemoryPendingCaptureDao
    private lateinit var files: InMemoryAudioFiles
    private lateinit var queueManager: CaptureQueueManager
    private var enqueueCount = 0
    private var isOnline = true

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        apiClient = WorkerApiClient(server.url("/").toString().trimEnd('/'))
        store = InMemoryDeviceCredentialStore(
            StoredDeviceCredential("tok_a", "user_a", "dev_a", "Watch", "2026-12-26T00:00:00Z"),
        )
        dao = InMemoryPendingCaptureDao()
        files = InMemoryAudioFiles()
        enqueueCount = 0
        isOnline = true
        queueManager = CaptureQueueManager(
            credentialStore = store,
            dao = dao,
            apiClient = apiClient,
            readAudioBytes = files.reader,
            deleteAudioFile = files.deleter,
        )
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun newController(
        scope: kotlinx.coroutines.CoroutineScope,
        api: WorkerApiClient = apiClient,
        queue: CaptureQueueManager = queueManager,
        pollDelays: List<Long> = listOf(1L, 1L),
    ): CaptureController = CaptureController(
        apiClient = api,
        credentialStore = store,
        queueManager = queue,
        scope = scope,
        nowIsoProvider = { "2026-12-26T10:00:00Z" },
        timezoneProvider = { "UTC" },
        isOnlineProvider = { isOnline },
        enqueueBackgroundSync = { enqueueCount++ },
        readAudioBytes = files.reader,
        deleteAudioFile = files.deleter,
        delayProvider = {},
        stopPollDelaysMs = pollDelays,
    )

    @Test
    fun onlineStopFromUploadingFreezesEventsGuardsDuplicatesAndSettlesStopped() = runBlocking {
        val capId = "cap-stop-uploading"
        val path = "/tmp/$capId.m4a"
        files.put(path, byteArrayOf(1, 2, 3))

        val stopStarted = CountDownLatch(1)
        val allowStopResponse = CountDownLatch(1)
        val sawStage = CountDownLatch(1)
        val stopCalls = AtomicInteger(0)
        val dualServer = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val acceptLoop = AtomicBoolean(true)
        val serverThread = Thread {
            while (acceptLoop.get()) {
                val client = runCatching { dualServer.accept() }.getOrNull() ?: break
                Thread {
                    runCatching {
                        client.use { socket ->
                            val req = readHttpRequest(socket.getInputStream())
                            val out = socket.getOutputStream()
                            if (req.path == "/v1/capture") {
                                sendSseHeaders(out)
                                sendFrame(out, "stage", """{"stage":"analyzing","label":"Thinking…"}""")
                                sendFrame(out, "transcript", """{"text":"Plan my day"}""")
                                sawStage.countDown()
                                Thread.sleep(200)
                                runCatching {
                                    sendFrame(out, "answer_delta", """{"text":"LATE SHOULD NOT SHOW"}""")
                                    sendFrame(out, "result", """{"capture_id":"srv-late","client_capture_id":"$capId","transcript":"Plan my day","answer":"Late answer","actions":[],"display_summary":"Late","display_subtitle":""}""")
                                }
                            } else if (req.path == "/v1/capture/stop") {
                                stopCalls.incrementAndGet()
                                assertEquals("Bearer tok_a", req.authHeader)
                                assertTrue(req.body.contains(capId))
                                stopStarted.countDown()
                                allowStopResponse.await(5, TimeUnit.SECONDS)
                                sendJson(
                                    out,
                                    200,
                                    """{"capture_id":"srv-1","client_capture_id":"$capId","outcome":"stopped","display_summary":"$STOPPED_DISPLAY_SUMMARY","transcript":"Plan my day","conversation_id":"conv-1","actions":[]}""",
                                )
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        try {
            val dualApi = WorkerApiClient("http://127.0.0.1:${dualServer.localPort}")
            val dualQueue = CaptureQueueManager(store, dao, dualApi, files.reader, files.deleter)
            val controller = newController(this, api = dualApi, queue = dualQueue)
            controller.initialize()

            val uploadJob = async(Dispatchers.IO) { controller.submitRecording(capId, path) }
            assertTrue(sawStage.await(5, TimeUnit.SECONDS))
            withTimeout(5_000) {
                controller.state.first { it is CaptureState.Uploading && it.transcript == "Plan my day" }
            }

            val stopJob = async(Dispatchers.IO) { controller.stopActiveCapture() }
            withTimeout(5_000) {
                val stopping = controller.state.first { it is CaptureState.Stopping } as CaptureState.Stopping
                assertEquals(capId, stopping.clientCaptureId)
                assertEquals("Plan my day", stopping.transcript)
            }
            assertTrue(stopStarted.await(5, TimeUnit.SECONDS))
            // STOP_PENDING was persisted before Stop returned, and audio file deleted.
            assertEquals(CaptureSyncStatus.STOP_PENDING.name, dao.getById(capId)?.status)
            assertFalse(files.exists(path))

            // Duplicate tap while stopping is ignored (no second POST /v1/capture/stop).
            controller.stopActiveCapture()
            assertEquals(1, stopCalls.get())

            // Even after Stop settles, late SSE frames never overwrite Stopped.
            allowStopResponse.countDown()
            val finalStop = withTimeout(5_000) { stopJob.await() } as CaptureState.Stopped
            withTimeout(5_000) { uploadJob.await() }

            assertEquals(capId, finalStop.clientCaptureId)
            assertEquals("Plan my day", finalStop.transcript)
            assertEquals("conv-1", finalStop.conversationId)
            assertNull(finalStop.actionSummary)
            assertFalse(finalStop.isOutcomeUnknown)
            assertNull(dao.getById(capId))
            assertEquals(1, stopCalls.get())
            assertTrue(controller.state.value is CaptureState.Stopped)
        } finally {
            acceptLoop.set(false)
            allowStopResponse.countDown()
            dualServer.close()
            serverThread.join(2_000)
        }
    }

    @Test
    fun onlineStopFromStreamingAnswerAndApprovalResubmission() = runBlocking {
        // 1. StreamingAnswer stop
        val cap1 = "cap-stop-stream"
        val path1 = "/tmp/$cap1.m4a"
        files.put(path1, byteArrayOf(1, 2))
        val sawDelta = CountDownLatch(1)
        val allowStop = CountDownLatch(1)
        val dualServer = ServerSocket(0, 6, InetAddress.getByName("127.0.0.1"))
        val acceptLoop = AtomicBoolean(true)
        val streamPhase = AtomicInteger(0)

        val serverThread = Thread {
            while (acceptLoop.get()) {
                val client = runCatching { dualServer.accept() }.getOrNull() ?: break
                Thread {
                    runCatching {
                        client.use { socket ->
                            val req = readHttpRequest(socket.getInputStream())
                            val out = socket.getOutputStream()
                            when (req.path) {
                                "/v1/capture" -> {
                                    val phase = streamPhase.incrementAndGet()
                                    sendSseHeaders(out)
                                    if (phase == 1) {
                                        sendFrame(out, "transcript", """{"text":"Explain tides"}""")
                                        sendFrame(out, "answer_delta", """{"text":"Tides are caused "}""")
                                        sawDelta.countDown()
                                        Thread.sleep(500)
                                    } else if (phase == 2) {
                                        sendFrame(
                                            out,
                                            "approval_required",
                                            """{"error":"approval_required","display_summary":"Approve write","approval":{"id":"appr-1","service":"calendar","tool":"delete_event","message":"Delete?","question":"Proceed?","allow_once":true}}""",
                                        )
                                    } else {
                                        sendFrame(out, "stage", """{"stage":"running_tool","label":"Deleting…"}""")
                                        sendFrame(out, "transcript", """{"text":"Delete dentist"}""")
                                        sawDelta.countDown()
                                        Thread.sleep(500)
                                    }
                                }
                                "/v1/capture/stop" -> {
                                    allowStop.await(5, TimeUnit.SECONDS)
                                    val id = if (req.body.contains(cap1)) cap1 else "cap-stop-appr"
                                    val transcript = if (id == cap1) "Explain tides" else "Delete dentist"
                                    sendJson(
                                        out,
                                        200,
                                        """{"capture_id":"srv-$id","client_capture_id":"$id","outcome":"stopped","display_summary":"$STOPPED_DISPLAY_SUMMARY","transcript":"$transcript","actions":[]}""",
                                    )
                                }
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        try {
            val dualApi = WorkerApiClient("http://127.0.0.1:${dualServer.localPort}")
            val dualQueue = CaptureQueueManager(store, dao, dualApi, files.reader, files.deleter)
            val controller = newController(this, api = dualApi, queue = dualQueue)
            controller.initialize()

            val job1 = async(Dispatchers.IO) { controller.submitRecording(cap1, path1) }
            withTimeout(5_000) {
                controller.state.first { it is CaptureState.StreamingAnswer && it.partialText.isNotEmpty() }
            }
            allowStop.countDown()
            val stopped1 = withTimeout(5_000) { controller.stopActiveCapture() } as CaptureState.Stopped
            withTimeout(5_000) { job1.await() }
            assertEquals("Explain tides", stopped1.transcript)
            assertNull(dao.getById(cap1))

            // 2. Approval resubmission stop
            val cap2 = "cap-stop-appr"
            val path2 = "/tmp/$cap2.m4a"
            files.put(path2, byteArrayOf(3, 4))
            val approval = controller.submitRecording(cap2, path2)
            assertTrue(approval is CaptureState.ApprovalRequired)

            val approveJob = async(Dispatchers.IO) { controller.submitApprovalDecision("allow_once") }
            withTimeout(5_000) {
                controller.state.first { it is CaptureState.Uploading && it.stageLabel == "Deleting…" }
            }
            val stopped2 = withTimeout(5_000) { controller.stopActiveCapture() } as CaptureState.Stopped
            withTimeout(5_000) { approveJob.await() }
            assertEquals(cap2, stopped2.clientCaptureId)
            assertEquals("Delete dentist", stopped2.transcript)
            assertNull(dao.getById(cap2))
            assertFalse(files.exists(path2))
        } finally {
            acceptLoop.set(false)
            allowStop.countDown()
            dualServer.close()
            serverThread.join(2_000)
        }
    }

    @Test
    fun polls202StoppingUntil200StoppedConfirmed() = runBlocking {
        val capId = "cap-poll-202"
        val path = "/tmp/$capId.m4a"
        files.put(path, byteArrayOf(1, 2, 3))
        val controller = newController(this, pollDelays = listOf(1L, 1L, 1L))
        controller.initialize()

        // Put state in StreamingAnswer directly by using a mock SSE response that stays open?
        // Instead drive submitRecording with an SSE server or test via 202 polling with offline?
        val dualServer = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val acceptLoop = AtomicBoolean(true)
        val stopAttempts = AtomicInteger(0)
        val serverThread = Thread {
            while (acceptLoop.get()) {
                val client = runCatching { dualServer.accept() }.getOrNull() ?: break
                Thread {
                    runCatching {
                        client.use { socket ->
                            val req = readHttpRequest(socket.getInputStream())
                            val out = socket.getOutputStream()
                            if (req.path == "/v1/capture") {
                                sendSseHeaders(out)
                                sendFrame(out, "transcript", """{"text":"Long query"}""")
                                sendFrame(out, "answer_delta", """{"text":"Working"}""")
                                Thread.sleep(400)
                            } else if (req.path == "/v1/capture/stop") {
                                val attempt = stopAttempts.incrementAndGet()
                                if (attempt <= 2) {
                                    sendJson(out, 202, """{"status":"stopping","client_capture_id":"$capId"}""")
                                } else {
                                    sendJson(
                                        out,
                                        200,
                                        """{"capture_id":"srv-poll","client_capture_id":"$capId","outcome":"stopped","display_summary":"$STOPPED_DISPLAY_SUMMARY","transcript":"Long query","actions":[]}""",
                                    )
                                }
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        try {
            val dualApi = WorkerApiClient("http://127.0.0.1:${dualServer.localPort}")
            val dualQueue = CaptureQueueManager(store, dao, dualApi, files.reader, files.deleter)
            val liveController = newController(this, api = dualApi, queue = dualQueue, pollDelays = listOf(1L, 1L, 1L))
            liveController.initialize()

            val job = async(Dispatchers.IO) { liveController.submitRecording(capId, path) }
            withTimeout(5_000) {
                liveController.state.first { it is CaptureState.StreamingAnswer }
            }
            val stopped = withTimeout(5_000) { liveController.stopActiveCapture() } as CaptureState.Stopped
            withTimeout(5_000) { job.await() }

            assertEquals(3, stopAttempts.get())
            assertEquals("Long query", stopped.transcript)
            assertNull(dao.getById(capId))
        } finally {
            acceptLoop.set(false)
            dualServer.close()
            serverThread.join(2_000)
        }
    }

    @Test
    fun offlineStopAndExhausted202PersistStopPendingAndRetryOnlyStopEndpoint() = runBlocking {
        val capId = "cap-offline-stop"
        val path = "/tmp/$capId.m4a"
        files.put(path, byteArrayOf(1, 2, 3))

        val dualServer = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val acceptLoop = AtomicBoolean(true)
        val serverThread = Thread {
            while (acceptLoop.get()) {
                val client = runCatching { dualServer.accept() }.getOrNull() ?: break
                Thread {
                    runCatching {
                        client.use { socket ->
                            val req = readHttpRequest(socket.getInputStream())
                            val out = socket.getOutputStream()
                            if (req.path == "/v1/capture") {
                                sendSseHeaders(out)
                                sendFrame(out, "transcript", """{"text":"Offline stop test"}""")
                                sendFrame(out, "answer_delta", """{"text":"Started"}""")
                                Thread.sleep(400)
                            } else if (req.path == "/v1/capture/stop") {
                                sendJson(out, 202, """{"status":"stopping","client_capture_id":"$capId"}""")
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        try {
            val dualApi = WorkerApiClient("http://127.0.0.1:${dualServer.localPort}")
            val dualQueue = CaptureQueueManager(store, dao, dualApi, files.reader, files.deleter)
            val controller = newController(this, api = dualApi, queue = dualQueue, pollDelays = listOf(1L))
            controller.initialize()

            val job = async(Dispatchers.IO) { controller.submitRecording(capId, path) }
            withTimeout(5_000) {
                controller.state.first { it is CaptureState.StreamingAnswer }
            }

            // Exhausted 202 foreground polls -> StopPending + persisted STOP_PENDING + background sync enqueued
            val pending = withTimeout(5_000) { controller.stopActiveCapture() } as CaptureState.StopPending
            withTimeout(5_000) { job.await() }
            assertEquals(capId, pending.clientCaptureId)
            assertEquals("Offline stop test", pending.transcript)
            assertEquals(CaptureSyncStatus.STOP_PENDING.name, dao.getById(capId)?.status)
            assertFalse(files.exists(path))
            assertEquals(1, enqueueCount)
        } finally {
            acceptLoop.set(false)
            dualServer.close()
            serverThread.join(2_000)
        }

        // Simulate app restart with STOP_PENDING row + another APPROVAL_REQUIRED row for user_a
        // Verify initialization schedules background sync and queue sync calls ONLY /v1/capture/stop for capId
        val restarted = newController(this)
        enqueueCount = 0
        val ready = restarted.initialize(resumeInteractive = true) as CaptureState.Ready
        assertEquals(0, ready.pendingCount)
        assertEquals(1, enqueueCount)

        // Reconnect: server returns 200 stopped
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"capture_id":"srv-off","client_capture_id":"$capId","outcome":"stopped","display_summary":"$STOPPED_DISPLAY_SUMMARY","transcript":"Offline stop test","conversation_id":"conv-off","actions":[]}"""),
        )
        val syncOutcome = queueManager.syncPendingCaptures() as QueueSyncOutcome.Completed
        assertEquals(0, syncOutcome.uploadedCount)
        assertEquals(1, server.requestCount)
        val stopReq = server.takeRequest()
        assertEquals("/v1/capture/stop", stopReq.path)
        assertEquals("POST", stopReq.method)
        assertTrue(stopReq.body.readUtf8().contains(capId))
        assertNull(dao.getById(capId))
        // Stopped turn must NOT insert unread answer
        assertTrue(queueManager.unreadForUser("user_a").isEmpty())
    }

    @Test
    fun stopPendingIsScopedToOriginalOwnerAndSurvivesAccountRelink() = runTest {
        queueManager.markStopPending(
            clientCaptureId = "cap-user-a-stop",
            ownerUserId = "user_a",
            transcript = "User A prompt",
        )
        assertEquals(CaptureSyncStatus.STOP_PENDING.name, dao.getById("cap-user-a-stop")?.status)

        // Relink to user_b -> sync must NOT send user_a's stop request
        store.saveCredential(StoredDeviceCredential("tok_b", "user_b", "dev_b", "Watch B", "now"))
        val syncB = queueManager.syncPendingCaptures() as QueueSyncOutcome.Completed
        assertEquals(0, syncB.uploadedCount)
        assertEquals(0, server.requestCount)
        assertEquals(CaptureSyncStatus.STOP_PENDING.name, dao.getById("cap-user-a-stop")?.status)

        // Relink back to user_a -> STOP_PENDING stays STOP_PENDING and retries ONLY /v1/capture/stop
        queueManager.onRelinked(StoredDeviceCredential("tok_a2", "user_a", "dev_a2", "Watch A", "now"))
        assertEquals(CaptureSyncStatus.STOP_PENDING.name, dao.getById("cap-user-a-stop")?.status)
        server.enqueue(
            MockResponse()
                .setResponseCode(404)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"error":"context_not_found","display_summary":"Not found"}"""),
        )
        queueManager.syncPendingCaptures()
        val req = server.takeRequest()
        assertEquals("/v1/capture/stop", req.path)
        assertEquals("Bearer tok_a2", req.getHeader("Authorization"))
        // 404 cleans up the pending row (deleted conversation)
        assertNull(dao.getById("cap-user-a-stop"))
    }

    @Test
    fun stopRaceWonByCompletedCaptureReconcilesAnswerAndConfirmedAndBackgroundUnread() = runBlocking {
        // 1. Background queue sync where completed answer won the race -> records unread answer
        queueManager.markStopPending("cap-race-bg", "user_a", transcript = "Weather?")
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"capture_id":"srv-win","client_capture_id":"cap-race-bg","conversation_id":"conv-win","transcript":"Weather?","answer":"It is 72°F and sunny.","actions":[],"display_summary":"Sunny","display_subtitle":""}"""),
        )
        val bgOutcome = queueManager.syncPendingCaptures() as QueueSyncOutcome.Completed
        assertEquals(1, bgOutcome.uploadedCount)
        assertNull(dao.getById("cap-race-bg"))
        assertEquals(1, queueManager.unreadForUser("user_a").size)
        assertEquals("conv-win", queueManager.unreadForUser("user_a").single().conversationId)

        // 2. Foreground stop where completed Answer won the race
        val capId = "cap-race-fg"
        val path = "/tmp/$capId.m4a"
        files.put(path, byteArrayOf(1, 2))
        val dualServer = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val acceptLoop = AtomicBoolean(true)
        val serverThread = Thread {
            while (acceptLoop.get()) {
                val client = runCatching { dualServer.accept() }.getOrNull() ?: break
                Thread {
                    runCatching {
                        client.use { socket ->
                            val req = readHttpRequest(socket.getInputStream())
                            val out = socket.getOutputStream()
                            if (req.path == "/v1/capture") {
                                sendSseHeaders(out)
                                sendFrame(out, "answer_delta", """{"text":"Partial"}""")
                                Thread.sleep(300)
                            } else if (req.path == "/v1/capture/stop") {
                                sendJson(
                                    out,
                                    200,
                                    """{"capture_id":"srv-fg","client_capture_id":"$capId","conversation_id":"conv-fg","transcript":"Who won?","answer":"Completed response won.","actions":[],"display_summary":"Answer","display_subtitle":""}""",
                                )
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        try {
            val dualApi = WorkerApiClient("http://127.0.0.1:${dualServer.localPort}")
            val dualQueue = CaptureQueueManager(store, dao, dualApi, files.reader, files.deleter)
            val controller = newController(this, api = dualApi, queue = dualQueue)
            controller.initialize()

            val job = async(Dispatchers.IO) { controller.submitRecording(capId, path) }
            withTimeout(5_000) {
                controller.state.first { it is CaptureState.StreamingAnswer }
            }
            val reconciled = withTimeout(5_000) { controller.stopActiveCapture() } as CaptureState.Answer
            withTimeout(5_000) { job.await() }
            assertEquals("srv-fg", reconciled.captureId)
            assertEquals("Completed response won.", reconciled.text)
            assertEquals("Who won?", reconciled.transcript)
            assertNull(dao.getById(capId))
        } finally {
            acceptLoop.set(false)
            dualServer.close()
            serverThread.join(2_000)
        }
    }

    @Test
    fun stoppedHandlesNoTranscriptConfirmedActionAndUnknownOutcomeAndHistoryNavigation() = runBlocking {
        // 1. Stopped with confirmed action AND write_outcome_unknown
        val cap1 = "cap-stop-action-unknown"
        val path1 = "/tmp/$cap1.m4a"
        files.put(path1, byteArrayOf(1))
        val cap2 = "cap-stop-notranscript"
        val path2 = "/tmp/$cap2.m4a"
        files.put(path2, byteArrayOf(2))

        val dualServer = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val acceptLoop = AtomicBoolean(true)
        val serverThread = Thread {
            while (acceptLoop.get()) {
                val client = runCatching { dualServer.accept() }.getOrNull() ?: break
                Thread {
                    runCatching {
                        client.use { socket ->
                            val req = readHttpRequest(socket.getInputStream())
                            val out = socket.getOutputStream()
                            when {
                                req.path == "/v1/capture" -> {
                                    sendSseHeaders(out)
                                    sendFrame(out, "stage", """{"stage":"analyzing","label":"Thinking…"}""")
                                    Thread.sleep(300)
                                }
                                req.path == "/v1/capture/stop" && req.body.contains(cap1) -> {
                                    sendJson(
                                        out,
                                        200,
                                        """{"capture_id":"srv-a","client_capture_id":"$cap1","outcome":"stopped","error":"write_outcome_unknown","display_summary":"$STOPPED_DISPLAY_SUMMARY","transcript":"Add milk and email Sam","conversation_id":"conv-stopped","confirmed_action_count":1,"actions":[{"domain":"tasks","op":"create","title":"Milk","external_id":"t1","detail":"Tasks"}]}""",
                                    )
                                }
                                req.path == "/v1/capture/stop" && req.body.contains(cap2) -> {
                                    sendJson(
                                        out,
                                        200,
                                        """{"capture_id":"srv-b","client_capture_id":"$cap2","outcome":"stopped","display_summary":"$STOPPED_DISPLAY_SUMMARY","transcript":"","actions":[]}""",
                                    )
                                }
                                req.path == "/v1/conversations/conv-stopped" -> {
                                    sendJson(
                                        out,
                                        200,
                                        """{"conversation_id":"conv-stopped","title":"Stopped chat","turns":[{"client_capture_id":"$cap1","question":"Add milk and email Sam","answer":null,"outcome":"stopped","error":"write_outcome_unknown","confirmed_action_count":1,"created_at":"2026-12-26T10:00:00Z","actions":[{"domain":"tasks","op":"create","title":"Milk","external_id":"t1","detail":"Tasks"}],"search_used":false}]}""",
                                    )
                                }
                                req.path.startsWith("/v1/conversations?") -> {
                                    sendJson(
                                        out,
                                        200,
                                        """{"conversations":[{"conversation_id":"conv-1","title":"Earlier","updated_at":"2026-12-26T09:00:00Z"}],"next_cursor":null}""",
                                    )
                                }
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        try {
            val dualApi = WorkerApiClient("http://127.0.0.1:${dualServer.localPort}")
            val dualQueue = CaptureQueueManager(store, dao, dualApi, files.reader, files.deleter)
            val controller = newController(this, api = dualApi, queue = dualQueue)
            controller.initialize()

            val job1 = async(Dispatchers.IO) { controller.submitRecording(cap1, path1) }
            withTimeout(5_000) { controller.state.first { it is CaptureState.Uploading } }
            val stopped1 = withTimeout(5_000) { controller.stopActiveCapture() } as CaptureState.Stopped
            withTimeout(5_000) { job1.await() }

            assertEquals("Add milk and email Sam", stopped1.transcript)
            assertEquals("conv-stopped", stopped1.conversationId)
            assertNotNull(stopped1.actionSummary)
            assertTrue(stopped1.actionSummary!!.contains("Task added"))
            assertTrue(stopped1.isOutcomeUnknown)
            assertEquals(1, stopped1.confirmedActionCount)

            // History button WITH conversationId opens that conversation directly
            controller.openStoppedHistory()
            val histDetail = controller.state.value as CaptureState.Answer
            assertTrue(histDetail.fromHistory)
            assertEquals("conv-stopped", histDetail.conversationId)
            assertEquals(STOPPED_DISPLAY_SUMMARY, histDetail.text)
            assertEquals("write_outcome_unknown", histDetail.errorCode)
            assertEquals(1, histDetail.actions.size)

            // 2. Stopped with NO transcript and NO conversationId -> History opens HistoryList
            val job2 = async(Dispatchers.IO) { controller.submitRecording(cap2, path2) }
            withTimeout(5_000) { controller.state.first { it is CaptureState.Uploading } }
            val stopped2 = withTimeout(5_000) { controller.stopActiveCapture() } as CaptureState.Stopped
            withTimeout(5_000) { job2.await() }
            assertNull(stopped2.transcript)
            assertNull(stopped2.conversationId)
            assertNull(stopped2.actionSummary)
            assertFalse(stopped2.isOutcomeUnknown)

            controller.openStoppedHistory()
            val histList = controller.state.value as CaptureState.HistoryList
            assertEquals(1, histList.conversations.size)
        } finally {
            acceptLoop.set(false)
            dualServer.close()
            serverThread.join(2_000)
        }
    }

    @Test
    fun backButtonNavigatesWithoutCallingStopAndStaleStopDoesNotClobberNewCapture() = runBlocking {
        val cap1 = "cap-back-nav"
        val path1 = "/tmp/$cap1.m4a"
        files.put(path1, byteArrayOf(1))
        val cap2 = "cap-stale-stop"
        val path2 = "/tmp/$cap2.m4a"
        files.put(path2, byteArrayOf(2))
        val cap3 = "cap-newer"
        val path3 = "/tmp/$cap3.m4a"
        files.put(path3, byteArrayOf(3))

        val stopCalls = AtomicInteger(0)
        val stopStarted = CountDownLatch(1)
        val releaseStop = CountDownLatch(1)
        val dualServer = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val acceptLoop = AtomicBoolean(true)
        val serverThread = Thread {
            while (acceptLoop.get()) {
                val client = runCatching { dualServer.accept() }.getOrNull() ?: break
                Thread {
                    runCatching {
                        client.use { socket ->
                            val req = readHttpRequest(socket.getInputStream())
                            val out = socket.getOutputStream()
                            if (req.path == "/v1/capture") {
                                sendSseHeaders(out)
                                if (req.body.contains(cap3)) {
                                    sendFrame(out, "result", """{"capture_id":"srv-3","client_capture_id":"$cap3","transcript":"New question","answer":"New answer","actions":[],"display_summary":"New","display_subtitle":""}""")
                                } else {
                                    sendFrame(out, "stage", """{"stage":"analyzing","label":"Thinking…"}""")
                                    Thread.sleep(400)
                                }
                            } else if (req.path == "/v1/capture/stop") {
                                stopCalls.incrementAndGet()
                                stopStarted.countDown()
                                releaseStop.await(5, TimeUnit.SECONDS)
                                sendJson(
                                    out,
                                    200,
                                    """{"capture_id":"srv-2","client_capture_id":"$cap2","outcome":"stopped","display_summary":"$STOPPED_DISPLAY_SUMMARY","transcript":"Old","actions":[]}""",
                                )
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        try {
            val dualApi = WorkerApiClient("http://127.0.0.1:${dualServer.localPort}")
            val dualQueue = CaptureQueueManager(store, dao, dualApi, files.reader, files.deleter)
            val controller = newController(this, api = dualApi, queue = dualQueue)
            controller.initialize()

            // Back button during Uploading navigates to Ready and does NOT call Stop or create STOP_PENDING
            val job1 = async(Dispatchers.IO) { controller.submitRecording(cap1, path1) }
            withTimeout(5_000) { controller.state.first { it is CaptureState.Uploading } }
            controller.cancelStreamingCapture()
            withTimeout(5_000) { job1.await() }
            assertTrue(controller.state.value is CaptureState.Ready)
            assertEquals(0, stopCalls.get())
            assertEquals(CaptureSyncStatus.QUEUED.name, dao.getById(cap1)?.status)

            // Start cap2, tap Stop, start cap3 while cap2's Stop is still in flight -> cap2's late Stop does NOT overwrite cap3's Answer
            val job2 = async(Dispatchers.IO) { controller.submitRecording(cap2, path2) }
            withTimeout(5_000) { controller.state.first { it is CaptureState.Uploading && it.clientCaptureId == cap2 } }
            val stopJob2 = async(Dispatchers.IO) { controller.stopActiveCapture() }
            assertTrue(stopStarted.await(5, TimeUnit.SECONDS))

            val cap3Answer = controller.submitRecording(cap3, path3) as CaptureState.Answer
            assertEquals("New answer", cap3Answer.text)

            releaseStop.countDown()
            withTimeout(5_000) { stopJob2.await() }
            withTimeout(5_000) { job2.await() }

            val current = controller.state.value as CaptureState.Answer
            assertEquals("srv-3", current.captureId)
            assertEquals("New answer", current.text)
            assertNull(dao.getById(cap2))
        } finally {
            acceptLoop.set(false)
            releaseStop.countDown()
            dualServer.close()
            serverThread.join(2_000)
        }
    }

    @Test
    fun offlineStopWithoutNetworkPersistsImmediatelyAndSuppressesAudioUploadAndApprovalRetry() = runBlocking {
        // 1. Seed a queued capture AND an approval-required capture for user_a.
        val capQueued = "cap-queued-suppressed"
        val pathQueued = "/tmp/$capQueued.m4a"
        files.put(pathQueued, byteArrayOf(1, 2, 3))
        queueManager.enqueueRecording(capQueued, pathQueued, "audio/mp4", "2026-12-26T10:00:00Z", "UTC")
        queueManager.markStopPending(capQueued, "user_a", audioFilePath = pathQueued, transcript = "Stop queued")
        assertFalse(files.exists(pathQueued))
        assertEquals(CaptureSyncStatus.STOP_PENDING.name, dao.getById(capQueued)?.status)

        val capAppr = "cap-appr-suppressed"
        val pathAppr = "/tmp/$capAppr.m4a"
        files.put(pathAppr, byteArrayOf(4, 5, 6))
        queueManager.enqueueRecording(capAppr, pathAppr, "audio/mp4", "2026-12-26T10:00:00Z", "UTC")
        queueManager.markApprovalRequired(capAppr, "Approve write")
        queueManager.markStopPending(capAppr, "user_a", audioFilePath = pathAppr, transcript = "Stop approval")
        assertFalse(files.exists(pathAppr))
        assertEquals(CaptureSyncStatus.STOP_PENDING.name, dao.getById(capAppr)?.status)

        // Verify approvalRequiredForUser and pendingCountForActiveUser exclude STOP_PENDING rows
        assertTrue(queueManager.approvalRequiredForUser("user_a").isEmpty())
        assertEquals(0, queueManager.pendingCountForActiveUser())

        // On reconnect, syncPendingCaptures calls ONLY /v1/capture/stop (never /v1/capture)
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"capture_id":"s1","client_capture_id":"$capQueued","outcome":"stopped","display_summary":"$STOPPED_DISPLAY_SUMMARY","transcript":"Stop queued","actions":[]}"""))
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"capture_id":"s2","client_capture_id":"$capAppr","outcome":"stopped","display_summary":"$STOPPED_DISPLAY_SUMMARY","transcript":"Stop approval","actions":[]}"""))
        val syncOutcome = queueManager.syncPendingCaptures() as QueueSyncOutcome.Completed
        assertEquals(0, syncOutcome.uploadedCount)
        assertEquals(2, server.requestCount)
        assertEquals("/v1/capture/stop", server.takeRequest().path)
        assertEquals("/v1/capture/stop", server.takeRequest().path)
        assertNull(dao.getById(capQueued))
        assertNull(dao.getById(capAppr))
    }

    @Test
    fun formatStoppedActionSummaryHandlesSingleMultipleAndCountOnly() {
        val action = CaptureActionDto("tasks", "create", "Milk", "t1", "tasks", "Tasks")
        val mcpWrite = McpActionDto("i1", "c1", "Notion", "create_page", isReadOnly = false, isError = false, summary = "Page created", truncated = false)
        val mcpRead = McpActionDto("i2", "c1", "Notion", "search_pages", isReadOnly = true, isError = false, summary = "Read", truncated = false)
        assertNull(formatStoppedActionSummary(emptyList(), listOf(mcpRead), null))
        assertEquals("Task added · tasks", formatStoppedActionSummary(listOf(action), listOf(mcpRead), 1))
        assertEquals("2 actions completed", formatStoppedActionSummary(listOf(action), listOf(mcpWrite), 2))
        assertEquals("1 action completed", formatStoppedActionSummary(emptyList(), emptyList(), 1))
        assertEquals("3 actions completed", formatStoppedActionSummary(emptyList(), emptyList(), 3))
    }

    private data class ParsedRequest(val method: String, val path: String, val authHeader: String?, val body: String)

    private fun readHttpRequest(input: InputStream): ParsedRequest {
        val headerBytes = ByteArrayOutputStream()
        var state = 0
        while (state < 4) {
            val b = input.read()
            if (b == -1) break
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
        val lines = headers.lines()
        val requestLine = lines.firstOrNull().orEmpty().split(" ")
        val method = requestLine.getOrNull(0).orEmpty()
        val path = requestLine.getOrNull(1).orEmpty()
        val auth = lines.firstOrNull { it.startsWith("Authorization:", ignoreCase = true) }?.substringAfter(':')?.trim()
        val contentLength = lines.firstOrNull { it.startsWith("Content-Length:", ignoreCase = true) }?.substringAfter(':')?.trim()?.toIntOrNull() ?: 0
        val bodyBuf = ByteArray(contentLength)
        var readTotal = 0
        while (readTotal < contentLength) {
            val r = input.read(bodyBuf, readTotal, contentLength - readTotal)
            if (r == -1) break
            readTotal += r
        }
        return ParsedRequest(method, path, auth, String(bodyBuf, 0, readTotal, Charsets.UTF_8))
    }

    private fun sendSseHeaders(out: OutputStream) {
        out.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nConnection: close\r\n\r\n".toByteArray(Charsets.UTF_8))
        out.flush()
    }

    private fun sendFrame(out: OutputStream, event: String, data: String) {
        out.write("event: $event\ndata: $data\n\n".toByteArray(Charsets.UTF_8))
        out.flush()
    }

    private fun sendJson(out: OutputStream, code: Int, body: String) {
        val bytes = body.toByteArray(Charsets.UTF_8)
        val reason = when (code) {
            200 -> "OK"
            202 -> "Accepted"
            404 -> "Not Found"
            else -> "Status"
        }
        val headers = "HTTP/1.1 $code $reason\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
        out.write(headers.toByteArray(Charsets.UTF_8))
        out.write(bytes)
        out.flush()
    }
}
