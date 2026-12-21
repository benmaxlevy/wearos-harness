package com.wearosharness

import com.wearosharness.network.HistoryResult
import com.wearosharness.network.WorkerApiClient
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class PushTokenContractTest {
    @Test fun registrationAndRevocationUseGenerationContract() = runTest {
        val server = MockWebServer()
        server.start()
        try {
            val api = WorkerApiClient(server.url("/").toString())
            server.enqueue(MockResponse().setResponseCode(200).setBody("{\"generation\":\"g/1\"}"))
            assertEquals(HistoryResult.Success("g/1"), api.registerPushToken("credential", "push-token"))
            val put = server.takeRequest()
            assertEquals("PUT", put.method)
            assertEquals("/v1/device/push-token", put.path)
            assertEquals("Bearer credential", put.getHeader("Authorization"))
            assertEquals("push-token", JSONObject(put.body.readUtf8()).getString("token"))
            server.enqueue(MockResponse().setResponseCode(204))
            assertEquals(HistoryResult.Success(Unit), api.unregisterPushToken("credential", "g/1"))
            val delete = server.takeRequest()
            assertEquals("DELETE", delete.method)
            assertEquals("g/1", delete.requestUrl!!.queryParameter("generation"))
        } finally { server.shutdown() }
    }
}
