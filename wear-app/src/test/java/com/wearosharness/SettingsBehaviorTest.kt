package com.wearosharness

import com.wearosharness.audio.AutoSendConfig
import com.wearosharness.audio.AutoSendDetector
import com.wearosharness.audio.AutoSendPhase
import com.wearosharness.settings.Sensitivity
import com.wearosharness.settings.normalizeEndpoint
import org.junit.Assert.*
import org.junit.Test

class SettingsBehaviorTest {
    @Test fun endpointNormalizationAndValidation() {
        assertEquals("https://example.com/api", normalizeEndpoint(" HTTPS://EXAMPLE.COM:443/api/ "))
        assertEquals("http://localhost:8080", normalizeEndpoint("http://localhost:8080/"))
        for (value in listOf("https://user:pass@example.com", "https://example.com/?q=1", "https://example.com/#x", "ftp://example.com", "http://example.com")) {
            assertTrue(value, runCatching { normalizeEndpoint(value) }.isFailure)
        }
    }

    @Test fun sensitivityThresholdsPreserveNormalAndOrder() {
        assertEquals(0.60f, Sensitivity.NORMAL.startProbability, 0.001f)
        assertEquals(0.35f, Sensitivity.NORMAL.holdProbability, 0.001f)
        assertTrue(Sensitivity.LOW.startProbability > Sensitivity.NORMAL.startProbability)
        assertTrue(Sensitivity.HIGH.startProbability < Sensitivity.NORMAL.startProbability)
    }

    @Test fun disabledCancelDoesNotDisplayProgressOrCancel() {
        val d = AutoSendDetector(AutoSendConfig(autoCancelEnabled = false))
        d.onFrame(0, 0f)
        val result = d.onFrame(3000, 0f)
        assertEquals(AutoSendPhase.ARMED, result.phase)
        assertEquals(0f, result.cancelProgress, 0f)
    }

    @Test fun disabledSendDoesNotDisplayProgressOrSend() {
        val d = AutoSendDetector(AutoSendConfig(autoSendEnabled = false, hapticGuardMs = 0, startConfirmSamples = 1))
        d.onFrame(0, 0f)
        d.onFrame(1, 1f)
        val result = d.onFrame(3000, 0f)
        assertEquals(AutoSendPhase.TRAILING_SILENCE, result.phase)
        assertEquals(0f, result.sendProgress, 0f)
    }

    @Test fun countdownFollowsSelectedTimeout() {
        val d = AutoSendDetector(AutoSendConfig(noSpeechTimeoutMs = 5000))
        d.onFrame(0, 0f)
        assertEquals(0f, d.onFrame(4000, 0f).cancelProgress, 0f)
        assertEquals(0.5f, d.onFrame(4750, 0f).cancelProgress, 0.001f)
        assertEquals(AutoSendPhase.AUTO_CANCEL, d.onFrame(5000, 0f).phase)
    }
}
