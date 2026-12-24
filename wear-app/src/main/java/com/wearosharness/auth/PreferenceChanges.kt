package com.wearosharness.auth

import android.content.SharedPreferences
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow

/** Emits only change notifications, never preference values. */
internal fun preferenceChanges(preferences: SharedPreferences): Flow<Unit> = callbackFlow {
    val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, _ -> trySend(Unit) }
    preferences.registerOnSharedPreferenceChangeListener(listener)
    // Re-read after registration so a write racing with subscription cannot be missed.
    trySend(Unit)
    awaitClose { preferences.unregisterOnSharedPreferenceChangeListener(listener) }
}
