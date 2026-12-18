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

    @Test fun mixedAnswerUndoSearchEdgeCasesAndPendingCount() = runTest {
        val server = MockWebServer(); server.start()
        try {
            val api = WorkerApiClient(server.url("/").toString())
            val store = InMemoryDeviceCredentialStore(StoredDeviceCredential("token", "user", "device", "Watch", "now"))
            val dao = InMemoryPendingCaptureDao()
            val files = InMemoryAudioFiles()
            val queue = CaptureQueueManager(store, dao, api, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            var id = 0
            var online = false
            val controller = CaptureController(
                api, store, queue, this,
                uuidProvider = { "cap_u${++id}" },
                isOnlineProvider = { online },
                readAudioBytes = files.reader,
                deleteAudioFile = files.deleter,
            )
            controller.initialize()

            // Enqueue 1 offline capture so pendingCount == 1
            val offlineRec = controller.beginRecording()!!; files.put("off")
            assertTrue(controller.submitRecording(offlineRec.clientCaptureId, "off") is CaptureState.QueuedOffline)
            controller.cancelRecording()
            assertEquals(1, (controller.state.value as CaptureState.Ready).pendingCount)

            // Dismissing history preserves pendingCount == 1
            server.enqueue(MockResponse().setBody("""{"conversations":[],"next_cursor":null}"""))
            controller.openHistory()
            val emptyList = controller.state.value as CaptureState.HistoryList
            assertTrue(emptyList.conversations.isEmpty()); assertNull(emptyList.nextCursor)
            controller.dismissHistory()
            assertEquals(1, (controller.state.value as CaptureState.Ready).pendingCount)

            // Go online: mixed answer + action -> Undo keeps answer visible with canUndo=false & "Undone"
            online = true
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap_mix","transcript":"Schedule & answer","answer":"Two meetings.","search_used":true,"search_source_count":0,"actions":[{"domain":"tasks","op":"create","title":"Call John","external_id":"t1","detail":"Tomorrow"}],"display_summary":"Reminder added","display_subtitle":"Tasks"}"""))
            val mixRec = controller.beginRecording()!!; files.put("mix")
            val mixed = controller.submitRecording(mixRec.clientCaptureId, "mix") as CaptureState.Answer
            assertTrue(mixed.searchUsed); assertNull(mixed.searchSourceCount)
            assertTrue(mixed.canUndo); assertEquals("Reminder added", mixed.actionSummary)

            server.enqueue(MockResponse().setBody("""{"capture_id":"cap_mix","undone":true,"reverted_count":1}"""))
            val undone = controller.submitUndo("cap_mix") as CaptureState.Answer
            assertFalse(undone.canUndo); assertEquals("Undone", undone.actionSummary)
            assertEquals("Two meetings.", undone.text)

            // Follow-up without count omits count while keeping searchUsed = true; cancel preserves undone state
            controller.beginRecording(); controller.cancelRecording()
            assertEquals(undone, controller.state.value)

            server.enqueue(MockResponse().setBody("""{"capture_id":"cap_fu1","answer":"Free after 2.","search_used":true}"""))
            val fu1 = controller.beginRecording()!!; files.put("fu1")
            val fu1Ans = controller.submitRecording(fu1.clientCaptureId, "fu1") as CaptureState.Answer
            assertTrue(fu1Ans.searchUsed); assertNull(fu1Ans.searchSourceCount)

            // Action-only capture after dismissing answer -> Confirmed -> Undone
            controller.dismissAnswer()
            assertTrue(controller.state.value is CaptureState.Ready)
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap_act","transcript":"Buy milk","actions":[{"domain":"tasks","op":"create","title":"Buy milk","external_id":"t2","detail":"Tasks"}],"display_summary":"Task added","display_subtitle":"Buy milk"}"""))
            val actRec = controller.beginRecording()!!; files.put("act")
            assertFalse(actRec.isFollowUp)
            assertTrue(controller.submitRecording(actRec.clientCaptureId, "act") is CaptureState.Confirmed)
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap_act","undone":true,"reverted_count":1}"""))
            assertTrue(controller.submitUndo("cap_act") is CaptureState.Undone)

            // Verify request chain: history list, mix (no prev), fu1 (prev=mix), act (no prev)
            assertEquals("/v1/conversations?limit=20", server.takeRequest().path)
            val mixReq = server.takeRequest().body.readUtf8()
            assertFalse(mixReq.contains("previous_client_capture_id"))
            server.takeRequest() // DELETE cap_mix
            val fu1Req = server.takeRequest().body.readUtf8()
            assertTrue(fu1Req.contains("previous_client_capture_id"))
            assertTrue(fu1Req.contains(mixRec.clientCaptureId))
            val actReq = server.takeRequest().body.readUtf8()
            assertFalse(actReq.contains("previous_client_capture_id"))
        } finally { server.shutdown() }
    }
}
