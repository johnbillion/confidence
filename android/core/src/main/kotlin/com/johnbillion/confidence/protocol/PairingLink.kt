package com.johnbillion.confidence.protocol

import java.net.URI
import java.net.URLDecoder

/**
 * A pairing link from `confidence pair`:
 * `confidence://pair?v=1&url=https%3A%2F%2Fbox.tail1234.ts.net&name=box&id=srv-abc`.
 * It is not a secret: the server still checks every connection with Tailscale.
 */
data class PairingLink(
    /** The server's tailnet HTTPS address, for example `https://box.tail1234.ts.net:7443`. */
    val url: String,
    val name: String,
    val serverId: String,
) {
    sealed interface Result {
        data class Ok(val link: PairingLink) : Result
        data class Bad(val reason: String) : Result
    }

    companion object {
        const val VERSION = 1

        fun parse(text: String?): Result {
            val raw = text?.trim().orEmpty()
            if (raw.isEmpty()) return Result.Bad("That's empty. Paste the link from confidence pair, or the server's web app address.")
            val uri = try {
                URI(raw)
            } catch (_: Exception) {
                return bad()
            }
            if (!uri.scheme.equals("confidence", ignoreCase = true) || !uri.host.equals("pair", ignoreCase = true)) return bad()
            val params = query(uri.rawQuery)
            val version = params["v"]?.toIntOrNull() ?: VERSION
            if (version > VERSION) return Result.Bad("This link is from a newer server. Update the app, then try again.")
            val url = params["url"]?.let(::serverUrl) ?: return Result.Bad("The link has no valid server address. Run confidence pair on the server again.")
            val id = params["id"]?.trim().orEmpty()
            if (id.isEmpty()) return Result.Bad("The link has no server id. Run confidence pair on the server again.")
            val name = params["name"]?.trim().orEmpty().ifEmpty { URI(url).host.substringBefore('.') }
            return Result.Ok(PairingLink(url, name, id))
        }

        private fun bad() = Result.Bad("That isn't a Confidence pairing link or web app address. It should start with confidence://pair or https://.")

        /**
         * A server's web app URL, as copied from the browser: `https://box.tail1234.ts.net:7443/`.
         * Any path is allowed, since it may be a page in the app. Returns `https://host[:port]`, or null.
         */
        fun webAppUrl(text: String?): String? {
            val raw = text?.trim().orEmpty()
            if (!raw.startsWith("https://", ignoreCase = true)) return null
            val u = try {
                URI(raw)
            } catch (_: Exception) {
                return null
            }
            if (u.host.isNullOrBlank() || u.rawUserInfo != null) return null
            return serverUrl(if (u.port == -1) "https://${u.host}" else "https://${u.host}:${u.port}")
        }

        private fun query(raw: String?): Map<String, String> = raw.orEmpty().split('&').filter { it.isNotEmpty() }.associate { part ->
            val k = part.substringBefore('=')
            val v = part.substringAfter('=', "")
            decode(k) to decode(v)
        }

        private fun decode(s: String) = try {
            URLDecoder.decode(s, Charsets.UTF_8)
        } catch (_: IllegalArgumentException) {
            ""
        }

        /** Only https addresses with a host and nothing after the port. Returns `https://host[:port]`. */
        private fun serverUrl(value: String): String? {
            val u = try {
                URI(value.trim())
            } catch (_: Exception) {
                return null
            }
            if (!u.scheme.equals("https", ignoreCase = true) || u.host.isNullOrBlank() || u.rawUserInfo != null) return null
            if (!(u.rawPath.isNullOrEmpty() || u.rawPath == "/") || u.rawQuery != null || u.rawFragment != null) return null
            val port = if (u.port == -1 || u.port == 443) "" else ":${u.port}"
            return "https://${u.host.lowercase()}$port"
        }
    }
}
