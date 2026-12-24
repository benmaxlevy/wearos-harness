package com.wearosharness.ui

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import androidx.core.content.ContextCompat
import com.wearosharness.auth.DeviceCredentialStore
import com.wearosharness.auth.KeystoreDeviceCredentialStore
import com.wearosharness.auth.preferenceChanges
import com.wearosharness.settings.SettingsStore
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.merge

/**
 * Signals eligibility changes without publishing credentials. App services and workers use the
 * main process: SharedPreferences listeners do not observe writes from a separate process.
 */
internal fun memoryReviewAuthorizationChanges(
    context: Context,
    settings: SettingsStore,
    credentialStore: DeviceCredentialStore,
): Flow<Unit> {
    val app = context.applicationContext
    val backup = KeystoreDeviceCredentialStore(app, "push_cleanup_key", "push_cleanup_credential")
    val systemChanges = callbackFlow {
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                trySend(Unit)
            }
        }
        ContextCompat.registerReceiver(
            app,
            receiver,
            IntentFilter(NotificationManager.ACTION_APP_BLOCK_STATE_CHANGED),
            ContextCompat.RECEIVER_NOT_EXPORTED,
        )
        trySend(Unit)
        awaitClose {
            app.unregisterReceiver(receiver)
        }
    }
    val registration = app.getSharedPreferences("push_registration", Context.MODE_PRIVATE)
    return merge(
        settings.settings.map { Unit },
        credentialStore.changes,
        backup.changes,
        preferenceChanges(registration),
        systemChanges,
    )
}
