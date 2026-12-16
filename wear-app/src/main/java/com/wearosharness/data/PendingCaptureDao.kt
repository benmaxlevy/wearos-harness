package com.wearosharness.data

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query

@Dao
interface PendingCaptureDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(entity: PendingCaptureEntity)

    @Query("SELECT * FROM pending_captures WHERE clientCaptureId = :clientCaptureId LIMIT 1")
    suspend fun getById(clientCaptureId: String): PendingCaptureEntity?

    @Query(
        "SELECT * FROM pending_captures " +
            "WHERE ownerUserId = :ownerUserId AND status IN (:statuses) " +
            "ORDER BY createdAtEpochMs ASC",
    )
    suspend fun getByOwnerAndStatuses(
        ownerUserId: String,
        statuses: List<String>,
    ): List<PendingCaptureEntity>

    @Query("SELECT * FROM pending_captures ORDER BY createdAtEpochMs ASC")
    suspend fun getAll(): List<PendingCaptureEntity>

    @Query(
        "UPDATE pending_captures SET status = :status, lastError = :lastError " +
            "WHERE clientCaptureId = :clientCaptureId",
    )
    suspend fun updateStatus(
        clientCaptureId: String,
        status: String,
        lastError: String?,
    )

    @Query(
        "UPDATE pending_captures SET status = :toStatus, lastError = :lastError " +
            "WHERE ownerUserId = :ownerUserId AND status = :fromStatus",
    )
    suspend fun updateStatusForOwner(
        ownerUserId: String,
        fromStatus: String,
        toStatus: String,
        lastError: String?,
    )

    @Query("DELETE FROM pending_captures WHERE clientCaptureId = :clientCaptureId")
    suspend fun deleteById(clientCaptureId: String)

    @Query(
        "SELECT COUNT(*) FROM pending_captures " +
            "WHERE ownerUserId = :ownerUserId AND status IN (:statuses)",
    )
    suspend fun countForOwnerAndStatuses(
        ownerUserId: String,
        statuses: List<String>,
    ): Int
}
