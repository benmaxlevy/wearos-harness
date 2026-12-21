package com.wearosharness.push

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.wearosharness.ui.CaptureActivity

internal data class MemoryPush(val eventId: String, val generation: String)
internal fun parseMemoryPush(data: Map<String, String>): MemoryPush? {
    if (data["type"] != "memory_notification") return null
    val event = data["event_id"] ?: return null
    val generation = data["generation"] ?: return null
    val valid = Regex("[A-Za-z0-9_-]{1,128}")
    if (!valid.matches(event) || !valid.matches(generation)) return null
    return MemoryPush(event, generation)
}

internal fun shouldDeliver(push: MemoryPush, active: String?, alreadySeen: Boolean): Boolean =
    active == push.generation && !alreadySeen

fun cancelObsoleteMemoryNotifications(context: Context) {
    val active = activeGeneration(context)
    val manager = NotificationManagerCompat.from(context)
    context.getSharedPreferences("memory_push_dedupe", Context.MODE_PRIVATE).all.keys.forEach { key ->
        if (active == null || !key.startsWith("$active:")) manager.cancel(key, 1)
    }
}

internal object MemoryPushReceiver {
    private val lock = Any()
    private const val CHANNEL = "memory_notifications"
    fun receive(context: Context, data: Map<String, String>): Unit = synchronized(lock) {
        val push = parseMemoryPush(data) ?: return
        if (activeGeneration(context) != push.generation) return
        val prefs = context.getSharedPreferences("memory_push_dedupe", Context.MODE_PRIVATE)
        val key = push.generation + ":" + push.eventId
        if (!shouldDeliver(push, activeGeneration(context), prefs.contains(key))) return
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "Memory notifications", NotificationManager.IMPORTANCE_DEFAULT))
        val intent = Intent(context, CaptureActivity::class.java).setAction(ACTION_REVIEW)
            .setData(Uri.Builder().scheme("wear-memory").authority("review").appendPath(push.generation).appendPath(push.eventId).build())
            .putExtra(EXTRA_EVENT, push.eventId).putExtra(EXTRA_GENERATION, push.generation)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val pending = PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val notification = NotificationCompat.Builder(context, CHANNEL).setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle("New memory saved").setContentText("Tap to review")
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setOnlyAlertOnce(true).setAutoCancel(true).setContentIntent(pending).build()
        if (activeGeneration(context) != push.generation) return
        try { NotificationManagerCompat.from(context).notify(key, 1, notification) } catch (_: SecurityException) { return }
        val now = System.currentTimeMillis()
        val edit = prefs.edit()
        prefs.all.entries.sortedBy { (it.value as? Long) ?: 0L }.forEachIndexed { index, entry ->
            if (now - ((entry.value as? Long) ?: 0L) > 30L * 24 * 60 * 60 * 1000 || index < prefs.all.size - 499) edit.remove(entry.key)
        }
        edit.putLong(key, now).commit()
        Unit
    }
}

const val ACTION_REVIEW = "com.wearosharness.REVIEW_MEMORY"
const val EXTRA_EVENT = "memory_event"
const val EXTRA_GENERATION = "memory_generation"
