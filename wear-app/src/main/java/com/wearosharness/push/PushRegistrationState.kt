package com.wearosharness.push

import android.content.Context
import androidx.core.app.NotificationManagerCompat
import com.wearosharness.auth.KeystoreDeviceCredentialStore
import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.RuntimeEndpointFactory
import com.wearosharness.settings.SettingsStore

internal fun eligibleGeneration(enabled: Boolean, permission: Boolean, configured: Boolean, pending: Boolean,
    storedEndpoint: String?, currentEndpoint: String, stored: StoredDeviceCredential?, current: StoredDeviceCredential?,
    generation: String?): String? {
    if (!enabled || !permission || !configured || pending || storedEndpoint != currentEndpoint || stored == null || current == null) return null
    if (stored.userId != current.userId || stored.deviceId != current.deviceId || stored.deviceToken != current.deviceToken) return null
    return generation?.takeIf { it.isNotBlank() }
}

/** Returns a generation only while the active identity, permission and registration all match. */
fun activeGeneration(context: Context): String? {
    val app = context.applicationContext
    val settings = SettingsStore(app).current
    val runtime = RuntimeEndpointFactory(app).forSettings(settings)
    val prefs = app.getSharedPreferences("push_registration", Context.MODE_PRIVATE)
    val backup = KeystoreDeviceCredentialStore(app, "push_cleanup_key", "push_cleanup_credential")
    return eligibleGeneration(settings.memoryNotifications, NotificationManagerCompat.from(app).areNotificationsEnabled(),
        FirebaseTokenProvider.isConfigured, prefs.getBoolean("pending", false) || !prefs.getBoolean("active", false),
        prefs.getString("endpoint", null), runtime.endpoint, backup.getCredential(), runtime.credentialStore.getCredential(),
        prefs.getString("generation", null))
}

internal fun shouldRegister(enabled: Boolean, permission: Boolean, expectedEndpoint: String, currentEndpoint: String,
    expectedCredential: StoredDeviceCredential?, currentCredential: StoredDeviceCredential?): Boolean =
    enabled && permission && expectedEndpoint == currentEndpoint && expectedCredential != null && expectedCredential == currentCredential

internal fun callbackIsCurrent(startRevision: Long, currentRevision: Long): Boolean = startRevision == currentRevision

internal fun needsPendingRegistration(sameIdentity: Boolean, existingGeneration: String?, previousToken: String?, token: String): Boolean =
    !sameIdentity || existingGeneration.isNullOrBlank() || previousToken != token
