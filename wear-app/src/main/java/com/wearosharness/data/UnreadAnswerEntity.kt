package com.wearosharness.data

import androidx.room.Entity

@Entity(tableName = "unread_answers", primaryKeys = ["ownerUserId", "clientCaptureId"])
data class UnreadAnswerEntity(
    val ownerUserId: String,
    val clientCaptureId: String,
    val conversationId: String,
    val isRead: Boolean = false,
)
