package com.wearosharness

import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.CaptureQueueManager
import com.wearosharness.network.WorkerApiClient
import com.wearosharness.testutil.*
import com.wearosharness.ui.*
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

class AnswerFlowTest {
    @Test fun answerFollowUpAndCancellation() = runTest {
        val server = MockWebServer(); server.start()
        try {
            val api = WorkerApiClient(server.url("/").toString())
            val store = InMemoryDeviceCredentialStore(StoredDeviceCredential("token", "user", "device", "Watch", "now"))
            val files = InMemoryAudioFiles()
            val queue = CaptureQueueManager(store, InMemoryPendingCaptureDao(), api, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            var id = 0
            val controller = CaptureController(api, store, queue, this, uuidProvider = { "id${++id}" }, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            controller.initialize()
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap1","answer":"Hello","search_used":true,"search_source_count":2,"conversation_id":"thread"}"""))
            val first = controller.beginRecording()!!; files.put("a")
            val answer = controller.submitRecording(first.clientCaptureId, "a") as CaptureState.Answer
            assertEquals("Hello", answer.text); assertTrue(answer.searchUsed); assertEquals(2, answer.searchSourceCount); assertEquals("thread", answer.conversationId)
            controller.beginRecording(); controller.cancelRecording()
            assertEquals(answer, controller.state.value)
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap2","answer":"Next","search_source_count":9}"""))
            val next = controller.beginRecording()!!; files.put("b")
            val second = controller.submitRecording(next.clientCaptureId, "b") as CaptureState.Answer
            assertFalse(second.searchUsed); assertNull(second.searchSourceCount)
            server.takeRequest()
            assertTrue(server.takeRequest().body.readUtf8().contains("previous_client_capture_id"))
            server.enqueue(MockResponse().setResponseCode(403).setBody("""{"error":"google_authorization_required"}"""))
            val third = controller.beginRecording()!!; files.put("c")
            assertTrue(controller.submitRecording(third.clientCaptureId, "c") is CaptureState.ReconnectGoogle)
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap3","answer":"Recovered"}"""))
            val recovered = controller.retryAfterGoogleReconnect() as CaptureState.Answer
            assertEquals("Recovered", recovered.text)
            val original = server.takeRequest().body.readUtf8()
            val retried = server.takeRequest().body.readUtf8()
            assertTrue(original.contains(next.clientCaptureId)); assertTrue(retried.contains(next.clientCaptureId))
            controller.dismissAnswer(); assertTrue(controller.state.value is CaptureState.Ready)
        } finally { server.shutdown() }
    }
}
