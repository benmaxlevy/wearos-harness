package com.wearosharness

import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.CaptureQueueManager
import com.wearosharness.network.WorkerApiClient
import com.wearosharness.testutil.*
import com.wearosharness.ui.*
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.flow.first
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

class ConversationHistoryTest {
    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun listPaginationOpenResumeAndBack() = runTest {
        val server = MockWebServer(); server.start()
        try {
            val api = WorkerApiClient(server.url("/").toString())
            val store = InMemoryDeviceCredentialStore(StoredDeviceCredential("token", "user", "device", "Watch", "now"))
            val files = InMemoryAudioFiles()
            val queue = CaptureQueueManager(store, InMemoryPendingCaptureDao(), api, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            val controller = CaptureController(api, store, queue, this, uuidProvider = { "new-id" }, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            controller.initialize()
            server.enqueue(MockResponse().setBody("""{"conversations":[{"conversation_id":"one","title":"First","updated_at":"2026-12-18T10:00:00Z"}],"next_cursor":"a+/="}"""))
            controller.openHistory()
            assertEquals("one", (controller.state.value as CaptureState.HistoryList).conversations.single().id)
            val list = server.takeRequest(); assertEquals("Bearer token", list.getHeader("Authorization")); assertEquals("20", list.requestUrl!!.queryParameter("limit"))
            server.enqueue(MockResponse().setBody("""{"conversations":[{"conversation_id":"two","title":"Second","updated_at":"2026-12-17T10:00:00Z"}],"next_cursor":null}"""))
            controller.openHistory(true)
            assertEquals(2, (controller.state.value as CaptureState.HistoryList).conversations.size)
            assertEquals("a+/=", server.takeRequest().requestUrl!!.queryParameter("cursor"))
            server.enqueue(MockResponse().setBody("""{"conversation_id":"one","title":"First","updated_at":"now","turns":[{"client_capture_id":"old","question":"Q1","answer":"A1","created_at":"now","actions":[],"memory_recall_count":1},{"client_capture_id":"latest","question":"Q2","answer":"A2","created_at":"now","actions":[],"memory_recall_count":2}]}"""))
            controller.openConversation("one")
            val answer = controller.state.value as CaptureState.Answer
            assertEquals(listOf("Q2", "Q1"), answer.historyTurns.map { it.question }); assertEquals(listOf(2, 1), answer.historyTurns.map { it.memoryRecallCount }); assertEquals(2, answer.memoryRecallCount); assertEquals("one", answer.conversationId)
            assertEquals("/v1/conversations/one", server.takeRequest().path)
            controller.beginRecording(); controller.cancelRecording(); assertEquals(answer, controller.state.value)
            val recording = controller.beginRecording()!!; files.put("audio")
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap","transcript":"Q3","answer":"A3","actions":[],"memory_recall_count":4}"""))
            val next = controller.submitRecording(recording.clientCaptureId, "audio") as CaptureState.Answer
            assertEquals(listOf("Q3", "Q2", "Q1"), next.historyTurns.map { it.question })
            assertEquals(listOf(4, 2, 1), next.historyTurns.map { it.memoryRecallCount })
            assertEquals(4, next.memoryRecallCount)
            assertTrue(server.takeRequest().body.readUtf8().contains("latest"))
            server.enqueue(MockResponse().setBody("""{"conversations":[],"next_cursor":null}"""))
            controller.dismissAnswer(); controller.state.first { it is CaptureState.HistoryList }
            assertTrue(controller.state.value is CaptureState.HistoryList)
            controller.dismissHistory(); assertTrue(controller.state.value is CaptureState.Ready)
            assertFalse(controller.beginRecording()!!.isFollowUp)
        } finally { server.shutdown() }
    }

    @Test fun unavailableDeletedAndRevoked() = runTest {
        val server = MockWebServer(); server.start()
        try {
            val api = WorkerApiClient(server.url("/").toString())
            val store = InMemoryDeviceCredentialStore(StoredDeviceCredential("token", "user", "device", "Watch", "now"))
            val queue = CaptureQueueManager(store, InMemoryPendingCaptureDao(), api)
            val controller = CaptureController(api, store, queue, this)
            controller.initialize()
            server.enqueue(MockResponse().setResponseCode(503)); controller.openHistory()
            assertTrue(controller.state.value is CaptureState.HistoryUnavailable)
            server.enqueue(MockResponse().setResponseCode(503)); controller.openConversation("retry-me")
            assertEquals("retry-me", (controller.state.value as CaptureState.HistoryUnavailable).conversationId)
            server.enqueue(MockResponse().setResponseCode(404)); controller.openConversation("deleted")
            assertTrue(controller.state.value is CaptureState.ConversationUnavailable)
            server.enqueue(MockResponse().setResponseCode(401)); controller.openHistory()
            assertTrue(controller.state.value is CaptureState.LinkRequired); assertTrue(store.isAuthPaused())
        } finally { server.shutdown() }
    }

