package com.wearosharness

import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.CaptureQueueManager
import com.wearosharness.data.CaptureSyncStatus
import com.wearosharness.network.WorkerApiClient
import com.wearosharness.testutil.InMemoryAudioFiles
import com.wearosharness.testutil.InMemoryDeviceCredentialStore
import com.wearosharness.testutil.InMemoryPendingCaptureDao
import com.wearosharness.ui.CaptureController
import com.wearosharness.ui.CaptureState
import com.wearosharness.ui.formatQueueSyncError
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
import java.util.concurrent.atomic.AtomicInteger

class StreamingCaptureFlowTest {

    private lateinit var server: MockWebServer
    private lateinit var apiClient: WorkerApiClient
    private lateinit var store: InMemoryDeviceCredentialStore
    private lateinit var dao: InMemoryPendingCaptureDao
    private lateinit var files: InMemoryAudioFiles
    private lateinit var queueManager: CaptureQueueManager
    private var enqueueCount = 0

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

    private fun newController(scope: kotlinx.coroutines.CoroutineScope): CaptureController =
        CaptureController(
            apiClient = apiClient,
            credentialStore = store,
            queueManager = queueManager,
            scope = scope,
            nowIsoProvider = { "2026-12-26T10:00:00Z" },
            timezoneProvider = { "UTC" },
            enqueueBackgroundSync = { enqueueCount++ },
            readAudioBytes = files.reader,
            deleteAudioFile = files.deleter,
        )

