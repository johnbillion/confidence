package com.johnbillion.confidence.sync

/** Time and timers. The app uses the real clock; tests and scenarios use FakeClock. */
interface Clock {
    fun now(): Long
    fun schedule(delayMs: Long, task: () -> Unit): Cancellable
}

fun interface Cancellable {
    fun cancel()
}

/**
 * What the device knows about its network. `hasVpn` is true when a network with VPN transport is
 * up (Tailscale on Android is a VPN). `serverResolves` is false when the server's MagicDNS name
 * does not resolve.
 */
data class NetworkState(
    val hasNetwork: Boolean,
    val hasVpn: Boolean,
    val serverResolves: Boolean = true,
) {
    val tailscaleDown: Boolean get() = hasNetwork && (!hasVpn || !serverResolves)

    companion object {
        val Online = NetworkState(hasNetwork = true, hasVpn = true)
        val Offline = NetworkState(hasNetwork = false, hasVpn = false)
        val NoVpn = NetworkState(hasNetwork = true, hasVpn = false)
    }
}

/** A WebSocket-like connection factory. OkHttp on Android, FakeServer in tests. */
interface Transport {
    fun connect(url: String, listener: TransportListener): Socket
}

interface Socket {
    fun send(text: String): Boolean
    fun close()
}

/** Callbacks arrive on the engine's thread (the app posts them there). */
interface TransportListener {
    fun onOpen(socket: Socket)
    fun onMessage(socket: Socket, text: String)
    fun onClosed(socket: Socket, reason: String?)
}
