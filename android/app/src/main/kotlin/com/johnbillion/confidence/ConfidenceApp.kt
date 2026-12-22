package com.johnbillion.confidence

import android.app.Application
import android.content.Context
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import com.johnbillion.confidence.data.AppDatabase
import com.johnbillion.confidence.data.AttachmentFiles
import com.johnbillion.confidence.net.AndroidNetworkSource
import com.johnbillion.confidence.net.NetworkSource
import com.johnbillion.confidence.net.OkHttpTransport
import com.johnbillion.confidence.net.SyncThread
import com.johnbillion.confidence.protocol.NotifyMessage
import com.johnbillion.confidence.protocol.WelcomeMessage
import com.johnbillion.confidence.qr.CameraQrScanner
import com.johnbillion.confidence.sync.Transport
import com.johnbillion.confidence.ui.NoCamera
import com.johnbillion.confidence.ui.QrScanner
import java.io.File

/** The app's long-lived objects. Tests build one with a fake transport and network. */
class AppGraph(
    val context: Context,
    val db: AppDatabase,
    val sync: SyncThread,
    val network: NetworkSource,
    transport: ((String?) -> Transport)? = null,
    val push: PushRegistrar = StubPushRegistrar(),
    resolveHosts: Boolean = true,
    val scanner: QrScanner = NoCamera,
) {
    val hub = Hub(
        sync = sync,
        db = db,
        transport = { row -> transport?.invoke(row.token) ?: OkHttpTransport(sync) { row.token } },
        network = network,
        attachments = AttachmentFiles(File(context.filesDir, "attachments")),
        resolveHosts = resolveHosts,
    )

    init {
        DeviceState.ensureChannel(context)
        hub.callbacks = object : HubCallbacks {
            override fun onWelcome(serverKey: String, welcome: WelcomeMessage) {
                DeviceState.report(context, hub, serverKey)
                registerPush(hub, push, serverKey)
            }

            override fun onNotify(serverKey: String, message: NotifyMessage) {
                PushNotifications.show(context, mapOf("title" to message.title, "body" to message.body, "kind" to message.kind.wire, "serverId" to serverKey, "sessionId" to message.sessionId))
            }

            private var pending = false
            override fun onOutboxPending(pending: Boolean) {
                if (pending && !this.pending) FlushWorker.schedule(context)
                this.pending = pending
            }
        }
        hub.start()
        LauncherShortcuts(context, hub).start()
    }

    companion object {
        fun real(context: Context) = AppGraph(
            context, AppDatabase.open(context), SyncThread(), AndroidNetworkSource(context),
            push = FirebasePushRegistrar(context), scanner = CameraQrScanner,
        )
    }
}

class ConfidenceApp : Application() {
    @Volatile
    private var current: AppGraph? = null

    val graph: AppGraph
        get() = current ?: synchronized(this) { current ?: AppGraph.real(this).also { current = it } }

    /** Instrumented tests swap in a graph with a fake server and network before starting an activity. */
    fun replaceGraph(graph: AppGraph) {
        current = graph
    }

    override fun onCreate() {
        super.onCreate()
        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) {
                graph.hub.setForeground(true)
                // Device settings may have changed while the app was away.
                graph.hub.state.value.servers.forEach { DeviceState.report(this@ConfidenceApp, graph.hub, it.key) }
            }

            override fun onStop(owner: LifecycleOwner) = graph.hub.setForeground(false)
        })
    }
}
