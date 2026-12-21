package com.wearosharness.settings

import android.content.Context
import com.wearosharness.BuildConfig
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import okhttp3.HttpUrl.Companion.toHttpUrl

/** User configurable capture and endpoint preferences. */
data class AppSettings(
    val workerEndpoint: String = normalizeEndpoint(BuildConfig.WORKER_BASE_URL),
    val legacyWorkerEndpoint: String = normalizeEndpoint(BuildConfig.WORKER_BASE_URL),
    val autoSend: Boolean = true,
    val autoCancel: Boolean = true,
    val silenceTimeoutMs: Long = 1_000L,
    val noSpeechTimeoutMs: Long = 2_000L,
    val haptics: Boolean = true,
    val memoryNotifications: Boolean = false,
    val autoRecordOnLaunch: Boolean = true,
    val sensitivity: Sensitivity = Sensitivity.NORMAL,
    val maxDurationSeconds: Int = 60,
)

enum class Sensitivity(val startProbability: Float, val holdProbability: Float) {
    LOW(0.70f, 0.45f), NORMAL(0.60f, 0.35f), HIGH(0.50f, 0.25f);
}

/** Preference backed settings store with a synchronous in-process snapshot for UI consumers. */
class SettingsStore(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences("app_settings", Context.MODE_PRIVATE)
    private val lock = sharedLock
    private val state = synchronized(lock) { sharedState ?: MutableStateFlow(loadAndInitialize()).also { sharedState = it } }
    val settings: Flow<AppSettings> = state.asStateFlow()
    val current: AppSettings get() = state.value

    fun update(transform: (AppSettings) -> AppSettings): AppSettings = synchronized(lock) {
        val previous = loadAndInitialize()
        val next = sanitize(transform(previous).copy(legacyWorkerEndpoint = previous.legacyWorkerEndpoint))
        persist(next)
        state.value = next
        next
    }

    fun setWorkerEndpoint(value: String): AppSettings = update { it.copy(workerEndpoint = normalizeEndpoint(value)) }
    fun restoreWorkerEndpointDefault(): AppSettings = update { it.copy(workerEndpoint = defaultEndpoint()) }

    private fun loadAndInitialize(): AppSettings = synchronized(lock) {
        val default = defaultEndpoint()
        val legacy = prefs.getString(KEY_LEGACY_ENDPOINT, null) ?: default
        val initial = AppSettings(
            workerEndpoint = prefs.getString(KEY_ENDPOINT, null)?.let { runCatching { normalizeEndpoint(it) }.getOrNull() } ?: default,
            legacyWorkerEndpoint = runCatching { normalizeEndpoint(legacy) }.getOrDefault(default),
            autoSend = prefs.getBoolean(KEY_AUTO_SEND, true), autoCancel = prefs.getBoolean(KEY_AUTO_CANCEL, true),
            silenceTimeoutMs = prefs.getLong(KEY_SILENCE, 1_000L), noSpeechTimeoutMs = prefs.getLong(KEY_NO_SPEECH, 2_000L),
            memoryNotifications = prefs.getBoolean(KEY_MEMORY_NOTIFICATIONS, false),
            haptics = prefs.getBoolean(KEY_HAPTICS, true), autoRecordOnLaunch = prefs.getBoolean(KEY_AUTO_RECORD, true),
            sensitivity = runCatching { Sensitivity.valueOf(prefs.getString(KEY_SENSITIVITY, "NORMAL")!!) }.getOrDefault(Sensitivity.NORMAL),
            maxDurationSeconds = prefs.getInt(KEY_MAX_DURATION, 60),
        ).let(::sanitize)
        persist(initial)
        initial
    }

    private fun sanitize(s: AppSettings) = s.copy(
        workerEndpoint = normalizeEndpoint(s.workerEndpoint), legacyWorkerEndpoint = normalizeEndpoint(s.legacyWorkerEndpoint),
        silenceTimeoutMs = s.silenceTimeoutMs.coerceIn(500L, 5_000L).let { ((it + 250L) / 500L) * 500L },
        noSpeechTimeoutMs = s.noSpeechTimeoutMs.coerceIn(1_000L, 10_000L).let { ((it + 500L) / 1_000L) * 1_000L },
        maxDurationSeconds = listOf(15, 30, 45, 60).minBy { kotlin.math.abs(it - s.maxDurationSeconds) },
    )
    private fun persist(s: AppSettings) {
        val saved = prefs.edit()
            .putString(KEY_ENDPOINT, s.workerEndpoint)
            .putString(KEY_LEGACY_ENDPOINT, s.legacyWorkerEndpoint)
            .putBoolean(KEY_AUTO_SEND, s.autoSend)
            .putBoolean(KEY_AUTO_CANCEL, s.autoCancel)
            .putLong(KEY_SILENCE, s.silenceTimeoutMs)
            .putLong(KEY_NO_SPEECH, s.noSpeechTimeoutMs)
            .putBoolean(KEY_MEMORY_NOTIFICATIONS, s.memoryNotifications)
            .putBoolean(KEY_HAPTICS, s.haptics)
            .putBoolean(KEY_AUTO_RECORD, s.autoRecordOnLaunch)
            .putString(KEY_SENSITIVITY, s.sensitivity.name)
            .putInt(KEY_MAX_DURATION, s.maxDurationSeconds)
            .commit()
        check(saved) { "Failed to persist settings" }
    }

    companion object {
        private val sharedLock = Any()
        private var sharedState: MutableStateFlow<AppSettings>? = null
        private const val KEY_ENDPOINT = "endpoint"
        private const val KEY_LEGACY_ENDPOINT = "legacy_endpoint"
        private const val KEY_AUTO_SEND = "auto_send"
        private const val KEY_AUTO_CANCEL = "auto_cancel"
        private const val KEY_SILENCE = "silence"
        private const val KEY_NO_SPEECH = "no_speech"
        private const val KEY_MEMORY_NOTIFICATIONS = "memory_notifications"
        private const val KEY_HAPTICS = "haptics"
        private const val KEY_AUTO_RECORD = "auto_record"
        private const val KEY_SENSITIVITY = "sensitivity"
        private const val KEY_MAX_DURATION = "max_duration"
        fun defaultEndpoint() = normalizeEndpoint(BuildConfig.WORKER_BASE_URL)
    }
}

fun normalizeEndpoint(value: String): String {
    val url = try { value.trim().toHttpUrl() } catch (_: IllegalArgumentException) {
        throw IllegalArgumentException("Enter a valid HTTP or HTTPS endpoint")
    }
    require(url.username.isEmpty() && url.password.isEmpty() && url.query == null && url.fragment == null) { "Enter a valid HTTP or HTTPS endpoint" }
    val host = url.host
    val octets = host.split('.').mapNotNull { it.toIntOrNull() }
    val privateIpv4 = octets.size == 4 && octets.all { it in 0..255 } && (
        octets[0] == 10 || octets[0] == 127 ||
            (octets[0] == 172 && octets[1] in 16..31) ||
            (octets[0] == 192 && octets[1] == 168) ||
            (octets[0] == 169 && octets[1] == 254)
        )
    val isBuildDefault = runCatching { BuildConfig.WORKER_BASE_URL.trim().toHttpUrl() == url }.getOrDefault(false)
    require(url.isHttps || host == "localhost" || host == "::1" || privateIpv4 || isBuildDefault) {
        "Use HTTPS except for local development endpoints"
    }
    return url.toString().trimEnd('/')
}
