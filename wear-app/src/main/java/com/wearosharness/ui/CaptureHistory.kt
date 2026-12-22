package com.wearosharness.ui

import com.wearosharness.auth.DeviceCredentialStore
import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.data.CaptureQueueManager
import com.wearosharness.data.UnreadAnswerEntity
import com.wearosharness.network.HistoryResult
import com.wearosharness.network.WorkerApiClient
import kotlinx.coroutines.flow.MutableStateFlow

/** Owns history request generations; the parent owns navigation and account transitions. */
internal class CaptureHistory(
    private val apiClient: WorkerApiClient,
    private val credentialStore: DeviceCredentialStore,
    private val queueManager: CaptureQueueManager,
    private val _state: MutableStateFlow<CaptureState>,
    private val setUnread: (List<UnreadAnswerEntity>) -> Unit,
    private val onUnauthorized: suspend (String) -> Unit,
) {
    private var historyGeneration = 0

    fun invalidate() { historyGeneration++ }

    suspend fun openHistory(credential: StoredDeviceCredential, existing: CaptureState.HistoryList?) {
        val generation = ++historyGeneration
        _state.value = existing?.copy(loadingMore = true, pageError = false) ?: CaptureState.HistoryLoading
        val result = apiClient.listConversations(credential.deviceToken, existing?.nextCursor)
        val unread = queueManager.unreadForUser(credential.userId)
        if (!isCurrentHistoryRequest(generation, credential.deviceToken)) return
        setUnread(unread)
        when (result) {
            is HistoryResult.Success -> _state.value = CaptureState.HistoryList(
                (existing?.conversations.orEmpty() + result.value.conversations).distinctBy { it.id }, result.value.nextCursor,
                unreadConversationIds = unread.map { it.conversationId }.toSet())
            HistoryResult.Unauthorized -> onUnauthorized(credential.userId)
            else -> _state.value = existing?.copy(loadingMore = false, pageError = true) ?: CaptureState.HistoryUnavailable()
        }
    }

    suspend fun openConversation(credential: StoredDeviceCredential, id: String) {
        val generation = ++historyGeneration
        _state.value = CaptureState.HistoryLoading
        val result = apiClient.getConversation(credential.deviceToken, id)
        if (!isCurrentHistoryRequest(generation, credential.deviceToken)) return
        when (result) {
            is HistoryResult.Success -> {
                val answer = historyAnswer(result.value)
                if (answer != null) {
                    queueManager.markAnswersRead(credential.userId, result.value.id, answer.historyTurns.map { it.clientCaptureId })
                    val unread = queueManager.unreadForUser(credential.userId)
                    if (!isCurrentHistoryRequest(generation, credential.deviceToken)) return
                    setUnread(unread)
                }
                _state.value = answer ?: CaptureState.ConversationUnavailable
            }
            HistoryResult.Unauthorized -> onUnauthorized(credential.userId)
            HistoryResult.NotFound -> {
                queueManager.markConversationRead(credential.userId, id)
                val unread = queueManager.unreadForUser(credential.userId)
                if (!isCurrentHistoryRequest(generation, credential.deviceToken)) return
                setUnread(unread)
                _state.value = CaptureState.ConversationUnavailable
            }
            HistoryResult.Unavailable -> _state.value = CaptureState.HistoryUnavailable(id)
        }
    }

    /** History responses may publish only while their generation and account token still match. */
    private fun isCurrentHistoryRequest(generation: Int, deviceToken: String): Boolean =
        generation == historyGeneration && credentialStore.getCredential()?.deviceToken == deviceToken
}
