package com.wearosharness.auth

import kotlinx.coroutines.flow.Flow

/**
 * Runtime device credential delivered by `/pairing/poll` and held in encrypted local storage.
 */
data class StoredDeviceCredential(
    val deviceToken: String,
    val userId: String,
    val deviceId: String,
    val label: String,
    val linkedAtIso: String,
)

/**
 * Storage contract for the watch's runtime bearer credential and auth-pause state.
 */
interface DeviceCredentialStore {
    /** Emits when persisted auth state changes. The flow contains no credential data. */
    val changes: Flow<Unit>

    /** Returns the active linked credential, or null if unlinked or paused after revocation. */
    fun getCredential(): StoredDeviceCredential?

    /** Returns true when a previously linked credential was rejected with HTTP 401 and requires relinking. */
    fun isAuthPaused(): Boolean

    /** Returns the most recently linked userId (even while auth is paused), or null if never linked. */
    fun getLastUserId(): String?

    /** Saves a newly linked credential, clearing any auth-paused flag. */
    fun saveCredential(credential: StoredDeviceCredential)

    /** Clears the active device token and marks auth as paused while preserving [getLastUserId]. */
    fun markAuthRevoked()

    /** Removes all stored credential and pause state. */
    fun clearAll()
}
