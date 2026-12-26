package com.wearosharness.data

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Transaction

@Dao
interface PendingCaptureDao {
    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insertUnread(entity: UnreadAnswerEntity)

    @Query("SELECT * FROM unread_answers WHERE ownerUserId = :ownerUserId AND isRead = 0")
    suspend fun getUnread(ownerUserId: String): List<UnreadAnswerEntity>

    @Query("UPDATE unread_answers SET isRead = 1 WHERE ownerUserId = :ownerUserId AND conversationId = :conversationId AND clientCaptureId IN (:clientCaptureIds)")
    suspend fun markAnswersRead(ownerUserId: String, conversationId: String, clientCaptureIds: List<String>)

    @Query("UPDATE unread_answers SET isRead = 1 WHERE ownerUserId = :ownerUserId AND conversationId = :conversationId")
    suspend fun markConversationRead(ownerUserId: String, conversationId: String)

    @Transaction
    suspend fun completeBackgroundCapture(ownerUserId: String, clientCaptureId: String, conversationId: String?) {
        val pending = getById(clientCaptureId) ?: return
        if (pending.ownerUserId != ownerUserId) return
        if (pending.status == CaptureSyncStatus.STOP_PENDING.name) return
        if (conversationId != null) insertUnread(UnreadAnswerEntity(ownerUserId, clientCaptureId, conversationId))
        deleteById(clientCaptureId)
    }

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
        "UPDATE pending_captures SET status = :status, lastError = :lastError, transcript = :transcript, " +
            "connectionId = NULL, connectionName = NULL WHERE clientCaptureId = :clientCaptureId",
    )
    suspend fun updateStopPending(
        clientCaptureId: String,
        status: String,
        lastError: String?,
        transcript: String?,
    )

    @Query(
        "UPDATE pending_captures SET status = :status, lastError = :lastError, " +
            "connectionId = :connectionId, connectionName = :connectionName " +
            "WHERE clientCaptureId = :clientCaptureId",
    )
    suspend fun updateAuthPaused(
        clientCaptureId: String,
        status: String,
        lastError: String?,
        connectionId: String?,
        connectionName: String?,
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

    @Query(
        "UPDATE pending_captures SET status = :toStatus, lastError = :lastError " +
            "WHERE ownerUserId = :ownerUserId AND status = :fromStatus AND connectionId IS NULL",
    )
    suspend fun updateLegacyStatusForOwner(
        ownerUserId: String,
        fromStatus: String,
        toStatus: String,
        lastError: String?,
    )

    @Query(
        "UPDATE pending_captures SET status = :toStatus, lastError = :lastError, " +
            "connectionId = NULL, connectionName = NULL " +
            "WHERE ownerUserId = :ownerUserId AND status = :fromStatus AND connectionId = :connectionId",
    )
    suspend fun updateStatusForOwnerAndConnection(
        ownerUserId: String,
        fromStatus: String,
        toStatus: String,
        connectionId: String,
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
