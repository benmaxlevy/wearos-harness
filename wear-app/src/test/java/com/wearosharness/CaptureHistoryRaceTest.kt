package com.wearosharness

import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.CaptureQueueManager
import com.wearosharness.data.PendingCaptureDao
import com.wearosharness.data.UnreadAnswerEntity
import com.wearosharness.network.WorkerApiClient
import com.wearosharness.testutil.InMemoryDeviceCredentialStore
import com.wearosharness.testutil.InMemoryPendingCaptureDao
import com.wearosharness.ui.CaptureHistory
import com.wearosharness.ui.CaptureState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Test

class CaptureHistoryRaceTest {
    @Test fun dismissedHistoryCannotPublishDelayedUnreadState() = runTest {
        val server = MockWebServer()
        server.start()
        try {
            val api = WorkerApiClient(server.url("/").toString())
            val credential = StoredDeviceCredential("token", "user", "device", "Watch", "now")
            val store = InMemoryDeviceCredentialStore(credential)
            val enteredRead = CompletableDeferred<Unit>()
            val releaseRead = CompletableDeferred<Unit>()
            val delegate = InMemoryPendingCaptureDao()
            val dao = object : PendingCaptureDao by delegate {
                override suspend fun getUnread(ownerUserId: String): List<UnreadAnswerEntity> {
                    enteredRead.complete(Unit)
                    releaseRead.await()
                    return listOf(UnreadAnswerEntity(ownerUserId, "old", "conversation"))
                }
            }
            val queue = CaptureQueueManager(store, dao, api)
            val state = MutableStateFlow<CaptureState>(CaptureState.HistoryLoading)
            var unreadUpdates = 0
            val history = CaptureHistory(api, store, queue, state, { unreadUpdates++ }, {})
            server.enqueue(MockResponse().setResponseCode(404))

            val request = launch { history.openConversation(credential, "conversation") }
            enteredRead.await()
            history.invalidate()
            releaseRead.complete(Unit)
            request.join()

            assertEquals(0, unreadUpdates)
            assertEquals(CaptureState.HistoryLoading, state.value)
        } finally {
            server.shutdown()
        }
    }
}
