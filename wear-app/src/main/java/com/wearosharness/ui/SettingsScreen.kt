package com.wearosharness.ui

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.core.app.NotificationManagerCompat
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import com.wearosharness.settings.normalizeEndpoint
import com.wearosharness.settings.SettingsStore
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.rotary.onRotaryScrollEvent
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.ScalingLazyColumn
import androidx.wear.compose.foundation.lazy.rememberScalingLazyListState
import androidx.wear.compose.material.*
import com.wearosharness.settings.AppSettings
import com.wearosharness.settings.Sensitivity
import kotlinx.coroutines.launch

@Composable
fun SettingsScreen(settings: AppSettings, onBack: () -> Unit, onUpdate: ((AppSettings) -> AppSettings) -> Unit,
                   onEndpointSave: (String) -> Unit, onEndpointTest: (String, (Boolean, String) -> Unit) -> Unit,
                   onRestoreDefaults: () -> Unit, onRelink: () -> Unit, canRelink: Boolean = true) {
    val context = LocalContext.current
    var permissionAvailable by remember { mutableStateOf(NotificationManagerCompat.from(context).areNotificationsEnabled()) }
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) permissionAvailable = NotificationManagerCompat.from(context).areNotificationsEnabled()
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    val permissionRequest = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        permissionAvailable = granted && NotificationManagerCompat.from(context).areNotificationsEnabled()
        if (permissionAvailable) onUpdate { it.copy(memoryNotifications = true) }
    }
    var page by remember { mutableStateOf("main") }
    var endpoint by remember(settings.workerEndpoint) { mutableStateOf(settings.workerEndpoint) }
    var testStatus by remember { mutableStateOf<String?>(null) }
    var testOk by remember { mutableStateOf(false) }
    var testing by remember { mutableStateOf(false) }
    var testGeneration by remember { mutableIntStateOf(0) }
    var confirmEndpoint by remember { mutableStateOf(false) }
    var confirmDefaults by remember { mutableStateOf(false) }
    val list = key(page) { rememberScalingLazyListState() }; val scope = rememberCoroutineScope(); val focus = remember { FocusRequester() }
    LaunchedEffect(page) { focus.requestFocus() }
    BackHandler { when { confirmEndpoint -> confirmEndpoint = false; confirmDefaults -> confirmDefaults = false; page != "main" -> page = "main"; else -> onBack() } }
    Scaffold(positionIndicator = { PositionIndicator(scalingLazyListState = list) }) {
        ScalingLazyColumn(state = list, modifier = Modifier.fillMaxSize().focusRequester(focus)
            .onRotaryScrollEvent { scope.launch { list.scrollBy(it.verticalScrollPixels) }; true }.focusable()
            .background(WearPalette.Background).padding(horizontal = 20.dp), horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(5.dp)) {
            item { Text(if (page == "main") "Settings" else "Endpoint", fontSize = 19.sp, fontWeight = FontWeight.Medium, color = WearPalette.TextPrimary) }
            if (page == "main") {
                item { SettingRow("Auto-send", settings.autoSend) { onUpdate { s -> s.copy(autoSend = !s.autoSend) } } }
                item { SettingRow("Auto-cancel", settings.autoCancel) { onUpdate { s -> s.copy(autoCancel = !s.autoCancel) } } }
                item { ChoiceRow("Silence", "${settings.silenceTimeoutMs / 1000.0}s", { onUpdate { s -> s.copy(silenceTimeoutMs = (s.silenceTimeoutMs - 500).coerceAtLeast(500)) } }, { onUpdate { s -> s.copy(silenceTimeoutMs = (s.silenceTimeoutMs + 500).coerceAtMost(5000)) } }) }
                item { ChoiceRow("No speech", "${settings.noSpeechTimeoutMs / 1000}s", { onUpdate { s -> s.copy(noSpeechTimeoutMs = (s.noSpeechTimeoutMs - 1000).coerceAtLeast(1000)) } }, { onUpdate { s -> s.copy(noSpeechTimeoutMs = (s.noSpeechTimeoutMs + 1000).coerceAtMost(10000)) } }) }
                item { ChoiceRow("Max duration", "${settings.maxDurationSeconds}s", { onUpdate { s -> s.copy(maxDurationSeconds = (listOf(15,30,45,60).lastOrNull { it < s.maxDurationSeconds } ?: 15)) } }, { onUpdate { s -> s.copy(maxDurationSeconds = (listOf(15,30,45,60).firstOrNull { it > s.maxDurationSeconds } ?: 60)) } }) }
                item { SettingRow("Memory notifications", settings.memoryNotifications && permissionAvailable && com.wearosharness.push.FirebaseTokenProvider.isConfigured) {
                    permissionAvailable = NotificationManagerCompat.from(context).areNotificationsEnabled()
                    when {
                        !com.wearosharness.push.FirebaseTokenProvider.isConfigured -> onUpdate { it.copy(memoryNotifications = false) }
                        !settings.memoryNotifications && permissionAvailable -> onUpdate { it.copy(memoryNotifications = true) }
                        settings.memoryNotifications && !permissionAvailable && Build.VERSION.SDK_INT >= 33 -> permissionRequest.launch(Manifest.permission.POST_NOTIFICATIONS)
                        settings.memoryNotifications && !permissionAvailable -> context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")))
                        else -> onUpdate { it.copy(memoryNotifications = false) }
                    }
                } }
                if (!com.wearosharness.push.FirebaseTokenProvider.isConfigured) item { Text("Notifications unavailable: Firebase is not configured", color = WearPalette.Warning, textAlign = TextAlign.Center, fontSize = 12.sp) }
                if (!permissionAvailable) item { WearPillButton("Notification settings", {
                    context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")))
                }) }
                item { SettingRow("Haptics", settings.haptics) { onUpdate { s -> s.copy(haptics = !s.haptics) } } }
                item { SettingRow("Auto-record on gesture", settings.autoRecordOnLaunch) { onUpdate { s -> s.copy(autoRecordOnLaunch = !s.autoRecordOnLaunch) } } }
                item { ChoiceRow("Sensitivity", settings.sensitivity.name.lowercase().replaceFirstChar { it.uppercase() }, { onUpdate { s -> s.copy(sensitivity = Sensitivity.entries[(s.sensitivity.ordinal + 2) % 3]) } }, { onUpdate { s -> s.copy(sensitivity = Sensitivity.entries[(s.sensitivity.ordinal + 1) % 3]) } }) }
                item { WearPillButton("Worker endpoint", { endpoint = settings.workerEndpoint; page = "endpoint" }) }
                item { WearPillButton("Relink watch", onRelink, enabled = canRelink) }
                item { WearPillButton("Restore defaults", { confirmDefaults = true }) }
                item { WearTextButton("Back", onBack) }
            } else {
                item { BasicTextField(value = endpoint, onValueChange = { endpoint = it; testStatus = null; testing = false; testGeneration++ }, singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri), textStyle = TextStyle(color = WearPalette.TextPrimary, fontSize = 14.sp), cursorBrush = SolidColor(WearPalette.Primary), modifier = Modifier.fillMaxWidth().background(WearPalette.Surface, RoundedCornerShape(12.dp)).padding(12.dp)) }
                item { WearPillButton("Test connection", { val tested = endpoint; val generation = ++testGeneration; testing = true; testStatus = "Testing…"; onEndpointTest(tested) { ok, message -> if (generation == testGeneration && endpoint == tested) { testing = false; testOk = ok; testStatus = message } } }, enabled = !testing && runCatching { normalizeEndpoint(endpoint) }.isSuccess) }
                testStatus?.let { status -> item { Text(status, color = if (testOk) WearPalette.Success else WearPalette.Warning, textAlign = TextAlign.Center) } }
                item { WearPillButton("Save", { if (normalizeEndpoint(endpoint) == normalizeEndpoint(settings.workerEndpoint)) page = "main" else confirmEndpoint = true }, enabled = runCatching { normalizeEndpoint(endpoint) }.isSuccess) }
                item { WearPillButton("Reset endpoint", { endpoint = SettingsStore.defaultEndpoint(); testStatus = null; testing = false; testGeneration++ }) }
                item { WearTextButton("Back", { page = "main" }) }
            }
        }
    }
    if (confirmEndpoint) Alert("Change server?", "You will need to link this watch again.", "Save", "Cancel", { confirmEndpoint = false; onEndpointSave(normalizeEndpoint(endpoint)); page = "main" }, { confirmEndpoint = false })
    if (confirmDefaults) Alert("Restore defaults?", "Settings and server will be restored.", "Restore", "Cancel", { confirmDefaults = false; onRestoreDefaults() }, { confirmDefaults = false })
}