    @Test fun reopenedThreadMixedReplyAndOpenConversationUnauthorized() = runTest {
        val server = MockWebServer(); server.start()
        try {
            val api = WorkerApiClient(server.url("/").toString())
            val store = InMemoryDeviceCredentialStore(StoredDeviceCredential("token", "user", "device", "Watch", "now"))
            val files = InMemoryAudioFiles()
            val queue = CaptureQueueManager(store, InMemoryPendingCaptureDao(), api, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            var nextId = 0
            val controller = CaptureController(api, store, queue, this, uuidProvider = { "fu-${++nextId}" }, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            controller.initialize()

            server.enqueue(MockResponse().setBody("""{"conversation_id":"conv1","title":"Plan","updated_at":"now","turns":[{"client_capture_id":"t1","question":"Q1","answer":"A1","created_at":"now","actions":[]}]}"""))
            controller.openConversation("conv1")
            val rec = controller.beginRecording()!!; files.put("m")
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap_h_mix","transcript":"Add reminder","answer":"Done.","actions":[{"domain":"tasks","op":"create","title":"Call John","external_id":"tk1","detail":"Tomorrow"}],"display_summary":"Reminder added","display_subtitle":"Tasks"}"""))
            val mixed = controller.submitRecording(rec.clientCaptureId, "m") as CaptureState.Answer
            assertTrue(mixed.fromHistory); assertEquals("Reminder added", mixed.actionSummary); assertEquals(2, mixed.historyTurns.size); assertNull(mixed.memoryRecallCount)

            // Follow-up cancel preserves reopened mixed answer state
            controller.beginRecording(); controller.cancelRecording()
            assertEquals(mixed, controller.state.value)

            // Follow-up chains previous_client_capture_id and keeps earlier turn history intact
            val fu = controller.beginRecording()!!; files.put("fu")
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap_h_fu","transcript":"Next?","answer":"All clear.","actions":[]}"""))
            val nextTurn = controller.submitRecording(fu.clientCaptureId, "fu") as CaptureState.Answer
            assertEquals(3, nextTurn.historyTurns.size)
            assertEquals(1, nextTurn.historyTurns[1].actions.size)
            assertNull(nextTurn.actionSummary)
            server.takeRequest()
            server.takeRequest()
            assertTrue(server.takeRequest().body.readUtf8().contains(rec.clientCaptureId))

