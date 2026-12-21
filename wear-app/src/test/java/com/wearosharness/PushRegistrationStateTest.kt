package com.wearosharness

import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.push.eligibleGeneration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PushRegistrationStateTest {
    private val credential = StoredDeviceCredential("bearer", "user", "device", "label", "time")
    private fun generation(enabled: Boolean = true, permission: Boolean = true, configured: Boolean = true,
        pending: Boolean = false, endpoint: String = "https://one", current: StoredDeviceCredential? = credential) =
        eligibleGeneration(enabled, permission, configured, pending, "https://one", endpoint, credential, current, "generation")
    @Test fun activeIdentityReturnsGeneration() { assertEquals("generation", generation()) }
    @Test fun disabledAndDeniedAndUnavailableAreInactive() {
        assertNull(generation(enabled = false)); assertNull(generation(permission = false)); assertNull(generation(configured = false))
    }
    @Test fun pendingRetryAndStaleCallbackAreInactive() { assertNull(generation(pending = true)) }
    @Test fun endpointAndCredentialRotationAreInactive() {
        assertNull(generation(endpoint = "https://other")); assertNull(generation(current = credential.copy(deviceToken = "new")))
        assertNull(generation(current = credential.copy(userId = "other"))); assertNull(generation(current = credential.copy(deviceId = "other")))
        assertNull(generation(current = null))
    }
}

class PushCleanupDecisionTest {
    @Test fun retriesTransientFailuresWithoutDroppingCleanup() {
        org.junit.Assert.assertFalse(com.wearosharness.push.cleanupFinished(com.wearosharness.network.HistoryResult.Unavailable))
    }
    @Test fun removesCompletedOrRevokedCredentials() {
        org.junit.Assert.assertTrue(com.wearosharness.push.cleanupFinished(com.wearosharness.network.HistoryResult.Success(Unit)))
        org.junit.Assert.assertTrue(com.wearosharness.push.cleanupFinished(com.wearosharness.network.HistoryResult.Unauthorized))
        org.junit.Assert.assertTrue(com.wearosharness.push.cleanupFinished(com.wearosharness.network.HistoryResult.NotFound))
    }
}

class PushCallbackFencingTest {
    private val credential = StoredDeviceCredential("bearer", "user", "device", "label", "time")
    @Test fun staleCallbacksCannotActivateRegistration() {
        org.junit.Assert.assertFalse(com.wearosharness.push.callbackIsCurrent(4, 5))
        org.junit.Assert.assertTrue(com.wearosharness.push.callbackIsCurrent(5, 5))
    }
    @Test fun tokenCallbackCannotRegisterAfterDisableOrRelink() {
        fun allow(enabled: Boolean = true, permission: Boolean = true, endpoint: String = "https://one", current: StoredDeviceCredential? = credential) =
            com.wearosharness.push.shouldRegister(enabled, permission, "https://one", endpoint, credential, current)
        org.junit.Assert.assertTrue(allow())
        org.junit.Assert.assertFalse(allow(enabled = false))
        org.junit.Assert.assertFalse(allow(permission = false))
        org.junit.Assert.assertFalse(allow(endpoint = "https://two"))
        org.junit.Assert.assertFalse(allow(current = credential.copy(deviceToken = "rotated")))
    }
}

class PushRefreshDecisionTest {
    @Test fun sameTokenRefreshKeepsGenerationActive() {
        org.junit.Assert.assertFalse(com.wearosharness.push.needsPendingRegistration(true, "generation", "token", "token"))
    }
    @Test fun changedTokenOrIdentityFencesGeneration() {
        org.junit.Assert.assertTrue(com.wearosharness.push.needsPendingRegistration(true, "generation", "token", "new"))
        org.junit.Assert.assertTrue(com.wearosharness.push.needsPendingRegistration(false, "generation", "token", "token"))
        org.junit.Assert.assertTrue(com.wearosharness.push.needsPendingRegistration(true, null, "token", "token"))
    }
}
