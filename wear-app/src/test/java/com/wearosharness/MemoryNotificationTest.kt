package com.wearosharness

import com.wearosharness.push.*
import com.wearosharness.network.*
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class MemoryNotificationTest {
    @Test fun parsingAndDuplicateIdentity() {
        val push = parseMemoryPush(mapOf("type" to "memory_notification", "event_id" to "event-1", "generation" to "gen-1"))!!
        assertTrue(shouldDeliver(push, "gen-1", false))
        assertFalse(shouldDeliver(push, "gen-1", true))
        assertFalse(shouldDeliver(push, "gen-2", false))
        assertFalse(shouldDeliver(push, null, false))
        assertNull(parseMemoryPush(mapOf("type" to "other", "event_id" to "event-1", "generation" to "gen-1")))
        assertNull(parseMemoryPush(mapOf("type" to "memory_notification", "event_id" to "../secret", "generation" to "gen-1")))
        val second = parseMemoryPush(mapOf("type" to "memory_notification", "event_id" to "event-2", "generation" to "gen-1"))!!
        assertTrue(shouldDeliver(second, "gen-1", false))
    }
    @Test fun reviewAndForgetContract() = runTest {
        val server = MockWebServer(); server.start()
        try {
            val api = WorkerApiClient(server.url("/").toString())
            server.enqueue(MockResponse().setBody("""{"eventId":"evt","createdAt":1700000000,"expiresAt":1700001000,"memories":[{"memory_id":"m","content":"fact","version":2}]}"""))
            assertEquals(HistoryResult.Success(listOf(NotificationMemory("m", "fact", 2))), api.getMemoryNotification("bearer", "evt"))
            val get = server.takeRequest(); assertEquals("/v1/memory-notifications/evt", get.path); assertEquals("Bearer bearer", get.getHeader("Authorization"))
            server.enqueue(MockResponse().setResponseCode(204))
            assertEquals(HistoryResult.Success(Unit), api.forgetNotificationMemory("bearer", "evt", "m", 2, "mutation"))
            val delete = server.takeRequest(); assertEquals("DELETE", delete.method)
            assertEquals("/v1/memory-notifications/evt/memories/m", delete.path)
            val json = JSONObject(delete.body.readUtf8()); assertEquals(2, json.getInt("version")); assertEquals("mutation", json.getString("mutation_id"))
            server.enqueue(MockResponse().setResponseCode(409))
            assertEquals(HistoryResult.NotFound, api.forgetNotificationMemory("bearer", "evt", "m", 2, "mutation"))
            server.enqueue(MockResponse().setResponseCode(404))
            assertEquals(HistoryResult.NotFound, api.getMemoryNotification("bearer", "evt"))
            server.enqueue(MockResponse().setResponseCode(503))
            assertEquals(HistoryResult.Unavailable, api.getMemoryNotification("bearer", "evt"))
            server.enqueue(MockResponse().setResponseCode(401))
            assertEquals(HistoryResult.Unauthorized, api.getMemoryNotification("bearer", "evt"))
        } finally { server.shutdown() }
    }
}

class MutationIdentityTest {
    @Test fun sameReviewedVersionKeepsMutationIdentityAcrossRetries() {
        val id = com.wearosharness.ui.memoryMutationId("endpoint", "device", "event", "memory", 2)
        assertEquals(id, com.wearosharness.ui.memoryMutationId("endpoint", "device", "event", "memory", 2))
        assertNotEquals(id, com.wearosharness.ui.memoryMutationId("endpoint", "device", "event", "memory", 3))
    }
}
