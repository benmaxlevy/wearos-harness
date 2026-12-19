package com.wearosharness

import android.content.Intent
import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.CaptureQueueManager
import com.wearosharness.network.WorkerApiClient
import com.wearosharness.testutil.InMemoryAudioFiles
import com.wearosharness.testutil.InMemoryDeviceCredentialStore
import com.wearosharness.testutil.InMemoryPendingCaptureDao
import com.wearosharness.ui.CaptureController
import com.wearosharness.ui.CaptureState
import com.wearosharness.ui.isHomeButtonLaunchIntent
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class RecordingRelaunchStopTest {

    @Test
    fun shouldStopRecordingOnRelaunchRespectsDebounceAndState() = runTest {
        var nowMs = 1_000L
        val server = MockWebServer()
        val requestStarted = CountDownLatch(1)
        val allowResponse = CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requestStarted.countDown()
                allowResponse.await(5, TimeUnit.SECONDS)
                return MockResponse().setBody("""{"capture_id":"cap1","answer":"Done"}""")
            }
        }
        server.start()
        try {
            val api = WorkerApiClient(server.url("/").toString())
            val store = InMemoryDeviceCredentialStore()
            val files = InMemoryAudioFiles()
            val queue = CaptureQueueManager(
                store,
                InMemoryPendingCaptureDao(),
                api,
                readAudioBytes = files.reader,
                deleteAudioFile = files.deleter,
            )
            val controller = CaptureController(
                apiClient = api,
                credentialStore = store,
                queueManager = queue,
                scope = this,
                uuidProvider = { "cap-id-1" },
                readAudioBytes = files.reader,
                deleteAudioFile = files.deleter,
                monotonicMillisProvider = { nowMs },
            )

            // LinkRequired state
            controller.initialize()
            assertTrue(controller.state.value is CaptureState.LinkRequired)
            assertFalse(controller.shouldStopRecordingOnRelaunch())

            // Ready state
            store.saveCredential(StoredDeviceCredential("token", "user", "device", "Watch", "now"))
            controller.initialize()
            assertTrue(controller.state.value is CaptureState.Ready)
            assertFalse(controller.shouldStopRecordingOnRelaunch())

            // Recording: 0 ms elapsed
            val rec1 = controller.beginRecording()!!
            assertFalse(controller.shouldStopRecordingOnRelaunch())

            // Recording: just before debounce (699 ms)
            nowMs += CaptureController.RELAUNCH_STOP_DEBOUNCE_MS - 1
            assertFalse(controller.shouldStopRecordingOnRelaunch())

            // Recording: at debounce boundary (700 ms)
            nowMs += 1
            assertTrue(controller.shouldStopRecordingOnRelaunch())

            // Recording: well after debounce (1500 ms)
            nowMs += 800
            assertTrue(controller.shouldStopRecordingOnRelaunch())

            // After cancelRecording()
            controller.cancelRecording()
            assertTrue(controller.state.value is CaptureState.Ready)
            nowMs += 5_000
            assertFalse(controller.shouldStopRecordingOnRelaunch())

            // Uploading and Answer states
            val rec2 = controller.beginRecording()!!
            files.put("a")
            nowMs += CaptureController.RELAUNCH_STOP_DEBOUNCE_MS + 100
            assertTrue(controller.shouldStopRecordingOnRelaunch())

            val submitJob = async(Dispatchers.IO) {
                controller.submitRecording(rec2.clientCaptureId, "a")
            }
            withContext(Dispatchers.IO) {
                assertTrue(requestStarted.await(5, TimeUnit.SECONDS))
            }
            withTimeout(5_000) {
                controller.state.first { it is CaptureState.Uploading }
            }
            assertFalse(controller.shouldStopRecordingOnRelaunch())

            allowResponse.countDown()
            val finalState = submitJob.await()
            assertTrue(finalState is CaptureState.Answer)
            assertFalse(controller.shouldStopRecordingOnRelaunch())

            // Keep rec1 referenced cleanly
            assertTrue(rec1.clientCaptureId.isNotEmpty())
        } finally {
            allowResponse.countDown()
            server.shutdown()
        }
    }

    @Test
    fun isHomeButtonLaunchIntentDistinguishesAppDrawerFromHomeGesture() {
        // Galaxy Watch One UI Watch PhoneWindowManager double-press intent (no CATEGORY_LAUNCHER)
        assertTrue(
            isHomeButtonLaunchIntent(
                action = Intent.ACTION_MAIN,
                categories = null,
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED,
            ),
        )
        assertTrue(
            isHomeButtonLaunchIntent(
                action = Intent.ACTION_MAIN,
                categories = emptySet(),
                flags = 0,
            ),
        )
        // Galaxy Watch app drawer launch (includes CATEGORY_LAUNCHER)
        assertFalse(
            isHomeButtonLaunchIntent(
                action = Intent.ACTION_MAIN,
                categories = setOf(Intent.CATEGORY_LAUNCHER),
                flags = Intent.FLAG_ACTIVITY_NEW_TASK,
            ),
        )
        // Standard Android launcher icon tap (CATEGORY_LAUNCHER + RESET_TASK_IF_NEEDED)
        assertFalse(
            isHomeButtonLaunchIntent(
                action = Intent.ACTION_MAIN,
                categories = setOf(Intent.CATEGORY_LAUNCHER),
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED,
            ),
        )
        // Recents / history relaunch
        assertFalse(
            isHomeButtonLaunchIntent(
                action = Intent.ACTION_MAIN,
                categories = null,
                flags = Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY,
            ),
        )
        assertFalse(
            isHomeButtonLaunchIntent(
                action = Intent.ACTION_MAIN,
                categories = null,
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY,
            ),
        )
        // Non-MAIN and null actions (e.g., VIEW or explicit am start -n)
        assertFalse(
            isHomeButtonLaunchIntent(
                action = Intent.ACTION_VIEW,
                categories = null,
                flags = 0,
            ),
        )
        assertFalse(
            isHomeButtonLaunchIntent(
                action = null,
                categories = null,
                flags = Intent.FLAG_ACTIVITY_NEW_TASK,
            ),
        )
    }

    @Test
    fun homeLaunchStartsFreshRecordingFromHistoryAndAnswerStates() = runTest {
        val server = MockWebServer()
        val requestCount = java.util.concurrent.atomic.AtomicInteger(0)
        val requestStarted = CountDownLatch(1)
        val allowResponse = CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requestCount.incrementAndGet()
                return when {
                    request.path?.startsWith("/v1/conversations") == true ->
                        MockResponse().setBody("""{"conversations":[],"next_cursor":null}""")
                    else -> {
                        requestStarted.countDown()
                        allowResponse.await(5, TimeUnit.SECONDS)
                        MockResponse().setBody("""{"capture_id":"cap1","answer":"Done"}""")
                    }
                }
            }
        }
        server.start()
        try {
            val api = WorkerApiClient(server.url("/").toString())
            val store = InMemoryDeviceCredentialStore()
            val files = InMemoryAudioFiles()
            val dao = InMemoryPendingCaptureDao()
            val queue = CaptureQueueManager(
                store,
                dao,
                api,
                readAudioBytes = files.reader,
                deleteAudioFile = files.deleter,
            )
            val controller = CaptureController(
                apiClient = api,
                credentialStore = store,
                queueManager = queue,
                scope = this,
                uuidProvider = { "cap-fresh-${requestCount.get()}" },
                readAudioBytes = files.reader,
                deleteAudioFile = files.deleter,
            )

            // LinkRequired -> cannot start recording
            controller.initialize()
            assertFalse(controller.shouldStartRecordingOnHomeLaunch())

            // Ready -> can start recording
            store.saveCredential(StoredDeviceCredential("token", "user", "device", "Watch", "now"))
            controller.initialize()
            assertTrue(controller.state.value is CaptureState.Ready)
            assertTrue(controller.shouldStartRecordingOnHomeLaunch())

            // HistoryList -> can start fresh recording
            controller.openHistory()
            assertTrue(controller.state.value is CaptureState.HistoryList)
            assertTrue(controller.shouldStartRecordingOnHomeLaunch())
            val fromHistory = controller.beginRecording(fresh = true)!!
            assertFalse(fromHistory.isFollowUp)
            assertFalse(controller.shouldStartRecordingOnHomeLaunch())
            controller.cancelRecording()
            assertTrue(controller.state.value is CaptureState.Ready)

            // Uploading -> must NOT start recording; Answer -> starts fresh (non-follow-up) recording
            val rec = controller.beginRecording(fresh = true)!!
            files.put("a")
            val submitJob = async(Dispatchers.IO) {
                controller.submitRecording(rec.clientCaptureId, "a")
            }
            withContext(Dispatchers.IO) {
                assertTrue(requestStarted.await(5, TimeUnit.SECONDS))
            }
            withTimeout(5_000) {
                controller.state.first { it is CaptureState.Uploading }
            }
            assertFalse(controller.shouldStartRecordingOnHomeLaunch())

            allowResponse.countDown()
            assertTrue(submitJob.await() is CaptureState.Answer)
            assertTrue(controller.shouldStartRecordingOnHomeLaunch())

            val freshAfterAnswer = controller.beginRecording(fresh = true)!!
            assertFalse(freshAfterAnswer.isFollowUp)
            controller.cancelRecording()
            assertTrue(controller.state.value is CaptureState.Ready)

            // Cold start with resumeInteractive = false skips paused-auth reconnect prompt
            files.put("paused.m4a")
            dao.upsert(
                com.wearosharness.data.PendingCaptureEntity(
                    clientCaptureId = "paused-1",
                    audioFilePath = "paused.m4a",
                    mimeType = "audio/mp4",
                    recordedAtIso = "now",
                    timezone = "UTC",
                    ownerUserId = "user",
                    status = com.wearosharness.data.CaptureSyncStatus.PAUSED_GOOGLE_AUTH.name,
                    lastError = "Reconnect",
                    createdAtEpochMs = 1L,
                    connectionId = "conn-1",
                    connectionName = "Calendar",
                ),
            )
            val initHome = controller.initialize(resumeInteractive = false)
            assertTrue(initHome is CaptureState.Ready)
            assertTrue((initHome as CaptureState.Ready).pausedAuthCount == 1)

            // Normal open (resumeInteractive = true) still surfaces paused-auth reconnect
            val initNormal = controller.initialize(resumeInteractive = true)
            assertTrue(initNormal is CaptureState.ReconnectIntegration)
        } finally {
            allowResponse.countDown()
            server.shutdown()
        }
    }
}
