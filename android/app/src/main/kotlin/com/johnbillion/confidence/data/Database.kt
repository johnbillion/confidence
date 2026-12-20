package com.johnbillion.confidence.data

import android.content.Context
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Room
import androidx.room.RoomDatabase

@Entity(tableName = "servers", primaryKeys = ["key"])
data class ServerRow(val key: String, val url: String, val name: String, val token: String?, val position: Int)

@Entity(tableName = "outbox", primaryKeys = ["commandId"])
data class OutboxRow(
    val commandId: String,
    val serverKey: String,
    val lane: String,
    val op: String,
    val input: String,
    val status: String,
    val createdAt: Long,
    val ord: Long,
    val error: String?,
    val output: String?,
    val undo: String?,
    val undoRequested: Boolean,
)

@Entity(tableName = "projects", primaryKeys = ["serverKey", "id"])
data class ProjectRow(val serverKey: String, val id: String, val json: String)

@Entity(tableName = "sessions", primaryKeys = ["serverKey", "id"])
data class SessionRow(val serverKey: String, val id: String, val json: String)

@Entity(tableName = "events", primaryKeys = ["serverKey", "sessionId", "sequence"])
data class EventRow(val serverKey: String, val sessionId: String, val sequence: Long, val json: String)

@Entity(tableName = "cursors", primaryKeys = ["serverKey", "sessionId"])
data class CursorRow(val serverKey: String, val sessionId: String, val cursor: Long)

@Entity(tableName = "prefs", primaryKeys = ["key"])
data class PrefRow(val key: String, val value: String)

@Dao
interface ConfidenceDao {
    @Query("SELECT * FROM servers ORDER BY position")
    fun servers(): List<ServerRow>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    fun putServer(row: ServerRow)

    @Query("SELECT * FROM outbox ORDER BY ord")
    fun outbox(): List<OutboxRow>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    fun putOutbox(row: OutboxRow)

    @Query("DELETE FROM outbox WHERE commandId = :commandId")
    fun removeOutbox(commandId: String)

    @Query("SELECT * FROM projects")
    fun projects(): List<ProjectRow>

    @Query("DELETE FROM projects WHERE serverKey = :serverKey")
    fun clearProjects(serverKey: String)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    fun putProjects(rows: List<ProjectRow>)

    @Query("SELECT * FROM sessions")
    fun sessions(): List<SessionRow>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    fun putSession(row: SessionRow)

    @Query("DELETE FROM sessions WHERE serverKey = :serverKey AND id = :id")
    fun removeSession(serverKey: String, id: String)

    @Query("SELECT * FROM events WHERE serverKey = :serverKey AND sessionId = :sessionId ORDER BY sequence")
    fun events(serverKey: String, sessionId: String): List<EventRow>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    fun putEvents(rows: List<EventRow>)

    @Query("DELETE FROM events WHERE serverKey = :serverKey AND sessionId = :sessionId")
    fun clearEvents(serverKey: String, sessionId: String)

    @Query("SELECT * FROM cursors")
    fun cursors(): List<CursorRow>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    fun putCursor(row: CursorRow)

    @Query("SELECT * FROM prefs")
    fun prefs(): List<PrefRow>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    fun putPref(row: PrefRow)

    @Query("DELETE FROM prefs WHERE `key` = :key")
    fun deletePref(key: String)
}

@Database(
    entities = [ServerRow::class, OutboxRow::class, ProjectRow::class, SessionRow::class, EventRow::class, CursorRow::class, PrefRow::class],
    version = 1,
    exportSchema = false,
)
abstract class AppDatabase : RoomDatabase() {
    abstract fun dao(): ConfidenceDao

    companion object {
        fun open(context: Context, inMemory: Boolean = false): AppDatabase =
            if (inMemory) Room.inMemoryDatabaseBuilder(context, AppDatabase::class.java).build()
            else Room.databaseBuilder(context, AppDatabase::class.java, "confidence.db").build()
    }
}
