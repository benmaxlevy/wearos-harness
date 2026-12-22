package com.wearosharness.ui

import com.wearosharness.auth.StoredDeviceCredential
import com.wearosharness.network.PairingPollResult
import com.wearosharness.network.PairingStartResult
import com.wearosharness.network.WorkerApiClient
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.isActive

/** Runs the pairing protocol; the controller retains ownership of relinked account state. */
internal class PairingSession(
    private val apiClient: WorkerApiClient,
    private val deviceLabel: String,
    private val nowIsoProvider: () -> String,
    private val delayProvider: suspend (Long) -> Unit,
    private val _state: MutableStateFlow<CaptureState>,
    private val onLinked: suspend (StoredDeviceCredential) -> CaptureState,
) {
    /**
     * Runs one pairing attempt (`POST /pairing/start`) and polls (`POST /pairing/poll`)
     * until linked, expired/revoked, or cancelled.
     */
    suspend fun run(): CaptureState {
        _state.value = CaptureState.LinkRequired(
            setupUrl = apiClient.setupPageUrl,
            pairingCode = null,
            statusMessage = "Requesting pairing code...",
            isLoading = true,
            isExpired = false,
            errorMessage = null,
        )

        val started = when (val startResult = apiClient.startPairing(deviceLabel)) {
            is PairingStartResult.Started -> startResult
            is PairingStartResult.RateLimited -> {
                _state.value = CaptureState.LinkRequired(
                    setupUrl = apiClient.setupPageUrl,
                    pairingCode = null,
                    statusMessage = "Rate limited",
                    isLoading = false,
                    isExpired = false,
                    errorMessage = startResult.displaySummary,
                )
                return _state.value
            }
            is PairingStartResult.Error -> {
                _state.value = CaptureState.LinkRequired(
                    setupUrl = apiClient.setupPageUrl,
                    pairingCode = null,
                    statusMessage = "Unable to reach Worker",
                    isLoading = false,
                    isExpired = false,
                    errorMessage = startResult.message,
                )
                return _state.value
            }
        }

        _state.value = CaptureState.LinkRequired(
            setupUrl = started.setupUrl,
            pairingCode = started.userCode,
            statusMessage = "Enter code on setup page",
            isLoading = false,
            isExpired = false,
            errorMessage = null,
        )

        val pollDelayMs = (started.intervalSeconds * 1000L).coerceAtLeast(100L)
        while (currentCoroutineContext().isActive) {
            delayProvider(pollDelayMs)

            when (val poll = apiClient.pollPairing(started.attemptId, started.pollSecret)) {
                is PairingPollResult.Pending -> {
                    _state.value = CaptureState.LinkRequired(
                        setupUrl = started.setupUrl,
                        pairingCode = started.userCode,
                        statusMessage = "Waiting for browser approval...",
                        isLoading = false,
                        isExpired = false,
                        errorMessage = null,
                    )
                }

                is PairingPollResult.Linked -> {
                    val credential = StoredDeviceCredential(
                        deviceToken = poll.deviceToken,
                        userId = poll.userId,
                        deviceId = poll.deviceId,
                        label = poll.label.ifBlank { deviceLabel },
                        linkedAtIso = nowIsoProvider(),
                    )
                    return onLinked(credential)
                }

                is PairingPollResult.Expired -> {
                    _state.value = CaptureState.LinkRequired(
                        setupUrl = started.setupUrl,
                        pairingCode = started.userCode,
                        statusMessage = "Code expired",
                        isLoading = false,
                        isExpired = true,
                        errorMessage = poll.displaySummary,
                    )
                    return _state.value
                }

                is PairingPollResult.Revoked -> {
                    _state.value = CaptureState.LinkRequired(
                        setupUrl = started.setupUrl,
                        pairingCode = started.userCode,
                        statusMessage = "Device removed",
                        isLoading = false,
                        isExpired = true,
                        errorMessage = poll.displaySummary,
                    )
                    return _state.value
                }

                is PairingPollResult.UnauthorizedOrNotFound -> {
                    _state.value = CaptureState.LinkRequired(
                        setupUrl = started.setupUrl,
                        pairingCode = started.userCode,
                        statusMessage = "Pairing code invalid",
                        isLoading = false,
                        isExpired = true,
                        errorMessage = poll.displaySummary,
                    )
                    return _state.value
                }

                is PairingPollResult.TransientError -> {
                    _state.value = CaptureState.LinkRequired(
                        setupUrl = started.setupUrl,
                        pairingCode = started.userCode,
                        statusMessage = "Retrying connection...",
                        isLoading = false,
                        isExpired = false,
                        errorMessage = null,
                    )
                }
            }
        }

        throw CancellationException("Pairing cancelled")
    }

}
