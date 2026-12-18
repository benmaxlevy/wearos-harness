package com.wearosharness.data

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

@Database(
    entities = [PendingCaptureEntity::class, UnreadAnswerEntity::class],
    version = 4,
    exportSchema = false,
)
abstract class AppDatabase : RoomDatabase() {
    abstract fun pendingCaptureDao(): PendingCaptureDao

    companion object {
        @Volatile
        private var instance: AppDatabase? = null

        fun getInstance(context: Context): AppDatabase =
            instance ?: synchronized(this) {
                instance ?: Room.databaseBuilder(
                    context.applicationContext,
                    AppDatabase::class.java,
                    "wearos_harness.db",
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
                }).build().also { instance = it }
            }
    }
}
