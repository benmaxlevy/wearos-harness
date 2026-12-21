package com.wearosharness.push

import android.app.Application

class WearApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        FirebaseTokenProvider.messaging(this)
    }
}
