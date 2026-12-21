package com.johnbillion.confidence.protocol

import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder

/** A link that opens a session: `confidence://session?server=srv-abc&id=s-1`. */
data class SessionLink(val serverId: String, val sessionId: String) {
    override fun toString(): String = "confidence://session?server=${encode(serverId)}&id=${encode(sessionId)}"

    companion object {
        /** Null when [text] isn't a session link. */
        fun parse(text: String?): SessionLink? {
            val uri = try {
                URI(text?.trim().orEmpty())
            } catch (_: Exception) {
                return null
            }
            if (!uri.scheme.equals("confidence", ignoreCase = true) || !uri.host.equals("session", ignoreCase = true)) return null
            val params = uri.rawQuery.orEmpty().split('&').filter { it.isNotEmpty() }.associate { part ->
                decode(part.substringBefore('=')) to decode(part.substringAfter('=', ""))
            }
            val server = params["server"]?.trim().orEmpty()
            val id = params["id"]?.trim().orEmpty()
            if (server.isEmpty() || id.isEmpty()) return null
            return SessionLink(server, id)
        }

        private fun encode(s: String) = URLEncoder.encode(s, Charsets.UTF_8)

        private fun decode(s: String) = try {
            URLDecoder.decode(s, Charsets.UTF_8)
        } catch (_: IllegalArgumentException) {
            ""
        }
    }
}
