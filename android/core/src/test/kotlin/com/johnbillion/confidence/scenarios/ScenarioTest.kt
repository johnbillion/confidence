package com.johnbillion.confidence.scenarios

import com.johnbillion.confidence.protocol.AgentConfig
import com.johnbillion.confidence.protocol.MessageEvent
import com.johnbillion.confidence.protocol.OperationKind
import com.johnbillion.confidence.protocol.Operations
import com.johnbillion.confidence.protocol.PermissionMode
import com.johnbillion.confidence.protocol.Project
import com.johnbillion.confidence.protocol.ProjectKind
import com.johnbillion.confidence.protocol.Session
import com.johnbillion.confidence.protocol.SessionStatus
import com.johnbillion.confidence.sync.ConnectionStatus
import com.johnbillion.confidence.sync.InMemoryCache
import com.johnbillion.confidence.sync.InMemoryOutbox
import com.johnbillion.confidence.sync.NetworkState
import com.johnbillion.confidence.sync.SyncEngine
import com.johnbillion.confidence.sync.SyncListener
import com.johnbillion.confidence.sync.UndoOffer
import com.johnbillion.confidence.sync.UndoResult
import com.johnbillion.confidence.testing.FakeClock
import com.johnbillion.confidence.testing.FakeServer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized
import org.yaml.snakeyaml.Yaml
import java.io.File
import kotlin.random.Random

/** Plays the shared scenarios in the repo's scenarios/ folder. See scenarios/README.md. */
@RunWith(Parameterized::class)
class ScenarioTest(private val id: String, private val scenario: Map<String, Any?>) {

    companion object {
        @JvmStatic
        @Parameterized.Parameters(name = "{0}")
        fun scenarios(): List<Array<Any>> {
            val root = File(System.getProperty("confidence.repoRoot") ?: "../..", "scenarios")
            val files = root.listFiles { f -> f.name.endsWith(".yaml") }?.sortedBy { it.name }.orEmpty()
            check(files.isNotEmpty()) { "No scenarios in $root" }
            val all = files.flatMap { f ->
                @Suppress("UNCHECKED_CAST")
                ((Yaml().load<Map<String, Any?>>(f.readText())["scenarios"]) as List<Map<String, Any?>>)
            }
            val ids = all.map { it["id"] as String }
            check(ids.size == ids.toSet().size) { "Duplicate scenario ids" }
            return all.map { arrayOf(it["id"] as String, it) }
        }

        /** Always returns its largest value, so backoff delays are exact. */
        private val maxRandom = object : Random() {
            override fun nextBits(bitCount: Int): Int = if (bitCount == 0) 0 else -1 ushr (32 - bitCount)
        }

        fun network(name: String) = when (name) {
            "online" -> NetworkState.Online
            "offline" -> NetworkState.Offline
            "noVpn" -> NetworkState.NoVpn
            "noDns" -> NetworkState(hasNetwork = true, hasVpn = true, serverResolves = false)
            else -> error("Unknown network $name")
        }
    }

    private val clock = FakeClock()
    private val server = FakeServer(clock)
    private var ids = 0
    private val engine = SyncEngine(
        serverKey = "s",
        url = "wss://fake",
        transport = server,
        clock = clock,
        outbox = InMemoryOutbox(),
        cache = InMemoryCache(),
        random = maxRandom,
        idFactory = { "id-${++ids}" },
    )
    private val names = mutableMapOf<String, String>()
    private var last: String? = null
    private var undoOffered = 0
    private var undoResult: UndoResult? = null
    private var step = 0

    init {
        engine.addListener(object : SyncListener {
            override fun onUndoOffer(offer: UndoOffer) {
                undoOffered++
            }
        })
    }

    @Test
    fun run() {
        @Suppress("UNCHECKED_CAST")
        val given = scenario["given"] as Map<String, Any?>? ?: emptyMap()
        setUpServer(given["server"].map())
        if (given["foreground"] == false) engine.onForeground(false)
        engine.start(network(given["network"] as String? ?: "online"))
        clock.runDue()
        @Suppress("UNCHECKED_CAST")
        for (s in scenario["steps"] as List<Map<String, Any?>>) {
            step++
            check(s.size == 1) { "$id step $step: a step has exactly one key" }
            val (kind, arg) = s.entries.single()
            when (kind) {
                "user" -> user(arg.map())
                "network" -> engine.onNetworkChanged(network(arg as String))
                "server" -> serverStep(arg.map())
                "clock" -> clock.advance((arg.map()["advance"] as Number).toLong())
                "expect" -> expect(arg.map())
                else -> error("$id step $step: unknown step $kind")
            }
            clock.runDue()
        }
    }

