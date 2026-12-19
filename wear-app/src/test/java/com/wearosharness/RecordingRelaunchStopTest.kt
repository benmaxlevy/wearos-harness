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
import com.wearosharness.ui.isLauncherRelaunchIntent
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
    fun isLauncherRelaunchIntentFiltersActionAndHistoryFlag() {
        assertTrue(
            isLauncherRelaunchIntent(
                action = Intent.ACTION_MAIN,
                flags = 0,
            ),
        )
        // Matches Galaxy Watch One UI Watch PhoneWindowManager double-press intent (no CATEGORY_LAUNCHER)
        assertTrue(
            isLauncherRelaunchIntent(
                action = Intent.ACTION_MAIN,
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED,
            ),
        )
        assertFalse(
            isLauncherRelaunchIntent(
                action = Intent.ACTION_MAIN,
                flags = Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY,
            ),
        )
        assertFalse(
            isLauncherRelaunchIntent(
                action = Intent.ACTION_MAIN,
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY,
            ),
        )
        assertFalse(
            isLauncherRelaunchIntent(
                action = Intent.ACTION_VIEW,
                flags = 0,
            ),
        )
        assertFalse(
            isLauncherRelaunchIntent(
                action = null,
                flags = 0,
            ),
        )
    }
}