    @Test
    fun retainsEarlyTranscriptAcrossStagesTransitionsToStreamingAnswerAndReplacesWithAuthoritativeResult() = runBlocking {
        val capId = "cap-stream-full"
        val path = "/tmp/$capId.m4a"
        files.put(path, byteArrayOf(1, 2, 3))

        withSseServer { port, runServer ->
            val streamApi = WorkerApiClient("http://127.0.0.1:$port")
            val streamQueue = CaptureQueueManager(store, dao, streamApi, files.reader, files.deleter)
            val streamController = CaptureController(
                apiClient = streamApi,
                credentialStore = store,
                queueManager = streamQueue,
                scope = this,
                nowIsoProvider = { "2026-12-26T10:00:00Z" },
                timezoneProvider = { "UTC" },
                enqueueBackgroundSync = { enqueueCount++ },
                readAudioBytes = files.reader,
                deleteAudioFile = files.deleter,
            )
            streamController.initialize()

            val gates = List(9) { CountDownLatch(1) }
            val serverThread = runServer { _, out ->
                sendSseHeaders(out)
                sendFrame(out, "stage", """{"stage":"analyzing","label":"Thinking…"}""")
                gates[0].await(5, TimeUnit.SECONDS)
                sendFrame(out, "transcript", """{"text":"Whats on my cal tomorrow?"}""")
                gates[1].await(5, TimeUnit.SECONDS)
                sendFrame(out, "stage", """{"stage":"loading_tools","label":"Loading Google Calendar…"}""")
                gates[2].await(5, TimeUnit.SECONDS)
                sendFrame(out, "stage", """{"stage":"running_tool","label":"Checking Google Calendar…"}""")
                gates[3].await(5, TimeUnit.SECONDS)
                sendFrame(out, "stage", """{"stage":"running_tool","label":"Checking availability…"}""")
                gates[4].await(5, TimeUnit.SECONDS)
                sendFrame(out, "stage", """{"stage":"generating","label":"Writing answer…"}""")
                gates[5].await(5, TimeUnit.SECONDS)
                sendFrame(out, "answer_delta", """{"text":"You have "}""")
                gates[6].await(5, TimeUnit.SECONDS)
                sendFrame(out, "answer_delta", """{"text":"two meetings.\n  First at 10 AM."}""")
                gates[7].await(5, TimeUnit.SECONDS)
                sendFrame(
                    out,
                    "result",
                    """{"capture_id":"srv-full","client_capture_id":"$capId","transcript":"What’s on my calendar tomorrow?","answer":"You have two meetings.\nFirst at 10 AM.","actions":[],"display_summary":"Two meetings","display_subtitle":""}""",
                )
                gates[8].await(5, TimeUnit.SECONDS)
            }

            try {
                val job = async(Dispatchers.IO) { streamController.submitRecording(capId, path) }

                withTimeout(5_000) {
                    val s = streamController.state.first { it is CaptureState.Uploading && it.stageLabel == "Thinking…" } as CaptureState.Uploading
                    assertNull(s.transcript)
                }
                gates[0].countDown()

                withTimeout(5_000) {
                    val s = streamController.state.first { it is CaptureState.Uploading && it.transcript != null } as CaptureState.Uploading
                    assertEquals("Thinking…", s.stageLabel)
                    assertEquals("Whats on my cal tomorrow?", s.transcript)
                }
                gates[1].countDown()

                withTimeout(5_000) {
                    val s = streamController.state.first { it is CaptureState.Uploading && it.stageLabel == "Loading Google Calendar…" } as CaptureState.Uploading
                    assertEquals("Whats on my cal tomorrow?", s.transcript)
                }
                gates[2].countDown()

                withTimeout(5_000) {
                    val s = streamController.state.first { it is CaptureState.Uploading && it.stageLabel == "Checking Google Calendar…" } as CaptureState.Uploading
                    assertEquals("Whats on my cal tomorrow?", s.transcript)
                }
                gates[3].countDown()

                withTimeout(5_000) {
                    val s = streamController.state.first { it is CaptureState.Uploading && it.stageLabel == "Checking availability…" } as CaptureState.Uploading
                    assertEquals("Whats on my cal tomorrow?", s.transcript)
                }
                gates[4].countDown()

                withTimeout(5_000) {
                    val s = streamController.state.first { it is CaptureState.Uploading && it.stageLabel == "Writing answer…" } as CaptureState.Uploading
                    assertEquals("Whats on my cal tomorrow?", s.transcript)
                }
                gates[5].countDown()

                withTimeout(5_000) {
                    val s = streamController.state.first { it is CaptureState.StreamingAnswer } as CaptureState.StreamingAnswer
                    assertEquals(capId, s.clientCaptureId)
                    assertEquals("You have ", s.partialText)
                    assertEquals("Whats on my cal tomorrow?", s.transcript)
                    assertEquals("Writing answer…", s.stageLabel)
                }
                gates[6].countDown()

                withTimeout(5_000) {
                    val s = streamController.state.first {
                        it is CaptureState.StreamingAnswer && it.partialText.contains("First at 10 AM.")
                    } as CaptureState.StreamingAnswer
                    assertEquals("You have two meetings.\n  First at 10 AM.", s.partialText)
                    assertEquals("Whats on my cal tomorrow?", s.transcript)
                }
                gates[7].countDown()

                val finalState = withTimeout(5_000) { job.await() } as CaptureState.Answer
                assertEquals("srv-full", finalState.captureId)
                assertEquals("You have two meetings.\nFirst at 10 AM.", finalState.text)
                assertEquals("What’s on my calendar tomorrow?", finalState.transcript)
                assertNull(dao.getById(capId))
                assertFalse(files.exists(path))
            } finally {
                gates.forEach { it.countDown() }
                serverThread.join(2_000)
            }
        }
    }

