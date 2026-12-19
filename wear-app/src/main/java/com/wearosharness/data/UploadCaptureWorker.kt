package com.wearosharness.data

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.wearosharness.settings.SettingsStore
import kotlinx.coroutines.flow.first
import java.util.concurrent.TimeUnit

/**
 * Background WorkManager worker uploading queued captures for the active linked account.
 */
class UploadCaptureWorker(
    appContext: Context,
    workerParams: WorkerParameters,
) : CoroutineWorker(appContext, workerParams) {

    override suspend fun doWork(): Result {
        val settings = SettingsStore(applicationContext).settings.first()
        val endpoint = RuntimeEndpointFactory(applicationContext).forSettings(settings)
        val queueManager = endpoint.queueManager

        return when (queueManager.syncPendingCapturesIfIdle()) {
            null -> Result.retry()
            is QueueSyncOutcome.Completed -> Result.success()
            is QueueSyncOutcome.RetryLater -> Result.retry()
            is QueueSyncOutcome.LinkRequired,
            is QueueSyncOutcome.AuthRevoked,
            is QueueSyncOutcome.GoogleAuthRequired -> Result.failure()
        }
    }

    companion object {
        private const val UNIQUE_WORK_NAME = "wearos_harness_upload_captures"

        fun enqueue(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()

            val request = OneTimeWorkRequestBuilder<UploadCaptureWorker>()
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
                .build()

            WorkManager.getInstance(context.applicationContext)
                .enqueueUniqueWork(
                    UNIQUE_WORK_NAME,
                    ExistingWorkPolicy.REPLACE,
                    request,
                )
        }
    }
}