            // 401 on openConversation pauses auth and transitions to LinkRequired
            server.enqueue(MockResponse().setResponseCode(401))
            controller.openConversation("conv1")
            assertTrue(controller.state.value is CaptureState.LinkRequired)
            assertTrue(store.isAuthPaused())
        } finally { server.shutdown() }
    }

    @Test fun actionOnlyHistoryTurnCanBeOpenedAndRepliedTo() = runTest {
        val server = MockWebServer(); server.start()
        try {
            val api = WorkerApiClient(server.url("/").toString())
            val store = InMemoryDeviceCredentialStore(StoredDeviceCredential("token", "user", "device", "Watch", "now"))
            val files = InMemoryAudioFiles()
            val queue = CaptureQueueManager(store, InMemoryPendingCaptureDao(), api, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            var nextId = 0
            val controller = CaptureController(api, store, queue, this, uuidProvider = { "act-fu-${++nextId}" }, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            controller.initialize()

            server.enqueue(MockResponse().setBody("""{
              "conversation_id":"conv-action","title":"Buy milk","updated_at":"now",
              "turns":[{"client_capture_id":"act-turn-1","question":"Add buy milk","answer":null,"created_at":"now","actions":[{"domain":"tasks","op":"create","title":"Buy milk","external_id":"tk1","detail":"Today"}]}]
            }"""))
            controller.openConversation("conv-action")
            val opened = controller.state.value as CaptureState.Answer
            assertTrue(opened.fromHistory)
            assertEquals("act-turn-1", opened.clientCaptureId)
            assertEquals("Buy milk", opened.actionSummary)
            assertEquals("", opened.text)
            assertNull(opened.memoryRecallCount)

            val replyRec = controller.beginRecording()!!; files.put("reply-audio")
            assertTrue(replyRec.isFollowUp)
            server.enqueue(MockResponse().setBody("""{"capture_id":"cap_undo_conv","transcript":"Undo that","answer":"Removed Buy milk.","actions":[]}"""))
            val replied = controller.submitRecording(replyRec.clientCaptureId, "reply-audio") as CaptureState.Answer
            assertEquals(listOf(replyRec.clientCaptureId, "act-turn-1"), replied.historyTurns.map { it.clientCaptureId })
            assertEquals("Removed Buy milk.", replied.text)

            server.takeRequest()
            val replyBody = server.takeRequest().body.readUtf8()
            assertTrue(replyBody.contains("previous_client_capture_id"))
            assertTrue(replyBody.contains("act-turn-1"))
        } finally { server.shutdown() }
    }

    @Test fun propagatesSourceCountIncludingSourceOnlyStoppedAndMissingFollowUpTurns() = runTest {
        val server = MockWebServer(); server.start()
        try {
            val api = WorkerApiClient(server.url("/").toString())
            val store = InMemoryDeviceCredentialStore(StoredDeviceCredential("token", "user", "device", "Watch", "now"))
            val files = InMemoryAudioFiles()
            val queue = CaptureQueueManager(store, InMemoryPendingCaptureDao(), api, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            var nextId = 0
            val controller = CaptureController(api, store, queue, this, uuidProvider = { "src-fu-${++nextId}" }, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
            controller.initialize()

            server.enqueue(MockResponse().setBody("""{
              "conversation_id":"conv-src","title":"News","updated_at":"now",
              "turns":[
                {"client_capture_id":"t-source-only","question":"Q1","answer":"A1","created_at":"now","actions":[],"source_count":1},
                {"client_capture_id":"t-both","question":"Q2","answer":"A2","created_at":"now","actions":[],"memory_recall_count":2,"source_count":5}
              ]
            }"""))
            controller.openConversation("conv-src")
            val opened = controller.state.value as CaptureState.Answer
            assertEquals(5, opened.sourceCount)
            assertEquals(2, opened.memoryRecallCount)
            assertEquals(listOf(5, 1), opened.historyTurns.map { it.sourceCount })
            assertEquals(listOf(2, null), opened.historyTurns.map { it.memoryRecallCount })

            // Follow-up with source_count: 50 constructs ConversationTurn and Answer with 50
            val r1 = controller.beginRecording()!!; files.put("s1")
            server.enqueue(MockResponse().setBody("""{"capture_id":"c1","transcript":"Q3","answer":"A3","actions":[],"source_count":50}"""))
            val fu50 = controller.submitRecording(r1.clientCaptureId, "s1") as CaptureState.Answer
            assertEquals(50, fu50.sourceCount)
            assertEquals(listOf(50, 5, 1), fu50.historyTurns.map { it.sourceCount })

            // Follow-up missing source_count must not leak 50
            val r2 = controller.beginRecording()!!; files.put("s2")
            server.enqueue(MockResponse().setBody("""{"capture_id":"c2","transcript":"Q4","answer":"A4","actions":[]}"""))
            val fuMissing = controller.submitRecording(r2.clientCaptureId, "s2") as CaptureState.Answer
            assertNull(fuMissing.sourceCount)
            assertEquals(listOf(null, 50, 5, 1), fuMissing.historyTurns.map { it.sourceCount })

            // Action-only follow-up in history with blank answer drops source_count
            val r3 = controller.beginRecording()!!; files.put("s3")
            server.enqueue(MockResponse().setBody("""{"capture_id":"c3","transcript":"Add milk","answer":null,"actions":[{"domain":"tasks","op":"create","title":"Milk","external_id":"tk1","detail":"Today"}],"source_count":3}"""))
            val fuBlank = controller.submitRecording(r3.clientCaptureId, "s3") as CaptureState.Answer
            assertNull(fuBlank.sourceCount)
            assertNull(fuBlank.historyTurns.first().sourceCount)

            // Reopening a conversation whose latest turn was stopped omits latest sourceCount while preserving older turn
            server.enqueue(MockResponse().setBody("""{
              "conversation_id":"conv-stopped-src","title":"Stopped","updated_at":"now",
              "turns":[
                {"client_capture_id":"old-src","question":"Q1","answer":"A1","created_at":"now","actions":[],"source_count":2},
                {"client_capture_id":"new-stop","question":"Q2","answer":null,"created_at":"now","actions":[],"outcome":"stopped","source_count":4}
              ]
            }"""))
            controller.openConversation("conv-stopped-src")
            val stopped = controller.state.value as CaptureState.Answer
            assertNull(stopped.sourceCount)
            assertEquals(2, stopped.historyTurns[1].sourceCount)
        } finally { server.shutdown() }
    }
}
