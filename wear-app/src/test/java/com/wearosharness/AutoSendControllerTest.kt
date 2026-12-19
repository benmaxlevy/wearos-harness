package com.wearosharness

import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.CaptureQueueManager
import com.wearosharness.network.WorkerApiClient
import com.wearosharness.testutil.InMemoryAudioFiles
import com.wearosharness.testutil.InMemoryDeviceCredentialStore
import com.wearosharness.testutil.InMemoryPendingCaptureDao
import com.wearosharness.ui.CaptureController
import com.wearosharness.ui.CaptureState
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class AutoSendControllerTest {

    private fun createController(
        scope: TestScope,
        ids: Iterator<String>,
    ): CaptureController {
        val api = WorkerApiClient("https://example.invalid")
        val store = InMemoryDeviceCredentialStore().apply {
            saveCredential(StoredDeviceCredential("token", "user", "device", "Watch", "now"))
        }
        val files = InMemoryAudioFiles()
        val queue = CaptureQueueManager(
            store,
            InMemoryPendingCaptureDao(),
            api,
            readAudioBytes = files.reader,
            deleteAudioFile = files.deleter,
        )
        return CaptureController(
            apiClient = api,
            credentialStore = store,
            queueManager = queue,
            scope = scope,
            uuidProvider = { ids.next() },
            readAudioBytes = files.reader,
            deleteAudioFile = files.deleter,
        )
    }

    @Test
    fun beginRecordingDefaultsToNotCalibratingAndSupportsExplicitCalibrating() = runTest {
        val controller = createController(this, listOf("cap-1", "cap-2").iterator())
        controller.initialize()

        val defaultRec = controller.beginRecording()!!
        assertFalse(defaultRec.isCalibrating)
        assertEquals(0f, defaultRec.sendProgress, 0f)
        assertEquals(0f, defaultRec.cancelProgress, 0f)

        controller.cancelRecording()

        val calibratingRec = controller.beginRecording(isCalibrating = true)!!
        assertTrue(calibratingRec.isCalibrating)
        assertEquals(0f, calibratingRec.sendProgress, 0f)
        assertEquals(0f, calibratingRec.cancelProgress, 0f)
    }

    @Test
    fun updateRecordingAutoSendUpdatesMatchingIdPreservesElapsedClampsAndSkipsNoOps() = runTest {
        val controller = createController(this, listOf("cap-1").iterator())
        controller.initialize()
        val rec = controller.beginRecording(isCalibrating = true)!!
        controller.updateRecordingElapsed(3)

        controller.updateRecordingAutoSend(
            clientCaptureId = rec.clientCaptureId,
            isCalibrating = false,
            sendProgress = 1.4f,
            cancelProgress = -0.2f,
        )

        val updated = controller.state.value as CaptureState.Recording
        assertFalse(updated.isCalibrating)
        assertEquals(3, updated.elapsedSeconds)
        assertEquals(1f, updated.sendProgress, 0f)
        assertEquals(0f, updated.cancelProgress, 0f)

        // Unchanged clamped values must not replace the state instance.
        controller.updateRecordingAutoSend(
            clientCaptureId = rec.clientCaptureId,
            isCalibrating = false,
            sendProgress = 1f,
            cancelProgress = 0f,
        )
        assertSame(updated, controller.state.value)

        controller.updateRecordingAutoSend(
            clientCaptureId = rec.clientCaptureId,
            isCalibrating = false,
            sendProgress = 0f,
            cancelProgress = 0.65f,
        )

        val cancelUpdated = controller.state.value as CaptureState.Recording
        assertEquals(3, cancelUpdated.elapsedSeconds)
        assertEquals(0f, cancelUpdated.sendProgress, 0f)
        assertEquals(0.65f, cancelUpdated.cancelProgress, 0f)
    }

    @Test
    fun updateRecordingAutoSendIgnoresMismatchedIdAndNonRecordingState() = runTest {
        val controller = createController(this, listOf("cap-1", "cap-2").iterator())
        controller.initialize()
        controller.beginRecording(isCalibrating = true)!!
        controller.cancelRecording()

        // Non-recording state: should stay Ready.
        controller.updateRecordingAutoSend(
            clientCaptureId = "cap-1",
            isCalibrating = false,
            sendProgress = 0.5f,
            cancelProgress = 0f,
        )
        assertTrue(controller.state.value is CaptureState.Ready)

        // New recording: stale ID from cap-1 must not mutate cap-2.
        val second = controller.beginRecording(isCalibrating = true)!!
        controller.updateRecordingAutoSend(
            clientCaptureId = "cap-1",
            isCalibrating = false,
            sendProgress = 0.9f,
            cancelProgress = 0.9f,
        )
        val current = controller.state.value as CaptureState.Recording
        assertEquals(second.clientCaptureId, current.clientCaptureId)
        assertTrue(current.isCalibrating)
        assertEquals(0f, current.sendProgress, 0f)
        assertEquals(0f, current.cancelProgress, 0f)
    }
}
