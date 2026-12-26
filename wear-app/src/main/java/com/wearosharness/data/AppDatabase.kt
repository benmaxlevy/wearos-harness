package com.wearosharness.data

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

@Database(
    entities = [PendingCaptureEntity::class, UnreadAnswerEntity::class],
    version = 5,
    exportSchema = false,
)
abstract class AppDatabase : RoomDatabase() {
    abstract fun pendingCaptureDao(): PendingCaptureDao

    companion object {
        fun getInstance(context: Context): AppDatabase = getInstance(context, null)

        @Synchronized
        fun getInstance(context: Context, endpoint: String?): AppDatabase {
            val dbName = endpoint?.let { "wearos_harness_${endpointNamespace(it)}.db" } ?: "wearos_harness.db"
            return instances[dbName] ?: Room.databaseBuilder(
                    context.applicationContext,
                    AppDatabase::class.java,
                    dbName,
                ).addMigrations(object : Migration(1, 2) {
                    override fun migrate(db: SupportSQLiteDatabase) {
                        db.execSQL("ALTER TABLE pending_captures ADD COLUMN previousClientCaptureId TEXT")
                    }
                }, object : Migration(2, 3) {
                    override fun migrate(db: SupportSQLiteDatabase) {
                        db.execSQL("CREATE TABLE IF NOT EXISTS unread_answers (ownerUserId TEXT NOT NULL, clientCaptureId TEXT NOT NULL, conversationId TEXT NOT NULL, isRead INTEGER NOT NULL, PRIMARY KEY(ownerUserId, clientCaptureId))")
                    }
                }, object : Migration(3, 4) {
                    override fun migrate(db: SupportSQLiteDatabase) {
                        db.execSQL("ALTER TABLE pending_captures ADD COLUMN connectionId TEXT")
                        db.execSQL("ALTER TABLE pending_captures ADD COLUMN connectionName TEXT")
                    }
                }, object : Migration(4, 5) {
                    override fun migrate(db: SupportSQLiteDatabase) {
                        db.execSQL("ALTER TABLE pending_captures ADD COLUMN transcript TEXT")
                    }
                }).build().also { instances[dbName] = it }
        }

        private val instances = mutableMapOf<String, AppDatabase>()

        private fun endpointNamespace(endpoint: String): String =
            java.security.MessageDigest.getInstance("SHA-256").digest(endpoint.toByteArray())
                .take(12).joinToString("") { "%02x".format(it) }
    }
}