    @Test
    fun handlesMissingEarlyTranscriptAndTransitionsToConfirmed() = runTest {
        val controller = newController(this)
        controller.initialize()

        // Answer without early transcript -> terminal result provides authoritative transcript
        val cap1 = "cap-no-early"
        files.put("/tmp/$cap1.m4a", byteArrayOf(1, 2))
        val observed = mutableListOf<CaptureState>()
        server.enqueue(
            sseResponse(
                frame("stage", """{"stage":"analyzing","label":"Thinking…"}""") +
                    frame("answer_delta", """{"text":"Sunny."}""") +
                    frame("result", """{"capture_id":"srv-1","client_capture_id":"$cap1","transcript":"Weather today?","answer":"Sunny.","actions":[],"display_summary":"Sunny","display_subtitle":""}"""),
            ),
        )
        val collectJob = async(Dispatchers.Unconfined) {
            controller.state.collect { observed.add(it) }
        }
        val answer = controller.submitRecording(cap1, "/tmp/$cap1.m4a") as CaptureState.Answer
        collectJob.cancel()
        assertEquals("Weather today?", answer.transcript)
        assertEquals("Sunny.", answer.text)
        assertTrue(observed.any { it is CaptureState.Uploading && it.transcript == null })
        assertTrue(observed.any { it is CaptureState.StreamingAnswer && it.transcript == null && it.partialText == "Sunny." })

        // Action-only result transitions smoothly to Confirmed
        val cap2 = "cap-confirmed"
        files.put("/tmp/$cap2.m4a", byteArrayOf(3, 4))
        server.enqueue(
            sseResponse(
                frame("stage", """{"stage":"analyzing","label":"Thinking…"}""") +
                    frame("transcript", """{"text":"Add milk"}""") +
                    frame("result", """{"capture_id":"srv-2","client_capture_id":"$cap2","transcript":"Add milk","actions":[{"domain":"tasks","op":"create","title":"Milk","external_id":"t1","detail":"Tasks"}],"display_summary":"Task added","display_subtitle":"Milk"}"""),
            ),
        )
        val confirmed = controller.submitRecording(cap2, "/tmp/$cap2.m4a") as CaptureState.Confirmed
        assertEquals("srv-2", confirmed.captureId)
        assertEquals("Task added", confirmed.displaySummary)
        assertEquals(cap2, confirmed.clientCaptureId)
        assertNull(dao.getById(cap2))
    }

    @Test
    fun approvalRequiredMidFlowTransitionsDirectlyToApprovalRequired() = runTest {
        val controller = newController(this)
        controller.initialize()
        val capId = "cap-appr"
        files.put("/tmp/$capId.m4a", byteArrayOf(5, 6))

        server.enqueue(
            sseResponse(
                frame("stage", """{"stage":"analyzing","label":"Thinking…"}""") +
                    frame("transcript", """{"text":"Delete dentist event"}""") +
                    frame(
                        "approval_required",
                        """{"error":"approval_required","display_summary":"Review action","capture_id":"cap-partial","approval":{"id":"appr-1","service":"calendar","tool":"delete_event","message":"Delete Dentist?","question":"Proceed?","allow_once":true}}""",
                    ),
            ),
        )

        val state = controller.submitRecording(capId, "/tmp/$capId.m4a") as CaptureState.ApprovalRequired
        assertEquals("appr-1", state.approval.id)
        assertEquals(capId, state.originalClientCaptureId)
        assertEquals(CaptureSyncStatus.APPROVAL_REQUIRED.name, dao.getById(capId)?.status)
        assertTrue(files.exists("/tmp/$capId.m4a"))
    }

