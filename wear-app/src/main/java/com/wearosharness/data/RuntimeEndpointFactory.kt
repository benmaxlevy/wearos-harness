package com.wearosharness.data

import android.content.Context
import com.wearosharness.auth.DeviceCredentialStore
import com.wearosharness.auth.KeystoreDeviceCredentialStore
import com.wearosharness.network.WorkerApiClient
import com.wearosharness.settings.normalizeEndpoint

data class RuntimeEndpoint(
    val endpoint: String,
    val apiClient: WorkerApiClient,
    val database: AppDatabase,
    val dao: PendingCaptureDao,
    val credentialStore: DeviceCredentialStore,
) {
    val queueManager: CaptureQueueManager by lazy { CaptureQueueManager.forEndpoint(endpoint, credentialStore, dao, apiClient) }
}

class RuntimeEndpointFactory(context: Context) {
    private val appContext = context.applicationContext

    fun forEndpoint(value: String): RuntimeEndpoint {
        val normalized = normalizeEndpoint(value)
        val api = WorkerApiClient(normalized)
        val db = AppDatabase.getInstance(appContext, normalized)
        return RuntimeEndpoint(normalized, api, db, db.pendingCaptureDao(), KeystoreDeviceCredentialStore.forEndpoint(appContext, normalized))
    }

    fun forSettings(settings: com.wearosharness.settings.AppSettings): RuntimeEndpoint =
        if (normalizeEndpoint(settings.workerEndpoint) == normalizeEndpoint(settings.legacyWorkerEndpoint)) {
            val legacy = WorkerApiClient(normalizeEndpoint(settings.workerEndpoint))
            val db = AppDatabase.getInstance(appContext)
            RuntimeEndpoint(legacy.normalizedBaseUrl, legacy, db, db.pendingCaptureDao(), KeystoreDeviceCredentialStore(appContext))
        } else forEndpoint(settings.workerEndpoint)
}
