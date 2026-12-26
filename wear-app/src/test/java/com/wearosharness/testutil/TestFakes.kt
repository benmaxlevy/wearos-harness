package com.wearosharness.testutil

import com.wearosharness.auth.DeviceCredentialStore
import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.PendingCaptureDao
import com.wearosharness.data.PendingCaptureEntity
import com.wearosharness.data.UnreadAnswerEntity
import kotlinx.coroutines.flow.MutableSharedFlow

class InMemoryDeviceCredentialStore(
    initialCredential: StoredDeviceCredential? = null,
) : DeviceCredentialStore {
    override val changes = MutableSharedFlow<Unit>(extraBufferCapacity = 1)

    private var credential: StoredDeviceCredential? = initialCredential
    private var authPaused: Boolean = false
    private var lastUserId: String? = initialCredential?.userId

    override fun getCredential(): StoredDeviceCredential? =
        if (authPaused) null else credential

    override fun isAuthPaused(): Boolean = authPaused

    override fun getLastUserId(): String? = lastUserId

    override fun saveCredential(credential: StoredDeviceCredential) {
        this.credential = credential
        this.authPaused = false
        this.lastUserId = credential.userId
        changes.tryEmit(Unit)
    }

    override fun markAuthRevoked() {
        this.lastUserId = this.credential?.userId ?: this.lastUserId
        this.credential = null
        this.authPaused = true
        changes.tryEmit(Unit)
    }

    override fun clearAll() {
        this.credential = null
        this.authPaused = false
        this.lastUserId = null
        changes.tryEmit(Unit)
    }
}

class InMemoryPendingCaptureDao : PendingCaptureDao {
    private val rows = LinkedHashMap<String, PendingCaptureEntity>()
    private val unread = LinkedHashMap<Pair<String, String>, UnreadAnswerEntity>()
    override suspend fun insertUnread(entity: UnreadAnswerEntity) { unread.putIfAbsent(entity.ownerUserId to entity.clientCaptureId, entity) }
    override suspend fun getUnread(ownerUserId: String): List<UnreadAnswerEntity> = unread.values.filter { it.ownerUserId == ownerUserId && !it.isRead }
    override suspend fun markAnswersRead(ownerUserId: String, conversationId: String, clientCaptureIds: List<String>) {
        unread.replaceAll { _, value -> if (value.ownerUserId == ownerUserId && value.conversationId == conversationId && value.clientCaptureId in clientCaptureIds) value.copy(isRead = true) else value }
    }
    override suspend fun markConversationRead(ownerUserId: String, conversationId: String) {
        unread.replaceAll { _, value -> if (value.ownerUserId == ownerUserId && value.conversationId == conversationId) value.copy(isRead = true) else value }
    }

    override suspend fun upsert(entity: PendingCaptureEntity) {
        rows[entity.clientCaptureId] = entity
    }

    override suspend fun getById(clientCaptureId: String): PendingCaptureEntity? =
        rows[clientCaptureId]

    override suspend fun getByOwnerAndStatuses(
        ownerUserId: String,
        statuses: List<String>,
    ): List<PendingCaptureEntity> =
        rows.values
            .filter { it.ownerUserId == ownerUserId && it.status in statuses }
            .sortedBy { it.createdAtEpochMs }

    override suspend fun getAll(): List<PendingCaptureEntity> =
        rows.values.sortedBy { it.createdAtEpochMs }

    override suspend fun updateStatus(
        clientCaptureId: String,
        status: String,
        lastError: String?,
    ) {
        val existing = rows[clientCaptureId] ?: return
        rows[clientCaptureId] = existing.copy(status = status, lastError = lastError)
    }

    override suspend fun updateStopPending(
        clientCaptureId: String,
        status: String,
        lastError: String?,
        transcript: String?,
    ) {
        val existing = rows[clientCaptureId] ?: return
        rows[clientCaptureId] = existing.copy(
            status = status,
            lastError = lastError,
            transcript = transcript,
            connectionId = null,
            connectionName = null,
        )
    }

    override suspend fun updateAuthPaused(
        clientCaptureId: String,
        status: String,
        lastError: String?,
        connectionId: String?,
        connectionName: String?,
    ) {
        val existing = rows[clientCaptureId] ?: return
        rows[clientCaptureId] = existing.copy(
            status = status,
            lastError = lastError,
            connectionId = connectionId,
            connectionName = connectionName,
        )
    }

    override suspend fun updateStatusForOwner(
        ownerUserId: String,
        fromStatus: String,
        toStatus: String,
        lastError: String?,
    ) {
        for ((id, entity) in rows) {
            if (entity.ownerUserId == ownerUserId && entity.status == fromStatus) {
                rows[id] = entity.copy(status = toStatus, lastError = lastError)
            }
        }
    }

    override suspend fun updateLegacyStatusForOwner(
        ownerUserId: String,
        fromStatus: String,
        toStatus: String,
        lastError: String?,
    ) {
        for ((id, entity) in rows) {
            if (entity.ownerUserId == ownerUserId && entity.status == fromStatus && entity.connectionId == null) {
                rows[id] = entity.copy(status = toStatus, lastError = lastError)
            }
        }
    }

    override suspend fun updateStatusForOwnerAndConnection(
        ownerUserId: String,
        fromStatus: String,
        toStatus: String,
        connectionId: String,
        lastError: String?,
    ) {
        for ((id, entity) in rows) {
            if (entity.ownerUserId == ownerUserId && entity.status == fromStatus && entity.connectionId == connectionId) {
                rows[id] = entity.copy(status = toStatus, lastError = lastError, connectionId = null, connectionName = null)
            }
        }
    }

    override suspend fun deleteById(clientCaptureId: String) {
        rows.remove(clientCaptureId)
    }

    override suspend fun countForOwnerAndStatuses(
        ownerUserId: String,
        statuses: List<String>,
    ): Int =
        rows.values.count { it.ownerUserId == ownerUserId && it.status in statuses }
}

class InMemoryAudioFiles {
    private val files = LinkedHashMap<String, ByteArray>()

    fun put(path: String, bytes: ByteArray = byteArrayOf(1, 2, 3, 4)) {
        files[path] = bytes
    }

    fun exists(path: String): Boolean = files.containsKey(path)

    val reader: (String) -> ByteArray? = { path -> files[path] }
    val deleter: (String) -> Unit = { path -> files.remove(path) }
}
