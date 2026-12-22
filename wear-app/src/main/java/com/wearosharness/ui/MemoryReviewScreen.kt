package com.wearosharness.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.wear.compose.material.Text
import com.wearosharness.data.RuntimeEndpointFactory
import com.wearosharness.network.HistoryResult
import com.wearosharness.network.NotificationMemory
import com.wearosharness.push.activeGeneration
import com.wearosharness.settings.SettingsStore
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import java.util.UUID

@Composable
fun MemoryReviewScreen(eventId: String, generation: String, onBack: () -> Unit) {
    val context = LocalContext.current.applicationContext
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var rows by remember(eventId, generation) { mutableStateOf<List<NotificationMemory>>(emptyList()) }
    var status by remember(eventId, generation) { mutableStateOf("Loading…") }
    var confirm by remember(eventId, generation) { mutableStateOf<NotificationMemory?>(null) }
    var busy by remember(eventId, generation) { mutableStateOf(false) }
    val settings = SettingsStore(context).current
    val endpoint = remember(settings.workerEndpoint) { RuntimeEndpointFactory(context).forSettings(settings) }
    val credential = endpoint.credentialStore.getCredential()
    fun authorized(): Boolean = lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) && activeGeneration(context) == generation && SettingsStore(context).current.workerEndpoint == endpoint.endpoint && credential != null && endpoint.credentialStore.getCredential() == credential
    suspend fun refresh() {
        if (!authorized()) { rows = emptyList(); status = "Notification unavailable"; return }
        busy = true; status = "Loading…"
        val result = endpoint.apiClient.getMemoryNotification(credential!!.deviceToken, eventId)
        busy = false
        if (!authorized()) { rows = emptyList(); status = "Notification unavailable"; return }
        when (result) {
            is HistoryResult.Success -> { rows = result.value; status = if (rows.isEmpty()) "No memories available" else "Saved memories" }
            HistoryResult.Unauthorized -> { rows = emptyList(); status = "Link watch again to review" }
            HistoryResult.NotFound -> { rows = emptyList(); status = "Notification expired or unavailable" }
            HistoryResult.Unavailable -> { rows = emptyList(); status = "Could not load. Try again." }
        }
    }
    DisposableEffect(lifecycle, eventId, generation) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE) { rows = emptyList(); confirm = null }
            if (event == Lifecycle.Event.ON_RESUME) scope.launch { refresh() }
        }
        lifecycle.addObserver(observer)
        if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) scope.launch { refresh() }
        onDispose { lifecycle.removeObserver(observer) }
    }
    LaunchedEffect(eventId, generation) {
        while (isActive) {
            if (!authorized()) { rows = emptyList(); confirm = null }
            delay(1000)
        }
    }
    val selected = confirm?.takeIf { authorized() }
    BackHandler { if (selected != null) confirm = null else onBack() }
    if (selected == null) {
        WearScrollableColumn(horizontalPadding = 32.dp, verticalPadding = 40.dp, spacing = 10.dp) {
            Text(status, color = WearPalette.TextPrimary, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
            if (authorized()) rows.forEach { memory ->
                Text(memory.content, color = WearPalette.TextPrimary, fontSize = 14.sp, textAlign = TextAlign.Center)
                WearPillButton("Forget", { confirm = memory }, enabled = !busy)
            }
            if (!busy) WearPillButton("Refresh", { scope.launch { refresh() } })
            WearTextButton("Back", onBack)
        }
    } else {
        val memory = selected
        WearScrollableColumn(horizontalPadding = 32.dp, verticalPadding = 40.dp, spacing = 10.dp) {
                Text("Forget this memory?", color = WearPalette.TextPrimary, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
                WearPillButton("Forget", {
                    confirm = null
                    scope.launch {
                        if (!authorized()) { rows = emptyList(); status = "Notification unavailable"; return@launch }
                        busy = true
                        val id = memoryMutationId(endpoint.endpoint, credential!!.deviceId, eventId, memory.id, memory.version)
                        val result = endpoint.apiClient.forgetNotificationMemory(credential.deviceToken, eventId, memory.id, memory.version, id)
                        busy = false
                        if (!authorized()) { rows = emptyList(); status = "Notification unavailable"; return@launch }
                        when (result) {
                            is HistoryResult.Success -> { rows = rows.filterNot { it.id == memory.id }; status = if (rows.isEmpty()) "No memories available" else "Saved memories" }
                            HistoryResult.NotFound -> refresh()
                            HistoryResult.Unauthorized -> { rows = emptyList(); status = "Link watch again to review" }
                            HistoryResult.Unavailable -> status = "Could not forget. Try again."
                        }
                    }
                }, enabled = !busy, isPrimary = true)
                WearTextButton("Cancel", { confirm = null })
        }
    }
}

internal fun memoryMutationId(endpoint: String, device: String, event: String, memory: String, version: Long): String =
    UUID.nameUUIDFromBytes("$endpoint|$device|$event|$memory|$version".toByteArray()).toString()