    @Suppress("UNCHECKED_CAST")
    private fun Any?.map(): Map<String, Any?> = this as Map<String, Any?>? ?: emptyMap()

    private fun setUpServer(given: Map<String, Any?>) {
        given["reachable"]?.let { server.reachable = it as Boolean }
        for (p in given["projects"] as List<*>? ?: emptyList<Any>()) {
            val m = p.map()
            val pid = m["id"] as String
            server.projects[pid] = Project(
                id = pid, name = m["name"] as String, path = "/home/me/code/$pid", kind = ProjectKind.Project, createdAt = 0,
                trashedAt = if (m["trashed"] == true) 0 else null,
            )
        }
        for (x in given["sessions"] as List<*>? ?: emptyList<Any>()) {
            val m = x.map()
            val sid = m["id"] as String
            server.sessions[sid] = Session(
                id = sid, projectId = m["projectId"] as String?, title = m["title"] as String,
                status = (m["status"] as String?)?.let { w -> SessionStatus.entries.first { it.wire == w } } ?: SessionStatus.Idle,
                config = AgentConfig(agent = "fake", permissions = PermissionMode.Ask), createdAt = 0, lastActivityAt = 0, lastSequence = 0,
                trashedAt = if (m["trashed"] == true) 0 else null,
            )
        }
        for ((k, v) in given["settings"].map()) server.settings[k] = toJson(v)
    }

    private fun ref(name: Any?): String = when (name) {
        "last" -> last ?: error("$id step $step: no last command")
        else -> names[name as String] ?: error("$id step $step: no command named $name")
    }

    private fun remember(commandId: String?, name: Any?) {
        if (commandId == null) return
        last = commandId
        if (name != null) names[name as String] = commandId
    }

    private fun user(a: Map<String, Any?>) {
        when {
            "op" in a -> remember(engine.perform(a["op"] as String, toJson(a["input"] ?: emptyMap<String, Any>())), a["as"])
            "undo" in a -> undoResult = engine.undo(ref(a["undo"]))
            "confirm" in a -> remember(engine.confirm(a["confirm"] as Boolean), null)
            "retry" in a -> {
                val old = ref(a["retry"])
                val new = engine.retry(old) ?: error("$id step $step: $old is not failed")
                names.entries.filter { it.value == old }.forEach { it.setValue(new) }
                if (last == old) last = new
            }
            "foreground" in a -> engine.onForeground(a["foreground"] as Boolean)
            "open" in a -> engine.subscribe(a["open"] as String)
            else -> error("$id step $step: unknown user step $a")
        }
    }

    private fun serverStep(a: Map<String, Any?>) {
        a["reachable"]?.let { server.reachable = it as Boolean }
        a["respond"]?.let { server.respond = it as Boolean }
        a["dropResults"]?.let { server.dropResults = (it as Number).toInt() }
        a["dropIncoming"]?.let { server.dropIncoming = (it as Number).toInt() }
        if (a["cut"] == true) server.cutAll()
        if (a["silence"] == true) server.silenceExisting()
        a["emit"]?.map()?.let { e ->
            val sid = e["sessionId"] as String
            server.emit(sid, MessageEvent(itemId = "e-${server.events[sid]?.size ?: 0}", text = e["text"] as String))
        }
    }

    private fun where(key: String) = "$id step $step: $key"

