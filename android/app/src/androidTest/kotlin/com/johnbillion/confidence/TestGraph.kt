package com.johnbillion.confidence

import android.Manifest
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import com.johnbillion.confidence.data.AppDatabase
import com.johnbillion.confidence.net.NetworkSource
import com.johnbillion.confidence.net.SyncThread
import com.johnbillion.confidence.sync.NetworkState
import com.johnbillion.confidence.testing.FakeServer
import kotlinx.coroutines.flow.MutableStateFlow

class FakeNetwork(initial: NetworkState) : NetworkSource {
    override val state = MutableStateFlow(initial)
}

/** The real app (Room, hub, sync engine, UI) wired to a fake server and a fake network. */
class TestGraph(network: NetworkState) {
    val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as ConfidenceApp
    val sync = SyncThread()
    val server: FakeServer = FakeServer(sync.clock)
    val network = FakeNetwork(network)
    val graph = AppGraph(app, AppDatabase.open(app, inMemory = true), sync, this.network, transport = { server }, resolveHosts = false)

    init {
        InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(app.packageName, Manifest.permission.POST_NOTIFICATIONS)
        app.replaceGraph(graph)
        graph.hub.addServer("box.tail1234.ts.net", null)
        val deadline = System.currentTimeMillis() + 5_000
        while (graph.hub.state.value.servers.isEmpty()) {
            check(System.currentTimeMillis() < deadline) { "The server was not added" }
            Thread.sleep(20)
        }
    }

    fun <T> onServer(block: FakeServer.() -> T): T = sync.call { server.block() }

    fun launch(): ActivityScenario<MainActivity> = ActivityScenario.launch(MainActivity::class.java)
}
