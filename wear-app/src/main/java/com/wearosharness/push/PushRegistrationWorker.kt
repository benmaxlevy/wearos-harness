package com.wearosharness.push

import android.content.Context
import androidx.core.app.NotificationManagerCompat
import androidx.work.Constraints
import androidx.work.NetworkType
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.ExistingPeriodicWorkPolicy
import java.util.concurrent.TimeUnit
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.wearosharness.auth.KeystoreDeviceCredentialStore
import com.wearosharness.data.RuntimeEndpointFactory
import com.wearosharness.network.HistoryResult
import com.wearosharness.network.WorkerApiClient
import com.wearosharness.settings.SettingsStore
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume

/** Serializes registration changes, retaining the old endpoint and credential for offline cleanup. */
class PushRegistrationWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val prefs = applicationContext.getSharedPreferences("push_registration", Context.MODE_PRIVATE)
        val backup = KeystoreDeviceCredentialStore(applicationContext, "push_cleanup_key", "push_cleanup_credential")
        val revision = prefs.getLong("revision", 0)
        val pendingToken = StoredPushToken(applicationContext)
        val settings = SettingsStore(applicationContext).current
        val endpoint = RuntimeEndpointFactory(applicationContext).forSettings(settings)
        val credential = endpoint.credentialStore.getCredential()
        val enabled = settings.memoryNotifications && NotificationManagerCompat.from(applicationContext).areNotificationsEnabled()
        val oldEndpoint = prefs.getString("endpoint", null)
        val oldGeneration = prefs.getString("generation", null)
        val oldCredential = backup.getCredential()
        val sameIdentity = oldEndpoint == endpoint.endpoint && oldCredential != null && credential != null &&
            oldCredential.deviceId == credential.deviceId && oldCredential.userId == credential.userId && oldCredential.deviceToken == credential.deviceToken
        if (oldEndpoint != null && (!enabled || !sameIdentity)) {
            // Invalidate before handing off cleanup: a stale registration can then no longer receive pushes.
            val messaging = FirebaseTokenProvider.messaging(applicationContext)
            if (messaging != null && !prefs.getBoolean("invalidated", false)) {
                val invalidated = suspendCancellableCoroutine<Boolean> { continuation ->
                    messaging.deleteToken().addOnCompleteListener { if (continuation.isActive) continuation.resume(it.isSuccessful) }
                }
                if (!invalidated) return Result.retry()
                prefs.edit().putBoolean("invalidated", true).commit()
            } else if (messaging == null && prefs.getBoolean("pending", false)) return Result.retry()
            if (oldCredential != null && oldGeneration != null &&
                !PushCleanupRecords.add(applicationContext, oldEndpoint, oldGeneration, oldCredential)) return Result.retry()
            prefs.edit().remove("endpoint").remove("generation").remove("pending").remove("invalidated").putBoolean("active", false).commit()
            backup.clearAll()
            pendingToken.clear()
        }
        if (!enabled || credential == null) { stopIfIdle(applicationContext); return Result.success() }
        if (FirebaseTokenProvider.messaging(applicationContext) == null) return Result.success()
        val token = suspendCancellableCoroutine<String?> { continuation ->
            FirebaseTokenProvider.currentToken(applicationContext) { if (continuation.isActive) continuation.resume(it) }
        } ?: return Result.retry()
        val before = SettingsStore(applicationContext).current
        if (!shouldRegister(before.memoryNotifications, NotificationManagerCompat.from(applicationContext).areNotificationsEnabled(),
                endpoint.endpoint, before.workerEndpoint, credential,
                RuntimeEndpointFactory(applicationContext).forSettings(before).credentialStore.getCredential())) return Result.success()
        val tokenChanged = needsPendingRegistration(sameIdentity, oldGeneration, pendingToken.get(), token)
        if (tokenChanged) prefs.edit().putBoolean("pending", true).putBoolean("active", false).commit()
        backup.saveCredential(credential)
        pendingToken.save(token)
        prefs.edit().putString("endpoint", endpoint.endpoint).commit()
        return when (val result = endpoint.apiClient.registerPushToken(credential.deviceToken, token)) {
            is HistoryResult.Success -> {
                synchronized(schedulingLock) { prefs.edit().putString("generation", result.value).putBoolean("pending", false).putBoolean("active", callbackIsCurrent(revision, prefs.getLong("revision", 0))).commit() }
                val now = SettingsStore(applicationContext).current
                val current = RuntimeEndpointFactory(applicationContext).forSettings(now).credentialStore.getCredential()
                if (!now.memoryNotifications || now.workerEndpoint != endpoint.endpoint || current != credential ||
                    !NotificationManagerCompat.from(applicationContext).areNotificationsEnabled()) invalidate(applicationContext)
                Result.success()
            }
            HistoryResult.Unauthorized, HistoryResult.NotFound -> { prefs.edit().clear().commit(); backup.clearAll(); pendingToken.clear(); Result.success() }
            else -> Result.retry()
        }
    }

    companion object {
        private val schedulingLock = Any()
        fun enqueue(context: Context) = schedule(context, changed = false)

        fun invalidate(context: Context) = schedule(context, changed = true)

        fun stopIfIdle(context: Context) {
            val app = context.applicationContext
            val enabled = SettingsStore(app).current.memoryNotifications && FirebaseTokenProvider.isConfigured
            val hasRegistration = app.getSharedPreferences("push_registration", Context.MODE_PRIVATE).getString("endpoint", null) != null
            if (!enabled && !hasRegistration && PushCleanupRecords.records(app).isEmpty()) {
                WorkManager.getInstance(app).cancelUniqueWork("push-registration-recovery")
            }
        }

        private fun schedule(context: Context, changed: Boolean) {
            val app = context.applicationContext
            val hasRegistration = app.getSharedPreferences("push_registration", Context.MODE_PRIVATE).getString("endpoint", null) != null
            val cleanupPending = PushCleanupRecords.records(app).isNotEmpty()
            val enabled = SettingsStore(app).current.memoryNotifications && FirebaseTokenProvider.isConfigured
            if (!enabled && !hasRegistration && !cleanupPending) {
                stopIfIdle(app)
                return
            }
            if (changed) synchronized(schedulingLock) {
                val prefs = app.getSharedPreferences("push_registration", Context.MODE_PRIVATE)
                prefs.edit().putLong("revision", prefs.getLong("revision", 0) + 1).putBoolean("active", false).commit()
            }
            if (cleanupPending) PushCleanupRecords.enqueue(app)
            val manager = WorkManager.getInstance(app)
            val constraints = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
            manager.enqueueUniquePeriodicWork("push-registration-recovery", ExistingPeriodicWorkPolicy.KEEP,
                PeriodicWorkRequestBuilder<PushRecoveryWorker>(15, TimeUnit.MINUTES).setConstraints(constraints).build())
            manager.enqueueUniqueWork(
                "push-registration", if (changed) ExistingWorkPolicy.APPEND_OR_REPLACE else ExistingWorkPolicy.KEEP,
                OneTimeWorkRequestBuilder<PushRegistrationWorker>().setConstraints(constraints).build(),
            )
        }
    }
}

class PushRecoveryWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        PushRegistrationWorker.enqueue(applicationContext)
        return Result.success()
    }
}