    @Test
    fun midStreamDisconnectQueuesCaptureAndPreservesStillWorkingMessage() = runTest {
        val controller = newController(this)
        controller.initialize()

        // 1. Mid-stream disconnect (SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY)
        val capDisc = "cap-disconnect"
        val pathDisc = "/tmp/$capDisc.m4a"
        files.put(pathDisc, byteArrayOf(7, 8, 9))
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "text/event-stream; charset=utf-8")
                .setBody(
                    frame("stage", """{"stage":"analyzing","label":"Thinking…"}""") +
                        frame("transcript", """{"text":"Draft email"}""") +
                        frame("answer_delta", """{"text":"Partial draft"}"""),
                )
                .setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY),
        )

        val queued = controller.submitRecording(capDisc, pathDisc) as CaptureState.QueuedOffline
        assertEquals(capDisc, queued.clientCaptureId)
        assertEquals(1, enqueueCount)
        assertEquals(CaptureSyncStatus.QUEUED.name, dao.getById(capDisc)?.status)
        assertTrue(files.exists(pathDisc))

        // 2. 409 capture_in_progress maps to "Still working…" in QueuedOffline and Ready queueSyncError
        val capBusy = "cap-busy"
        val pathBusy = "/tmp/$capBusy.m4a"
        files.put(pathBusy, byteArrayOf(9, 8, 7))
        server.enqueue(
            MockResponse()
                .setResponseCode(409)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"error":"capture_in_progress","display_summary":"Still working..."}"""),
        )
        val busyQueued = controller.submitRecording(capBusy, pathBusy) as CaptureState.QueuedOffline
        assertEquals("Still working…", busyQueued.reason)
        assertEquals(2, enqueueCount)
        assertEquals(CaptureSyncStatus.QUEUED.name, dao.getById(capBusy)?.status)

        // Verify Ready retryQueuedCaptures also surfaces "Still working…"
        controller.cancelStreamingCapture()
        server.enqueue(
            MockResponse()
                .setResponseCode(409)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"error":"capture_in_progress","display_summary":"Still working..."}"""),
        )
        val readyAfterRetry = controller.retryQueuedCaptures() as CaptureState.Ready
        assertEquals("Still working…", readyAfterRetry.queueSyncError)
    }

    @Test
    fun interruptedApprovalSubmissionReconcilesWithoutInferringConsentAndRestoresPromptIfPending() = runTest {
        val controller = newController(this)
        controller.initialize()
        val capId = "cap-appr-int"
        val path = "/tmp/$capId.m4a"
        val originalBytes = byteArrayOf(42, 43, 44)
        files.put(path, originalBytes)

        // Initial capture returns approval_required
        server.enqueue(
            sseResponse(
                frame(
                    "approval_required",
                    """{"error":"approval_required","display_summary":"Approve delete","approval":{"id":"appr-99","service":"calendar","tool":"delete_event","message":"Delete Sync?","question":"Approve?","allow_once":true}}""",
                ),
            ),
        )
        assertTrue(controller.submitRecording(capId, path) is CaptureState.ApprovalRequired)

        // Approval submission disconnects mid-stream (EOF before terminal event)
        server.enqueue(
            sseResponse(
                frame("stage", """{"stage":"running_tool","label":"Checking Calendar…"}""") +
                    frame("answer_delta", """{"text":"Deleting"}"""),
            ),
        )
        val interrupted = controller.submitApprovalDecision("allow_once") as CaptureState.QueuedOffline
        assertEquals(capId, interrupted.clientCaptureId)
        assertEquals(1, enqueueCount)
        assertEquals(CaptureSyncStatus.APPROVAL_REQUIRED.name, dao.getById(capId)?.status)
        assertTrue(files.exists(path))

        // Relaunch reconciles with same capture ID and original audio, NO approval decision header -> restores prompt
        val relaunched = newController(this)
        server.enqueue(
            MockResponse()
                .setResponseCode(409)
                .setHeader("Content-Type", "application/json")
                .setBody(
                    """{"error":"approval_required","display_summary":"Approve delete","approval":{"id":"appr-99","service":"calendar","tool":"delete_event","message":"Delete Sync?","question":"Approve?","allow_once":true}}""",
                ),
        )
        val restored = relaunched.initialize(resumeInteractive = true) as CaptureState.ApprovalRequired
        assertEquals("appr-99", restored.approval.id)
        assertEquals(capId, restored.originalClientCaptureId)

        server.takeRequest() // initial
        val decisionReq = server.takeRequest()
        assertEquals("allow_once", decisionReq.getHeader("X-Approval-Decision"))
        assertEquals("appr-99", decisionReq.getHeader("X-Approval-Id"))

        val reconcileReq = server.takeRequest()
        assertNull("Reconcile must never infer consent", reconcileReq.getHeader("X-Approval-Decision"))
        assertNull(reconcileReq.getHeader("X-Approval-Id"))
        assertEquals(capId, reconcileReq.getHeader("Idempotency-Key"))
        assertTrue(reconcileReq.body.readUtf8().contains(capId))
    }

    @Test
    fun partialUnknownAuthAndFailureOutcomesReplaceProvisionalText() = runTest {
        val controller = newController(this)
        controller.initialize()

        // Partial write replaces StreamingAnswer
        val capPartial = "cap-partial"
        files.put("/tmp/$capPartial.m4a", byteArrayOf(1))
        server.enqueue(
            sseResponse(
                frame("transcript", """{"text":"Do two things"}""") +
                    frame("answer_delta", """{"text":"Provisional text"}""") +
                    frame("error", """{"status":429,"body":{"error":"ai_rate_limited","display_summary":"Some changes completed","capture_id":"srv-p","outcome":"partial","confirmed_action_count":1,"actions":[{"domain":"tasks","op":"create","title":"Done task","external_id":"t1","detail":"Tasks"}]}}"""),
            ),
        )
        val partial = controller.submitRecording(capPartial, "/tmp/$capPartial.m4a") as CaptureState.Confirmed
        assertEquals("partial", partial.outcome)
        assertEquals("Some changes completed", partial.displaySummary)
        assertEquals(1, partial.confirmedActionCount)

        // Unknown outcome replaces StreamingAnswer
        val capUnknown = "cap-unknown"
        files.put("/tmp/$capUnknown.m4a", byteArrayOf(2))
        server.enqueue(
            sseResponse(
                frame("transcript", """{"text":"Update event"}""") +
                    frame("answer_delta", """{"text":"Provisional unknown"}""") +
                    frame("error", """{"status":502,"body":{"error":"write_outcome_unknown","outcome":"unknown","capture_id":"srv-u","display_summary":"Check calendar before retrying"}}"""),
            ),
        )
        val unknown = controller.submitRecording(capUnknown, "/tmp/$capUnknown.m4a") as CaptureState.UnknownOutcome
        assertEquals("srv-u", unknown.captureId)
        assertEquals("Check calendar before retrying", unknown.displaySummary)
        assertEquals(CaptureSyncStatus.UNKNOWN_OUTCOME.name, dao.getById(capUnknown)?.status)

        // Authorization required replaces StreamingAnswer
        val capAuth = "cap-auth"
        files.put("/tmp/$capAuth.m4a", byteArrayOf(3))
        server.enqueue(
            sseResponse(
                frame("transcript", """{"text":"Check mail"}""") +
                    frame("answer_delta", """{"text":"Provisional auth"}""") +
                    frame("error", """{"status":403,"body":{"error":"connection_authorization_required","display_summary":"Reconnect Notion","connection_id":"conn_n","connection_name":"Notion"}}"""),
            ),
        )
        val reconnect = controller.submitRecording(capAuth, "/tmp/$capAuth.m4a") as CaptureState.ReconnectIntegration
        assertEquals("Notion", reconnect.providerName)
        assertEquals("conn_n", reconnect.connectionId)
        assertEquals(CaptureSyncStatus.PAUSED_GOOGLE_AUTH.name, dao.getById(capAuth)?.status)

        // Permanent failure clears provisional text
        controller.dismissReconnect()
        val capFail = "cap-fail"
        files.put("/tmp/$capFail.m4a", byteArrayOf(4))
        server.enqueue(
            sseResponse(
                frame("transcript", """{"text":"Temporary words"}""") +
                    frame("answer_delta", """{"text":"Provisional fail"}""") +
                    frame("error", """{"status":400,"body":{"error":"invalid_arguments","display_summary":"Bad request"}}"""),
            ),
        )
        val err = controller.submitRecording(capFail, "/tmp/$capFail.m4a") as CaptureState.Error
        assertEquals("Bad request", err.message)
        assertEquals(CaptureSyncStatus.FAILED_PERMANENT.name, dao.getById(capFail)?.status)
    }

    @Test
    fun suppressesStaleCallbacksAfterCancelLogoutRelinkAndNewCapture() = runBlocking {
        // 1. Cancel during StreamingAnswer
        withSseServer { port, runServer ->
            val streamApi = WorkerApiClient("http://127.0.0.1:$port")
            val streamQueue = CaptureQueueManager(store, dao, streamApi, files.reader, files.deleter)
            val controller = CaptureController(streamApi, store, streamQueue, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            controller.initialize()
            files.put("/tmp/cancel.m4a", byteArrayOf(1))
            val release = CountDownLatch(1)
            val serverThread = runServer { _, out ->
                sendSseHeaders(out)
                sendFrame(out, "transcript", """{"text":"Old question"}""")
                sendFrame(out, "answer_delta", """{"text":"Old chunk"}""")
                release.await(5, TimeUnit.SECONDS)
                sendFrame(out, "answer_delta", """{"text":" LATE"}""")
                sendFrame(out, "result", """{"capture_id":"srv-old","client_capture_id":"c-cancel","transcript":"Old","answer":"Old chunk LATE","actions":[],"display_summary":"Old","display_subtitle":""}""")
            }
            try {
                val job = async(Dispatchers.IO) { controller.submitRecording("c-cancel", "/tmp/cancel.m4a") }
                withTimeout(5_000) { controller.state.first { it is CaptureState.StreamingAnswer } }
                controller.cancelStreamingCapture()
                assertTrue(controller.state.value is CaptureState.Ready)
                release.countDown()
                withTimeout(5_000) { job.await() }
                assertTrue("Late events must not resurrect StreamingAnswer or Answer", controller.state.value is CaptureState.Ready)
            } finally {
                release.countDown()
                serverThread.join(2_000)
            }
        }

        // 2. Logout (markAuthRevoked) during StreamingAnswer
        withSseServer { port, runServer ->
            val streamApi = WorkerApiClient("http://127.0.0.1:$port")
            val streamQueue = CaptureQueueManager(store, dao, streamApi, files.reader, files.deleter)
            val controller = CaptureController(streamApi, store, streamQueue, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            controller.initialize()
            files.put("/tmp/logout.m4a", byteArrayOf(2))
            val release = CountDownLatch(1)
            val serverThread = runServer { _, out ->
                sendSseHeaders(out)
                sendFrame(out, "answer_delta", """{"text":"Sensitive"}""")
                release.await(5, TimeUnit.SECONDS)
                sendFrame(out, "result", """{"capture_id":"srv-lo","client_capture_id":"c-logout","transcript":"Hi","answer":"Sensitive final","actions":[],"display_summary":"Hi","display_subtitle":""}""")
            }
            try {
                val job = async(Dispatchers.IO) { controller.submitRecording("c-logout", "/tmp/logout.m4a") }
                withTimeout(5_000) { controller.state.first { it is CaptureState.StreamingAnswer } }
                store.markAuthRevoked()
                controller.requestRelink()
                release.countDown()
                withTimeout(5_000) { job.await() }
                assertTrue(controller.state.value is CaptureState.LinkRequired)
            } finally {
                release.countDown()
                serverThread.join(2_000)
            }
        }

        // 3. Relink to different account during StreamingAnswer
        withSseServer { port, runServer ->
            store.saveCredential(StoredDeviceCredential("tok_a", "user_a", "dev_a", "Watch", "now"))
            val streamApi = WorkerApiClient("http://127.0.0.1:$port")
            val streamQueue = CaptureQueueManager(store, dao, streamApi, files.reader, files.deleter)
            val controller = CaptureController(streamApi, store, streamQueue, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            controller.initialize()
            files.put("/tmp/relink.m4a", byteArrayOf(3))
            val release = CountDownLatch(1)
            val serverThread = runServer { _, out ->
                sendSseHeaders(out)
                sendFrame(out, "answer_delta", """{"text":"User A data"}""")
                release.await(5, TimeUnit.SECONDS)
                sendFrame(out, "result", """{"capture_id":"srv-a","client_capture_id":"c-relink","transcript":"A","answer":"User A secret","actions":[],"display_summary":"A","display_subtitle":""}""")
            }
            try {
                val job = async(Dispatchers.IO) { controller.submitRecording("c-relink", "/tmp/relink.m4a") }
                withTimeout(5_000) { controller.state.first { it is CaptureState.StreamingAnswer } }
                store.saveCredential(StoredDeviceCredential("tok_b", "user_b", "dev_b", "Watch B", "now"))
                controller.initialize()
                release.countDown()
                withTimeout(5_000) { job.await() }
                val current = controller.state.value as CaptureState.Ready
                assertEquals("user_b", current.userId)
            } finally {
                release.countDown()
                serverThread.join(2_000)
            }
        }

        // 4. Newer capture started while older stream is still running
        val socketCount = AtomicInteger(0)
        val serverSocket = ServerSocket(0, 2, InetAddress.getByName("127.0.0.1"))
        val releaseFirst = CountDownLatch(1)
        val serverThread = Thread {
            repeat(2) {
                serverSocket.accept().use { socket ->
                    val idx = socketCount.incrementAndGet()
                    drainHttpRequest(socket.getInputStream())
                    val out = socket.getOutputStream()
                    sendSseHeaders(out)
                    if (idx == 1) {
                        sendFrame(out, "transcript", """{"text":"First transcript"}""")
                        sendFrame(out, "answer_delta", """{"text":"First answer"}""")
                        releaseFirst.await(5, TimeUnit.SECONDS)
                        sendFrame(out, "result", """{"capture_id":"srv-1st","client_capture_id":"c-first","transcript":"First","answer":"First stale","actions":[],"display_summary":"First","display_subtitle":""}""")
                    } else {
                        sendFrame(out, "transcript", """{"text":"Second transcript"}""")
                        sendFrame(out, "answer_delta", """{"text":"Second answer"}""")
                        sendFrame(out, "result", """{"capture_id":"srv-2nd","client_capture_id":"c-second","transcript":"Second transcript","answer":"Second answer","actions":[],"display_summary":"Second","display_subtitle":""}""")
                    }
                }
            }
        }.apply { isDaemon = true; start() }

        try {
            val streamApi = WorkerApiClient("http://127.0.0.1:${serverSocket.localPort}")
            val streamQueue = CaptureQueueManager(store, dao, streamApi, files.reader, files.deleter)
            val controller = CaptureController(streamApi, store, streamQueue, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            controller.initialize()
            files.put("/tmp/first.m4a", byteArrayOf(1))
            files.put("/tmp/second.m4a", byteArrayOf(2))

            val firstJob = async(Dispatchers.IO) { controller.submitRecording("c-first", "/tmp/first.m4a") }
            withTimeout(5_000) {
                controller.state.first { it is CaptureState.StreamingAnswer && it.clientCaptureId == "c-first" }
            }

            // Start new capture -> clears provisional text immediately
            val secondState = controller.submitRecording("c-second", "/tmp/second.m4a") as CaptureState.Answer
            assertEquals("srv-2nd", secondState.captureId)
            assertEquals("Second answer", secondState.text)
            assertEquals("Second transcript", secondState.transcript)

            releaseFirst.countDown()
            withTimeout(5_000) { firstJob.await() }

            val afterLate = controller.state.value as CaptureState.Answer
            assertEquals("srv-2nd", afterLate.captureId)
            assertEquals("Second answer", afterLate.text)
        } finally {
            releaseFirst.countDown()
            serverThread.join(2_000)
            serverSocket.close()
        }
    }

    @Test
    fun captureInProgressMapsToStillWorkingEllipsis() {
        assertEquals("Still working…", formatQueueSyncError("Still working..."))
        assertEquals("Still working…", formatQueueSyncError("still working…"))
        assertEquals("Still working…", formatQueueSyncError("  STILL WORKING...  "))
    }

    @Test
    fun forwardsSourceCountOnStreamingCompletionAndClearsOnMissingInvalidOrStopped() = runTest {
        val controller = newController(this)
        controller.initialize()

        val cap1 = "cap-src-1"
        files.put("/tmp/$cap1.m4a", byteArrayOf(1, 2))
        server.enqueue(
            sseResponse(
                frame("stage", """{"stage":"generating","label":"Writing answer…"}""") +
                    frame("answer_delta", """{"text":"Sunny."}""") +
                    frame("result", """{"capture_id":"srv-src-1","client_capture_id":"$cap1","transcript":"Weather?","answer":"Sunny.","actions":[],"display_summary":"Sunny","display_subtitle":"","source_count":5,"memory_recall_count":2}"""),
            ),
        )
        val first = controller.submitRecording(cap1, "/tmp/$cap1.m4a") as CaptureState.Answer
        assertEquals(5, first.sourceCount)
        assertEquals(2, first.memoryRecallCount)

        // Follow-up missing source_count must not leak prior turn's sourceCount
        val cap2 = "cap-src-2"
        files.put("/tmp/$cap2.m4a", byteArrayOf(3, 4))
        server.enqueue(
            sseResponse(
                frame("answer_delta", """{"text":"Local answer."}""") +
                    frame("result", """{"capture_id":"srv-src-2","client_capture_id":"$cap2","transcript":"Follow up","answer":"Local answer.","actions":[],"display_summary":"Local","display_subtitle":""}"""),
            ),
        )
        val second = controller.submitRecording(cap2, "/tmp/$cap2.m4a") as CaptureState.Answer
        assertNull(second.sourceCount)
        assertNull(second.memoryRecallCount)

        // Out-of-bounds source_count on terminal SSE result yields null
        val cap3 = "cap-src-3"
        files.put("/tmp/$cap3.m4a", byteArrayOf(5, 6))
        server.enqueue(
            sseResponse(
                frame("result", """{"capture_id":"srv-src-3","client_capture_id":"$cap3","transcript":"Too many","answer":"Answer.","actions":[],"display_summary":"Answer","display_subtitle":"","source_count":51}"""),
            ),
        )
        val third = controller.submitRecording(cap3, "/tmp/$cap3.m4a") as CaptureState.Answer
        assertNull(third.sourceCount)

        // Stopped outcome with source_count yields null sourceCount even if answer text is present
        val cap4 = "cap-src-4"
        files.put("/tmp/$cap4.m4a", byteArrayOf(7, 8))
        server.enqueue(
            sseResponse(
                frame("result", """{"capture_id":"srv-src-4","client_capture_id":"$cap4","transcript":"Stop me","answer":"Partial","outcome":"stopped","actions":[],"display_summary":"Stopped","display_subtitle":"","source_count":4}"""),
            ),
        )
        val fourth = controller.submitRecording(cap4, "/tmp/$cap4.m4a") as CaptureState.Answer
        assertNull(fourth.sourceCount)
    }

    private fun sseResponse(body: String): MockResponse =
        MockResponse()
            .setResponseCode(200)
            .setHeader("Content-Type", "text/event-stream; charset=utf-8")
            .setBody(body)

    private fun frame(event: String, data: String): String =
        "event: $event\ndata: $data\n\n"

    private suspend fun withSseServer(
        block: suspend (port: Int, startServer: ((InputStream, OutputStream) -> Unit) -> Thread) -> Unit,
    ) {
        val socket = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        try {
            block(socket.localPort) { handler ->
                Thread {
                    runCatching {
                        socket.accept().use { client ->
                            drainHttpRequest(client.getInputStream())
                            handler(client.getInputStream(), client.getOutputStream())
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        } finally {
            withContext(Dispatchers.IO) { socket.close() }
        }
    }

    private fun sendSseHeaders(out: OutputStream) {
        val headers = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nConnection: close\r\n\r\n"
        out.write(headers.toByteArray(Charsets.UTF_8))
        out.flush()
    }

    private fun sendFrame(out: OutputStream, event: String, data: String) {
        out.write(frame(event, data).toByteArray(Charsets.UTF_8))
        out.flush()
    }

    private fun drainHttpRequest(input: InputStream) {
        val headerBytes = ByteArrayOutputStream()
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
