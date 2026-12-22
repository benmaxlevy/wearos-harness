package com.wearosharness

import android.content.SharedPreferences
import com.wearosharness.auth.preferenceChanges
import java.lang.reflect.Proxy
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class PreferenceChangesTest {
    @Test fun observesChangesAndUnregistersOnCancellation() = runTest {
        var listener: SharedPreferences.OnSharedPreferenceChangeListener? = null
        val preferences = Proxy.newProxyInstance(
            SharedPreferences::class.java.classLoader,
            arrayOf(SharedPreferences::class.java),
        ) { _, method, args ->
            when (method.name) {
                "registerOnSharedPreferenceChangeListener" -> listener = args[0] as SharedPreferences.OnSharedPreferenceChangeListener
                "unregisterOnSharedPreferenceChangeListener" -> {
                    assertEquals(listener, args[0])
                    listener = null
                }
            }
            null
        } as SharedPreferences
        var events = 0
        val job = launch { preferenceChanges(preferences).collect { events++ } }
        runCurrent()
        assertEquals(1, events)
        listener!!.onSharedPreferenceChanged(preferences, "encrypted_payload")
        runCurrent()
        assertEquals(2, events)
        job.cancel()
        runCurrent()
        assertNull(listener)
    }
}
