package com.johnbillion.confidence.net

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import com.johnbillion.confidence.sync.Cancellable
import com.johnbillion.confidence.sync.Clock
import com.johnbillion.confidence.sync.NetworkState
import com.johnbillion.confidence.sync.Socket
import com.johnbillion.confidence.sync.Transport
import com.johnbillion.confidence.sync.TransportListener
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/** The one thread the sync engines, their stores and the fake server (in tests) run on. */
class SyncThread {
    val executor: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "sync").apply { isDaemon = true } }

    fun post(block: () -> Unit) {
        executor.execute { runCatching(block).onFailure { it.printStackTrace() } }
    }

    /** Runs the block on the sync thread and waits for its result. Never call from the sync thread. */
    fun <T> call(block: () -> T): T = executor.submit<T> { block() }.get()

    val clock: Clock = object : Clock {
        override fun now() = System.currentTimeMillis()
        override fun schedule(delayMs: Long, task: () -> Unit): Cancellable {
            val f = executor.schedule({ runCatching(task).onFailure { it.printStackTrace() } }, maxOf(0, delayMs), TimeUnit.MILLISECONDS)
            return Cancellable { f.cancel(false) }
        }
    }
}

/** A WebSocket transport on OkHttp. Callbacks are moved to the sync thread. */
class OkHttpTransport(private val sync: SyncThread, private val token: () -> String?) : Transport {
    private val client = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        // The engine sends its own heartbeats and notices dead sockets itself.
        .pingInterval(0, TimeUnit.SECONDS)
        .build()

    override fun connect(url: String, listener: TransportListener): Socket {
        val request = Request.Builder().url(url).apply { token()?.let { header("Authorization", "Bearer $it") } }.build()
        val socket = OkSocket()
        socket.ws = client.newWebSocket(
            request,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) = sync.post { listener.onOpen(socket) }
                override fun onMessage(webSocket: WebSocket, text: String) = sync.post { listener.onMessage(socket, text) }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                }
                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = sync.post { listener.onClosed(socket, reason.ifEmpty { "Closed" }) }
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
                    sync.post { listener.onClosed(socket, response?.let { "HTTP ${it.code}" } ?: t.message ?: t.javaClass.simpleName) }
            },
        )
        return socket
    }

    private class OkSocket : Socket {
        lateinit var ws: WebSocket
        override fun send(text: String) = ws.send(text)
        override fun close() {
            ws.cancel()
        }
    }
}

/** The device's network as the sync engine needs it. */
interface NetworkSource {
    val state: StateFlow<NetworkState>
}

/**
 * Watches every network, VPNs included. Tailscale on Android is a VPN, so "network but no VPN
 * transport" means Tailscale is off. Whether the server's name resolves is checked per server.
 */
class AndroidNetworkSource(context: Context) : NetworkSource {
    private val cm = context.getSystemService(ConnectivityManager::class.java)
    private val networks = mutableMapOf<Network, NetworkCapabilities>()
    override val state = MutableStateFlow(compute())

    init {
        val request = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
            .build()
        cm.registerNetworkCallback(
            request,
            object : ConnectivityManager.NetworkCallback() {
                override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) = update { networks[network] = caps }
                override fun onLost(network: Network) = update { networks.remove(network) }
            },
        )
    }

    private fun update(block: () -> Unit) = synchronized(networks) {
        block()
        state.value = compute()
    }

    private fun compute(): NetworkState = synchronized(networks) {
        val caps = networks.values
        NetworkState(
            hasNetwork = caps.any { !it.hasTransport(NetworkCapabilities.TRANSPORT_VPN) },
            hasVpn = caps.any { it.hasTransport(NetworkCapabilities.TRANSPORT_VPN) },
        )
    }
}
