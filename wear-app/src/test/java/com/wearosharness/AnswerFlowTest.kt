package com.wearosharness

import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.CaptureQueueManager
import com.wearosharness.network.WorkerApiClient
import com.wearosharness.testutil.*
import com.wearosharness.ui.*
import kotlinx.coroutines.flow.first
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
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap1","answer":"Hello","search_used":true,"search_source_count":2,"memory_recall_count":3,"conversation_id":"thread"}"""))
            val first = controller.beginRecording()!!; files.put("a")
            val answer = controller.submitRecording(first.clientCaptureId, "a") as CaptureState.Answer
            assertEquals("Hello", answer.text); assertTrue(answer.searchUsed); assertEquals(2, answer.searchSourceCount); assertEquals(3, answer.memoryRecallCount); assertEquals("thread", answer.conversationId)
            controller.beginRecording(); controller.cancelRecording()
            assertEquals(answer, controller.state.value)
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap2","answer":"Next","search_source_count":9,"memory_recall_count":0}"""))
            val next = controller.beginRecording()!!; files.put("b")
            val second = controller.submitRecording(next.clientCaptureId, "b") as CaptureState.Answer
            assertFalse(second.searchUsed); assertNull(second.searchSourceCount); assertNull(second.memoryRecallCount)
            server.takeRequest()
            assertTrue(server.takeRequest().body.readUtf8().contains("previous_client_capture_id"))
            server.enqueue(MockResponse().setResponseCode(403).setBody("""{"error":"google_authorization_required"}"""))
            val third = controller.beginRecording()!!; files.put("c")
            assertTrue(controller.submitRecording(third.clientCaptureId, "c") is CaptureState.ReconnectIntegration)
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap3","answer":"Recovered","memory_recall_count":1}"""))
            val recovered = controller.retryAfterGoogleReconnect() as CaptureState.Answer
            assertEquals("Recovered", recovered.text); assertEquals(1, recovered.memoryRecallCount)
            val original = server.takeRequest().body.readUtf8()
            val retried = server.takeRequest().body.readUtf8()
            assertTrue(original.contains(next.clientCaptureId)); assertTrue(retried.contains(next.clientCaptureId))
            controller.dismissAnswer(); assertTrue(controller.state.value is CaptureState.Ready)
        } finally { server.shutdown() }
    }

    @Test fun mixedAnswerSearchEdgeCasesPendingCountAndReplyFromConfirmed() = runTest {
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

            // Go online: mixed answer + action shows both and allows follow-up
            online = true
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap_mix","transcript":"Schedule & answer","answer":"Two meetings.","search_used":true,"search_source_count":0,"actions":[{"domain":"tasks","op":"create","title":"Call John","external_id":"t1","detail":"Tomorrow"}],"display_summary":"Reminder added","display_subtitle":"Tasks"}"""))
            val mixRec = controller.beginRecording()!!; files.put("mix")
            val mixed = controller.submitRecording(mixRec.clientCaptureId, "mix") as CaptureState.Answer
            assertTrue(mixed.searchUsed); assertNull(mixed.searchSourceCount)
            assertEquals("Reminder added", mixed.actionSummary)
            assertEquals("Two meetings.", mixed.text)

            // Follow-up without count omits count while keeping searchUsed = true
            controller.beginRecording(); controller.cancelRecording()
            assertEquals(mixed, controller.state.value)

            server.enqueue(MockResponse().setBody("""{"capture_id":"cap_fu1","answer":"Free after 2.","search_used":true}"""))
            val fu1 = controller.beginRecording()!!; files.put("fu1")
            val fu1Ans = controller.submitRecording(fu1.clientCaptureId, "fu1") as CaptureState.Answer
            assertTrue(fu1Ans.searchUsed); assertNull(fu1Ans.searchSourceCount)

            // Action-only capture after dismissing answer -> Confirmed carries clientCaptureId and supports Reply
            controller.dismissAnswer()
            assertTrue(controller.state.value is CaptureState.Ready)
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap_act","transcript":"Remember Avery likes tea","actions":[{"domain":"memory","op":"create","title":"Avery likes tea","external_id":"m2","detail":""}],"display_summary":"Memory saved","display_subtitle":"Avery likes tea"}"""))
            val actRec = controller.beginRecording()!!; files.put("act")
            assertFalse(actRec.isFollowUp)
            val confirmed = controller.submitRecording(actRec.clientCaptureId, "act") as CaptureState.Confirmed
            assertEquals(actRec.clientCaptureId, confirmed.clientCaptureId)

            // Cancelling a Reply recording restores Confirmed; speaking "undo that" sends previous_client_capture_id
            val cancelledReply = controller.beginRecording()!!
            assertTrue(cancelledReply.isFollowUp)
            controller.cancelRecording()
            assertEquals(confirmed, controller.state.value)

            val replyRec = controller.beginRecording()!!; files.put("reply")
            assertTrue(replyRec.isFollowUp)
            server.enqueue(MockResponse().setResponseCode(409).setBody("""{"error":"approval_required","display_summary":"Confirm","approval":{"id":"appr-reply","service":"tasks","tool":"delete_task","message":"Delete Buy milk?","question":"Approve?","allow_once":true}}"""))
            val replyApproval = controller.submitRecording(replyRec.clientCaptureId, "reply") as CaptureState.ApprovalRequired
            assertEquals(actRec.clientCaptureId, replyApproval.previousClientCaptureId)
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap_reply","answer":"Removed Buy milk.","actions":[]}"""))
            val replyAnswer = controller.submitApprovalDecision("allow_once") as CaptureState.Answer
            assertEquals("Removed Buy milk.", replyAnswer.text)

            // Verify request chain: history list, mix (no prev), fu1 (prev=mix), act (no prev), reply (prev=act), replay (prev=act)
            assertEquals("/v1/conversations?limit=20", server.takeRequest().path)
            val mixReq = server.takeRequest().body.readUtf8()
            assertFalse(mixReq.contains("previous_client_capture_id"))
            val fu1Req = server.takeRequest().body.readUtf8()
            assertTrue(fu1Req.contains("previous_client_capture_id"))
            assertTrue(fu1Req.contains(mixRec.clientCaptureId))
            val actReq = server.takeRequest().body.readUtf8()
            assertFalse(actReq.contains("previous_client_capture_id"))
            val replyReq = server.takeRequest().body.readUtf8()
            assertTrue(replyReq.contains("previous_client_capture_id"))
            assertTrue(replyReq.contains(actRec.clientCaptureId))
            val replayReq = server.takeRequest()
            assertEquals("allow_once", replayReq.getHeader("X-Approval-Decision"))
            assertTrue(replayReq.body.readUtf8().contains(actRec.clientCaptureId))
        } finally { server.shutdown() }
    }

    @Test fun replyFromConfirmedHandlesReconnectRelinkAuthAndEarlyExitClearing() = runTest {
        val server = MockWebServer(); server.start()
        try {
            val api = WorkerApiClient(server.url("/").toString())
            val store = InMemoryDeviceCredentialStore(StoredDeviceCredential("token", "user", "device", "Watch", "now"))
            val files = InMemoryAudioFiles()
            val queue = CaptureQueueManager(store, InMemoryPendingCaptureDao(), api, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            var id = 0
            var online = true
            val controller = CaptureController(
                api, store, queue, this,
                uuidProvider = { "conf_${++id}" },
                isOnlineProvider = { online },
                readAudioBytes = files.reader,
                deleteAudioFile = files.deleter,
            )
            controller.initialize()

            // 1. Confirmed -> Reply -> GoogleAuthRequired -> retryAfterGoogleReconnect preserves previous_client_capture_id
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap_c1","client_capture_id":"server_override_id","transcript":"Add task","actions":[{"domain":"tasks","op":"create","title":"Dentist","external_id":"t1","detail":"Tasks"}],"display_summary":"Task added","display_subtitle":"Dentist"}"""))
            val firstRec = controller.beginRecording()!!; files.put("c1")
            val firstConfirmed = controller.submitRecording(firstRec.clientCaptureId, "c1") as CaptureState.Confirmed
            assertEquals(firstRec.clientCaptureId, firstConfirmed.clientCaptureId)

            val reconnReply = controller.beginRecording()!!; files.put("r1")
            assertTrue(reconnReply.isFollowUp)
            server.enqueue(MockResponse().setResponseCode(403).setBody("""{"error":"google_authorization_required","display_summary":"Reconnect Google"}"""))
            assertTrue(controller.submitRecording(reconnReply.clientCaptureId, "r1") is CaptureState.ReconnectIntegration)
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap_c2","transcript":"Undo that","actions":[],"display_summary":"Task removed","display_subtitle":"Dentist"}"""))
            val secondConfirmed = controller.retryAfterGoogleReconnect() as CaptureState.Confirmed
            assertEquals(reconnReply.clientCaptureId, secondConfirmed.clientCaptureId)
            server.takeRequest()
            assertTrue(server.takeRequest().body.readUtf8().contains(firstRec.clientCaptureId))
            assertTrue(server.takeRequest().body.readUtf8().contains(firstRec.clientCaptureId))

            // 2. Confirmed -> Reply -> QueuedOffline -> cancelRecording returns to Ready (does not resurrect Confirmed)
            online = false
            val offlineReply = controller.beginRecording()!!; files.put("off_r")
            assertTrue(offlineReply.isFollowUp)
            assertTrue(controller.submitRecording(offlineReply.clientCaptureId, "off_r") is CaptureState.QueuedOffline)
            controller.cancelRecording()
            assertTrue(controller.state.value is CaptureState.Ready)

            // 3. Confirmed -> Reply -> empty audio -> cancelRecording returns to Ready (does not resurrect Confirmed)
            online = true
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap_c3","transcript":"Add note","actions":[],"display_summary":"Added","display_subtitle":"Note"}"""))
            val rec3 = controller.beginRecording()!!; files.put("c3")
            assertTrue(controller.submitRecording(rec3.clientCaptureId, "c3") is CaptureState.Confirmed)
            val emptyReply = controller.beginRecording()!!
            assertTrue(emptyReply.isFollowUp)
            assertTrue(controller.submitRecording(emptyReply.clientCaptureId, "missing_audio") is CaptureState.Error)
            controller.cancelRecording()
            assertTrue(controller.state.value is CaptureState.Ready)

            // 4. Confirmed -> Reply -> 401 UnauthorizedDevice clears previousConfirmed
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap_c4","transcript":"Add event","actions":[],"display_summary":"Added","display_subtitle":"Event"}"""))
            val rec4 = controller.beginRecording()!!; files.put("c4")
            assertTrue(controller.submitRecording(rec4.clientCaptureId, "c4") is CaptureState.Confirmed)
            val unauthReply = controller.beginRecording()!!; files.put("u4")
            server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"unauthorized","display_summary":"Unauthorized"}"""))
            assertTrue(controller.submitRecording(unauthReply.clientCaptureId, "u4") is CaptureState.LinkRequired)
            store.saveCredential(StoredDeviceCredential("token2", "user", "device", "Watch", "now"))
            controller.initialize()
            val after401 = controller.beginRecording()!!
            assertFalse(after401.isFollowUp)
            controller.cancelRecording()
            assertTrue(controller.state.value is CaptureState.Ready)

            // 5. Confirmed -> requestRelink clears previousConfirmed so next recording is fresh
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap_c5","transcript":"Add event","actions":[],"display_summary":"Added","display_subtitle":"Event"}"""))
            val rec5 = controller.beginRecording()!!; files.put("c5")
            assertTrue(controller.submitRecording(rec5.clientCaptureId, "c5") is CaptureState.Confirmed)
            server.enqueue(MockResponse().setResponseCode(503).setBody("""{"display_summary":"Unavailable"}"""))
            controller.requestRelink()
            controller.state.first { it is CaptureState.LinkRequired && !it.isLoading }
            store.saveCredential(StoredDeviceCredential("token3", "user", "device", "Watch", "now"))
            controller.initialize()
            val afterRelink = controller.beginRecording()!!
            assertFalse(afterRelink.isFollowUp)
        } finally { server.shutdown() }
    }
}
