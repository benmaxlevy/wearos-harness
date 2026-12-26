package com.wearosharness.data

import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

enum class CaptureSyncStatus {
    QUEUED,
    STOP_PENDING,
    PAUSED_AUTH,
    PAUSED_GOOGLE_AUTH,
    APPROVAL_REQUIRED,
    UNKNOWN_OUTCOME,
    FAILED_PERMANENT,
}

@Entity(
    tableName = "pending_captures",
    indices = [
        Index(value = ["ownerUserId", "status"]),
    ],
)
data class PendingCaptureEntity(
    @PrimaryKey
    val clientCaptureId: String,
    val audioFilePath: String,
    val mimeType: String,
    val recordedAtIso: String,
    val timezone: String,
    val ownerUserId: String,
    val status: String,
    val lastError: String? = null,
    val previousClientCaptureId: String? = null,
    val createdAtEpochMs: Long = System.currentTimeMillis(),
    val connectionId: String? = null,
    val connectionName: String? = null,
    val transcript: String? = null,
)