@Composable private fun SettingRow(label: String, value: Boolean, click: () -> Unit) { Row(Modifier.fillMaxWidth().background(WearPalette.Surface, RoundedCornerShape(18.dp)).clickable(onClick = click).padding(12.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) { Text(label, modifier = Modifier.weight(1f).padding(end = 8.dp), color = WearPalette.TextPrimary, fontSize = 13.sp); Text(if (value) "On" else "Off", color = if (value) WearPalette.Primary else WearPalette.TextSecondary, fontWeight = FontWeight.Bold, maxLines = 1, softWrap = false) } }
@Composable
private fun ChoiceRow(label: String, value: String, minus: () -> Unit, plus: () -> Unit) {
    Column(
        modifier = Modifier.fillMaxWidth().background(WearPalette.Surface, RoundedCornerShape(18.dp)).padding(8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(label, color = WearPalette.TextSecondary, fontSize = 12.sp)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
            Box(Modifier.size(48.dp).semantics { contentDescription = "Decrease $label" }.clickable(onClick = minus), contentAlignment = Alignment.Center) {
                Text("−", color = WearPalette.Primary, fontSize = 20.sp)
            }
            Text(value, color = WearPalette.TextPrimary, textAlign = TextAlign.Center)
            Box(Modifier.size(48.dp).semantics { contentDescription = "Increase $label" }.clickable(onClick = plus), contentAlignment = Alignment.Center) {
                Text("+", color = WearPalette.Primary, fontSize = 20.sp)
            }
        }
    }
}
@Composable private fun Alert(title: String, message: String, yes: String, no: String, confirm: () -> Unit, dismiss: () -> Unit) {
    androidx.compose.ui.window.Dialog(onDismissRequest = dismiss) {
        Column(Modifier.background(WearPalette.Surface, RoundedCornerShape(20.dp)).padding(16.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            Text(title, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
            Text(message, textAlign = TextAlign.Center, fontSize = 12.sp)
            WearPillButton(yes, confirm, isPrimary = true)
            WearTextButton(no, dismiss)
        }
    }
}
