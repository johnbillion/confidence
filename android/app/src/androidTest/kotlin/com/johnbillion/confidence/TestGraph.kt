package com.johnbillion.confidence

import android.Manifest
import android.content.Intent
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import com.johnbillion.confidence.data.AppDatabase
import com.johnbillion.confidence.net.NetworkSource
import com.johnbillion.confidence.net.SyncThread
import com.johnbillion.confidence.sync.NetworkState
import com.johnbillion.confidence.testing.FakeServer
import com.johnbillion.confidence.ui.NoCamera
import com.johnbillion.confidence.ui.QrScanner
import kotlinx.coroutines.flow.MutableStateFlow

class FakeNetwork(initial: NetworkState) : NetworkSource {
    override val state = MutableStateFlow(initial)
}

/** The real app (Room, hub, sync engine, UI) wired to a fake server and a fake network. */
class TestGraph(network: NetworkState, addServer: Boolean = true, scanner: QrScanner = NoCamera) {
    val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as ConfidenceApp
    val sync = SyncThread()
    val server: FakeServer = FakeServer(sync.clock)
    val network = FakeNetwork(network)
    val graph = AppGraph(app, AppDatabase.open(app, inMemory = true), sync, this.network, transport = { server }, resolveHosts = false, scanner = scanner)

    init {
        InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(app.packageName, Manifest.permission.POST_NOTIFICATIONS)
        app.replaceGraph(graph)
        if (addServer) {
            graph.hub.addServer("box.tail1234.ts.net", null)
            waitFor("The server was not added") { graph.hub.state.value.servers.isNotEmpty() }
        } else {
            waitFor("The hub did not load") { graph.hub.state.value.loaded }
        }
    }

    fun <T> onServer(block: FakeServer.() -> T): T = sync.call { server.block() }

    fun launch(): ActivityScenario<MainActivity> = ActivityScenario.launch(MainActivity::class.java)

    fun launch(intent: Intent): ActivityScenario<MainActivity> = ActivityScenario.launch(intent.setClass(app, MainActivity::class.java))

    fun waitFor(what: String, done: () -> Boolean) {
        val deadline = System.currentTimeMillis() + 5_000
        while (!done()) {
            check(System.currentTimeMillis() < deadline) { what }
            Thread.sleep(20)
        }
    }
}
