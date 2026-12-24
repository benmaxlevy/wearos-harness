package com.wearosharness.ui

import androidx.activity.compose.BackHandler
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.wear.compose.material.Text
import com.wearosharness.data.RuntimeEndpointFactory
import com.wearosharness.network.HistoryResult
import com.wearosharness.network.NotificationMemory
import com.wearosharness.push.activeGeneration
import com.wearosharness.settings.SettingsStore
import java.util.UUID

@Composable
fun MemoryReviewScreen(eventId: String, generation: String, onBack: () -> Unit) {
    val context = LocalContext.current.applicationContext
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val settingsStore = remember(context) { SettingsStore(context) }
    val settings by settingsStore.settings.collectAsState(initial = settingsStore.current)
    val endpoint = remember(settings.workerEndpoint) { RuntimeEndpointFactory(context).forSettings(settings) }
    var authorizationRevision by remember(endpoint) { mutableIntStateOf(0) }
    val credential = remember(endpoint, authorizationRevision) { endpoint.credentialStore.getCredential() }
    fun authorized(): Boolean = lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) &&
        activeGeneration(context) == generation && settingsStore.current.workerEndpoint == endpoint.endpoint &&
        credential != null && endpoint.credentialStore.getCredential() == credential

    val controller = remember(eventId, generation, endpoint, credential) {
        MemoryReviewController(
            scope = scope,
            authorized = ::authorized,
            fetch = { credential?.let { endpoint.apiClient.getMemoryNotification(it.deviceToken, eventId) } ?: HistoryResult.Unauthorized },
            forget = { memory ->
                if (credential == null) HistoryResult.Unauthorized else {
                    val id = memoryMutationId(endpoint.endpoint, credential.deviceId, eventId, memory.id, memory.version)
                    endpoint.apiClient.forgetNotificationMemory(credential.deviceToken, eventId, memory.id, memory.version, id)
                }
            },
        )
    }
    val state by controller.state.collectAsState()
    var confirm by remember(eventId, generation, controller) { mutableStateOf<NotificationMemory?>(null) }

    DisposableEffect(lifecycle, controller) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE) { controller.invalidate(); confirm = null }
            if (event == Lifecycle.Event.ON_RESUME) controller.refresh()
        }
        lifecycle.addObserver(observer)
        if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) controller.refresh()
        onDispose { controller.invalidate(); lifecycle.removeObserver(observer) }
    }
    LaunchedEffect(controller, endpoint) {
        observeReviewAuthorization(
            changes = memoryReviewAuthorizationChanges(context, settingsStore, endpoint.credentialStore),
            authorized = ::authorized,
            onInvalidated = {
                controller.invalidate()
                confirm = null
            },
            onRestored = controller::refresh,
            onChange = { authorizationRevision++ },
        )
    }
    val selected = confirm?.takeIf { authorized() }
    BackHandler { if (selected != null) confirm = null else onBack() }
    if (selected == null) {
        WearScrollableColumn(horizontalPadding = 32.dp, verticalPadding = 40.dp, spacing = 10.dp) {
            Text(state.status, color = WearPalette.TextPrimary, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
            if (authorized()) state.rows.forEach { memory ->
                Text(memory.content, color = WearPalette.TextPrimary, fontSize = 14.sp, textAlign = TextAlign.Center)
                WearPillButton("Forget", { confirm = memory }, enabled = !state.busy)
            }
            if (!state.busy) WearPillButton("Refresh", controller::refresh)
            WearTextButton("Back", onBack)
        }
    } else {
        WearScrollableColumn(horizontalPadding = 32.dp, verticalPadding = 40.dp, spacing = 10.dp) {
            Text("Forget this memory?", color = WearPalette.TextPrimary, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
            WearPillButton("Forget", { confirm = null; controller.forget(selected) }, enabled = !state.busy, isPrimary = true)
            WearTextButton("Cancel", { confirm = null })
        }
    }
}

internal fun memoryMutationId(endpoint: String, device: String, event: String, memory: String, version: Long): String =
    UUID.nameUUIDFromBytes("$endpoint|$device|$event|$memory|$version".toByteArray()).toString()
