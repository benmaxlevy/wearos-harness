package com.wearosharness.push

import android.content.Context
import androidx.work.Constraints
import androidx.work.NetworkType
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.wearosharness.auth.KeystoreDeviceCredentialStore
import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.network.HistoryResult
import com.wearosharness.network.WorkerApiClient
import org.json.JSONObject
import java.util.UUID

/** Cleanup records contain only endpoint and generation; credentials remain Keystore encrypted. */
internal object PushCleanupRecords {
    private val lock = Any()
    private fun store(context: Context, id: String) = KeystoreDeviceCredentialStore(context, "push_cleanup_key", "push_cleanup_$id")
    private fun prefs(context: Context) = context.getSharedPreferences("push_cleanup_records", Context.MODE_PRIVATE)

    fun add(context: Context, endpoint: String, generation: String, credential: StoredDeviceCredential): Boolean = synchronized(lock) {
        val prefs = prefs(context)
        if (prefs.all.size >= 16) return false
        val id = UUID.randomUUID().toString()
        store(context, id).saveCredential(credential)
        val value = JSONObject().put("endpoint", endpoint).put("generation", generation).put("created", System.currentTimeMillis()).toString()
        if (!prefs.edit().putString(id, value).commit()) { store(context, id).clearAll(); return false }
        enqueue(context)
        true
    }
    fun enqueue(context: Context) {
        WorkManager.getInstance(context).enqueueUniqueWork("push-cleanup", ExistingWorkPolicy.KEEP,
            OneTimeWorkRequestBuilder<PushCleanupWorker>().setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()).build())
    }
    fun records(context: Context): Map<String, *> = synchronized(lock) { prefs(context).all.toMap() }
    fun credential(context: Context, id: String) = store(context, id).getCredential()
    fun remove(context: Context, id: String) = synchronized(lock) {
        if (prefs(context).edit().remove(id).commit()) store(context, id).clearAll()
    }
}

internal fun cleanupFinished(result: HistoryResult<Unit>): Boolean = when (result) {
    is HistoryResult.Success, HistoryResult.Unauthorized, HistoryResult.NotFound -> true
    else -> false
}

class PushCleanupWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        var retry = false
        for ((id, raw) in PushCleanupRecords.records(applicationContext)) {
            val record = runCatching { JSONObject(raw as String) }.getOrNull()
            val credential = PushCleanupRecords.credential(applicationContext, id)
            if (record == null || credential == null || System.currentTimeMillis() - record.optLong("created") > 30L * 24 * 60 * 60 * 1000) {
                PushCleanupRecords.remove(applicationContext, id); continue
            }
            val result = WorkerApiClient(record.getString("endpoint")).unregisterPushToken(credential.deviceToken, record.getString("generation"))
            if (cleanupFinished(result)) PushCleanupRecords.remove(applicationContext, id) else retry = true
        }
        PushRegistrationWorker.stopIfIdle(applicationContext)
        return if (retry) Result.retry() else Result.success()
    }
}
