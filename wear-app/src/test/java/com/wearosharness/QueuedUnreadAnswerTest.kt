package com.wearosharness

import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.CaptureQueueManager
import com.wearosharness.data.CaptureSyncStatus
import com.wearosharness.data.QueueSyncOutcome
import com.wearosharness.network.WorkerApiClient
import com.wearosharness.testutil.InMemoryAudioFiles
import com.wearosharness.testutil.InMemoryDeviceCredentialStore
import com.wearosharness.testutil.InMemoryPendingCaptureDao
import com.wearosharness.ui.CaptureController
import com.wearosharness.ui.CaptureState
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class QueuedUnreadAnswerTest {

    private lateinit var server: MockWebServer
    private lateinit var apiClient: WorkerApiClient
    private lateinit var store: InMemoryDeviceCredentialStore
    private lateinit var dao: InMemoryPendingCaptureDao
    private lateinit var files: InMemoryAudioFiles
    private lateinit var queueManager: CaptureQueueManager

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        apiClient = WorkerApiClient(server.url("/").toString())
        store = InMemoryDeviceCredentialStore(
            StoredDeviceCredential("tok_a", "user_a", "dev_a", "Watch", "2026-12-18T00:00:00Z"),
        )
        dao = InMemoryPendingCaptureDao()
        files = InMemoryAudioFiles()
        queueManager = CaptureQueueManager(store, dao, apiClient, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun offlineAnswerUploadsPersistsUnreadDotAndClearsOnRead() = runTest {
        var online = false
        var enqueueCount = 0
        val controller = CaptureController(
            apiClient = apiClient,
            credentialStore = store,
            queueManager = queueManager,
            scope = this,
            isOnlineProvider = { online },
            enqueueBackgroundSync = { enqueueCount++ },
            uuidProvider = { "cap_offline_q" },
            readAudioBytes = files.reader,
            deleteAudioFile = files.deleter,
        )
        val initial = controller.initialize() as CaptureState.Ready
        assertFalse(initial.hasUnread)

        val rec = controller.beginRecording()!!
        files.put("/tmp/offline_q.m4a", byteArrayOf(1, 2, 3))
        val queued = controller.submitRecording(rec.clientCaptureId, "/tmp/offline_q.m4a")
        assertTrue(queued is CaptureState.QueuedOffline)
        assertEquals(1, enqueueCount)

        // Background sync uploads the question and records one unread answer
        online = true
        server.enqueue(
            MockResponse().setBody(
                """
                {
                  "capture_id": "srv_1",
                  "client_capture_id": "cap_offline_q",
                  "conversation_id": "conv_1",
                  "transcript": "How tall is Everest?",
                  "answer": "8,849 meters.",
                  "actions": [],
                  "display_summary": "Answer",
                  "display_subtitle": ""
                }
                """.trimIndent(),
            ),
        )
        assertEquals(QueueSyncOutcome.Completed(1, 0), queueManager.syncPendingCaptures())
        assertNull(dao.getById("cap_offline_q"))
        assertFalse(files.exists("/tmp/offline_q.m4a"))

        // Duplicate sync or completion call does not duplicate unread rows
        dao.completeBackgroundCapture("user_a", "cap_offline_q", "conv_1")
        assertEquals(1, queueManager.unreadForUser("user_a").size)

        // Simulate next watch launch after process restart
        val relaunched = CaptureController(apiClient, store, queueManager, this, readAudioBytes = files.reader, deleteAudioFile = files.deleter)
        val ready = relaunched.initialize() as CaptureState.Ready
        assertTrue(ready.hasUnread)

        // History shows unread dot on conv_1; opening marks it read and clears Ready dot
        server.enqueue(
            MockResponse().setBody(
                """{"conversations":[{"conversation_id":"conv_1","title":"How tall is Everest?","updated_at":"2026-12-18T01:00:00Z"}],"next_cursor":null}""",
            ),
        )
        relaunched.openHistory()
        val list = relaunched.state.value as CaptureState.HistoryList
        assertEquals(setOf("conv_1"), list.unreadConversationIds)

        server.enqueue(
            MockResponse().setBody(
                """{"conversation_id":"conv_1","title":"How tall is Everest?","updated_at":"2026-12-18T01:00:00Z","turns":[{"client_capture_id":"cap_offline_q","question":"How tall is Everest?","answer":"8,849 meters.","created_at":"2026-12-18T01:00:00Z","actions":[]}]}""",
            ),
        )
        relaunched.openConversation("conv_1")
        val answer = relaunched.state.value as CaptureState.Answer
        assertEquals("8,849 meters.", answer.text)
        assertTrue(queueManager.unreadForUser("user_a").isEmpty())

        server.enqueue(
            MockResponse().setBody(
                """{"conversations":[{"conversation_id":"conv_1","title":"How tall is Everest?","updated_at":"2026-12-18T01:00:00Z"}],"next_cursor":null}""",
            ),
        )
        relaunched.dismissAnswer()
        val listAfterRead = relaunched.state.first { it is CaptureState.HistoryList } as CaptureState.HistoryList
        assertTrue(listAfterRead.unreadConversationIds.isEmpty())

        relaunched.dismissHistory()
        val readyAfterRead = relaunched.state.value as CaptureState.Ready
        assertFalse(readyAfterRead.hasUnread)
    }

    @Test
    fun actionOnlyOfflineUploadDoesNotCreateUnreadAndDeletedFollowupFailsPermanently() = runTest {
        files.put("/tmp/action.m4a", byteArrayOf(1, 2))
        queueManager.enqueueRecording("cap_action", "/tmp/action.m4a", "audio/mp4", "2026-12-18T00:00:00Z", "UTC")
        files.put("/tmp/followup.m4a", byteArrayOf(3, 4))
        queueManager.enqueueRecording("cap_followup", "/tmp/followup.m4a", "audio/mp4", "2026-12-18T00:01:00Z", "UTC", previousClientCaptureId = "deleted_turn")

        server.enqueue(
            MockResponse().setBody(
                """{"capture_id":"srv_a","client_capture_id":"cap_action","transcript":"Buy milk","actions":[{"domain":"tasks","op":"create","title":"Buy milk","external_id":"t1","detail":"Added"}],"display_summary":"Added: Buy milk","display_subtitle":"Tasks"}""",
            ),
        )
        server.enqueue(
            MockResponse().setResponseCode(404).setBody(
                """{"error":"context_not_found","display_summary":"Conversation unavailable"}""",
            ),
        )

        assertEquals(QueueSyncOutcome.Completed(1, 1), queueManager.syncPendingCaptures())
        assertTrue(queueManager.unreadForUser("user_a").isEmpty())
        assertEquals(CaptureSyncStatus.FAILED_PERMANENT.name, dao.getById("cap_followup")?.status)
        assertFalse(files.exists("/tmp/action.m4a"))
        assertFalse(files.exists("/tmp/followup.m4a"))

        val controller = CaptureController(apiClient, store, queueManager, this)
        val ready = controller.initialize() as CaptureState.Ready
        assertFalse(ready.hasUnread)
    }

    @Test
    fun unreadAnswersRemainIsolatedByAccountAndClearIfDeletedOnServer() = runTest {
        files.put("/tmp/u_a.m4a", byteArrayOf(1, 2))
        queueManager.enqueueRecording("cap_a", "/tmp/u_a.m4a", "audio/mp4", "2026-12-18T00:00:00Z", "UTC")
        server.enqueue(
            MockResponse().setBody(
                """{"capture_id":"srv_a","client_capture_id":"cap_a","conversation_id":"conv_a","transcript":"Q","answer":"A","actions":[],"display_summary":"Answer","display_subtitle":""}""",
            ),
        )
        assertEquals(QueueSyncOutcome.Completed(1, 0), queueManager.syncPendingCaptures())
        assertEquals(1, queueManager.unreadForUser("user_a").size)

        // Relink watch to user_b -> user_b does NOT see user_a's unread dot
        queueManager.onRelinked(StoredDeviceCredential("tok_b", "user_b", "dev_b", "Watch", "2026-12-18T01:00:00Z"))
        val controllerB = CaptureController(apiClient, store, queueManager, this)
        val readyB = controllerB.initialize() as CaptureState.Ready
        assertFalse(readyB.hasUnread)

        // Relink back to user_a -> unread answer is still there, and opening a server-deleted thread clears it
        queueManager.onRelinked(StoredDeviceCredential("tok_a2", "user_a", "dev_a2", "Watch", "2026-12-18T02:00:00Z"))
        val controllerA = CaptureController(apiClient, store, queueManager, this)
        assertTrue((controllerA.initialize() as CaptureState.Ready).hasUnread)

        server.enqueue(MockResponse().setResponseCode(404))
        controllerA.openConversation("conv_a")
        assertTrue(controllerA.state.value is CaptureState.ConversationUnavailable)
        assertTrue(queueManager.unreadForUser("user_a").isEmpty())
    }
}