    private fun expect(e: Map<String, Any?>) {
        for ((key, want) in e) {
            when (key) {
                "connection" -> assertEquals(where(key), ConnectionStatus.entries.first { it.name.equals(want as String, ignoreCase = true) }, engine.connection.status)
                "retryDelayWithin" -> {
                    val (lo, hi) = (want as List<*>).map { (it as Number).toLong() }
                    val d = engine.lastRetryDelay
                    assertTrue(where("$key: $d not in [$lo, $hi]"), d != null && d in lo..hi)
                }
                "connectAttempts" -> assertEquals(where(key), (want as Number).toInt(), engine.connectAttempts)
                "serverConnections" -> assertEquals(where(key), (want as Number).toInt(), server.connections.size)
                "outbox" -> {
                    val wanted = (want as List<*>).map { it.map() }
                    // An item's error message is compared only where the scenario names one.
                    assertEquals(
                        where(key),
                        wanted.map { m -> "${m["op"]}:${m["status"]}" + (m["error"]?.let { e -> ":$e" } ?: "") },
                        engine.outbox.all("s").mapIndexed { i, o ->
                            "${o.op}:${o.status.name.lowercase()}" + (if (wanted.getOrNull(i)?.containsKey("error") == true) ":${o.error?.message}" else "")
                        },
                    )
                }
                "confirmation" -> assertEquals(where(key), want, engine.pendingConfirmation?.text)
                "undoOffered" -> assertEquals(where(key), (want as Number).toInt(), undoOffered)
                "undoResult" -> assertEquals(where(key), want, undoResult?.name?.replaceFirstChar { it.lowercase() })
                "serverRan" -> expectRan(want as List<*>)
                "serverReceived" -> for ((op, n) in want.map()) {
                    assertEquals(where("$key $op"), (n as Number).toInt(), server.received.count { it.op == op })
                }
                "server" -> expectServer(want.map())
                "cache" -> for ((sid, c) in want.map()) {
                    val m = c.map()
                    m["cursor"]?.let { assertEquals(where("cache $sid cursor"), (it as Number).toLong(), engine.cache.cursor("s", sid)) }
                    m["events"]?.let { assertEquals(where("cache $sid events"), (it as Number).toInt(), engine.cache.events("s", sid).size) }
                }
                else -> error(where("unknown expectation $key"))
            }
        }
    }

    private fun expectRan(want: List<*>) {
        val ran = server.ran.filter { Operations.all[it.op]?.kind != OperationKind.Read }
        assertEquals(where("serverRan ops"), want.map { if (it is String) it else it.map()["op"] }, ran.map { it.op })
        want.forEachIndexed { i, w ->
            if (w !is Map<*, *>) return@forEachIndexed
            val input = ran[i].input as JsonObject
            for ((k, v) in w.map()) {
                if (k == "op") continue
                assertEquals(where("serverRan[$i].$k"), toJson(v), input[k])
            }
        }
    }

    private fun expectServer(want: Map<String, Any?>) {
        for ((key, v) in want) {
            when (key) {
                "projects" -> for ((pid, fields) in v.map()) {
                    val p = server.projects[pid] ?: error(where("no project $pid"))
                    for ((f, fv) in fields.map()) when (f) {
                        "name" -> assertEquals(where("project $pid name"), fv, p.name)
                        "trashed" -> assertEquals(where("project $pid trashed"), fv, p.trashedAt != null)
                        else -> error(where("unknown project field $f"))
                    }
                }
                "activeProjects" -> assertEquals(where(key), v, server.projects.values.filter { it.trashedAt == null }.map { it.name })
                "sessions" -> for ((sid, fields) in v.map()) {
                    val s = server.sessions[sid] ?: error(where("no session $sid"))
                    for ((f, fv) in fields.map()) when (f) {
                        "title" -> assertEquals(where("session $sid title"), fv, s.title)
                        "trashed" -> assertEquals(where("session $sid trashed"), fv, s.trashedAt != null)
                        "status" -> assertEquals(where("session $sid status"), fv, s.status.wire)
                        "model" -> assertEquals(where("session $sid model"), fv, s.config.model)
                        "nextModel" -> assertEquals(where("session $sid nextModel"), fv, s.nextConfig?.model)
                        "runAt" -> assertEquals(where("session $sid runAt"), (fv as Number?)?.toLong(), s.schedule?.runAt)
                        else -> error(where("unknown session field $f"))
                    }
                }
                "activeSessions" -> assertEquals(where(key), v, server.sessions.values.filter { it.trashedAt == null }.map { it.id })
                "settings" -> for ((k, sv) in v.map()) assertEquals(where("setting $k"), toJson(sv), server.settings[k] ?: JsonNull)
                else -> error(where("unknown server expectation $key"))
            }
        }
    }

    private fun toJson(v: Any?): JsonElement = when (v) {
        null -> JsonNull
        is String -> JsonPrimitive(v)
        is Boolean -> JsonPrimitive(v)
        is Int, is Long -> JsonPrimitive((v as Number).toLong())
        is Number -> JsonPrimitive(v)
        is Map<*, *> -> JsonObject(v.entries.associate { (k, x) -> k as String to toJson(x) })
        is List<*> -> JsonArray(v.map { toJson(it) })
        else -> error("Cannot convert $v")
    }
}
