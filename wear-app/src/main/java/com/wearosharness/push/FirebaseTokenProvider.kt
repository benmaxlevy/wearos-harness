package com.wearosharness.push

import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.wearosharness.BuildConfig

/** Firebase is initialized only when all environment-specific settings are present. */
object FirebaseTokenProvider {
    val isConfigured: Boolean get() = listOf(BuildConfig.FIREBASE_APPLICATION_ID, BuildConfig.FIREBASE_API_KEY,
                BuildConfig.FIREBASE_PROJECT_ID, BuildConfig.FIREBASE_SENDER_ID).all { it.isNotBlank() }

    fun messaging(context: Context): FirebaseMessaging? {
        if (!isConfigured) return null
        return runCatching {
            FirebaseApp.getApps(context).firstOrNull { it.name == FirebaseApp.DEFAULT_APP_NAME }
                ?: FirebaseApp.initializeApp(context.applicationContext, FirebaseOptions.Builder()
                    .setApplicationId(BuildConfig.FIREBASE_APPLICATION_ID)
                    .setApiKey(BuildConfig.FIREBASE_API_KEY)
                    .setProjectId(BuildConfig.FIREBASE_PROJECT_ID)
                    .setGcmSenderId(BuildConfig.FIREBASE_SENDER_ID)
                    .build())
            FirebaseMessaging.getInstance()
        }.getOrNull()
    }

    fun currentToken(context: Context, callback: (String?) -> Unit) {
        val messaging = messaging(context) ?: return callback(null)
        messaging.token.addOnCompleteListener { task -> callback(if (task.isSuccessful) task.result else null) }
    }
}

/** Called by FCM when a token changes; reconciliation will consume this signal. */
class PushMessagingService : FirebaseMessagingService() {
    override fun onMessageReceived(message: com.google.firebase.messaging.RemoteMessage) {
        MemoryPushReceiver.receive(applicationContext, message.data)
    }
    override fun onNewToken(token: String) {
        PushRegistrationWorker.invalidate(applicationContext)
    }
}
