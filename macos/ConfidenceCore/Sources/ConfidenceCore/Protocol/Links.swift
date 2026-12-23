import Foundation

/// A link that opens a session: `confidence://session?server=srv-abc&id=s-1`.
public struct SessionLink: Hashable, Sendable, CustomStringConvertible {
    public var serverId: String
    public var sessionId: String

    public init(serverId: String, sessionId: String) {
        self.serverId = serverId
        self.sessionId = sessionId
    }

    public var description: String { "confidence://session?server=\(formEncode(serverId))&id=\(formEncode(sessionId))" }

    /// Nil when `text` isn't a session link.
    public static func parse(_ text: String?) -> SessionLink? {
        guard let parts = linkParts(text), parts.host == "session" else { return nil }
        let server = (parts.query["server"] ?? "").trimmingCharacters(in: .whitespaces)
        let id = (parts.query["id"] ?? "").trimmingCharacters(in: .whitespaces)
        if server.isEmpty || id.isEmpty { return nil }
        return SessionLink(serverId: server, sessionId: id)
    }
}

/// A pairing link from `confidence pair`:
/// `confidence://pair?v=1&url=https%3A%2F%2Fbox.tail1234.ts.net&name=box&id=srv-abc`.
/// It is not a secret: the server still checks every connection with Tailscale.
public struct PairingLink: Hashable, Sendable {
    /// The server's tailnet HTTPS address, for example `https://box.tail1234.ts.net:7443`.
    public var url: String
    public var name: String
    public var serverId: String

    public init(url: String, name: String, serverId: String) {
        self.url = url
        self.name = name
        self.serverId = serverId
    }

    public enum Result: Hashable, Sendable {
        case ok(PairingLink)
        case bad(reason: String)
    }

    public static let version = 1

    public static func parse(_ text: String?) -> Result {
        let raw = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.isEmpty { return .bad(reason: "That's empty. Paste the link from confidence pair, or the server's web app address.") }
        let notALink = Result.bad(reason: "That isn't a Confidence pairing link or web app address. It should start with confidence://pair or https://.")
        guard let parts = linkParts(raw), parts.host == "pair" else { return notALink }
        let params = parts.query
        let v = params["v"].flatMap { Int($0) } ?? version
        if v > version { return .bad(reason: "This link is from a newer server. Update the app, then try again.") }
        guard let url = params["url"].flatMap(serverURL) else {
            return .bad(reason: "The link has no valid server address. Run confidence pair on the server again.")
        }
        let id = (params["id"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if id.isEmpty { return .bad(reason: "The link has no server id. Run confidence pair on the server again.") }
        var name = (params["name"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty {
            let host = URLComponents(string: url)?.host ?? url
            name = String(host.split(separator: ".", omittingEmptySubsequences: false).first ?? Substring(host))
        }
        return .ok(PairingLink(url: url, name: name, serverId: id))
    }

    /// A server's web app URL, as copied from the browser: `https://box.tail1234.ts.net:7443/`.
    /// Any path is allowed, since it may be a page in the app. Returns `https://host[:port]`, or nil.
    public static func webAppURL(_ text: String?) -> String? {
        let raw = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard raw.lowercased().hasPrefix("https://"), let u = URLComponents(string: raw),
              let host = u.host, !host.isEmpty, u.user == nil, u.password == nil else { return nil }
        return serverURL(u.port.map { "https://\(host):\($0)" } ?? "https://\(host)")
    }

    /// Only https addresses with a host and nothing after the port. Returns `https://host[:port]`.
    private static func serverURL(_ value: String) -> String? {
        guard let u = URLComponents(string: value.trimmingCharacters(in: .whitespacesAndNewlines)),
              u.scheme?.lowercased() == "https",
              let host = u.host, !host.trimmingCharacters(in: .whitespaces).isEmpty,
              u.user == nil, u.password == nil,
              u.percentEncodedPath.isEmpty || u.percentEncodedPath == "/",
              u.percentEncodedQuery == nil, u.percentEncodedFragment == nil else { return nil }
        let port = u.port.map { $0 == 443 ? "" : ":\($0)" } ?? ""
        return "https://\(host.lowercased())\(port)"
    }
}

/// The lowercased host and form-decoded query of a `confidence://` link, or nil for anything else.
private func linkParts(_ text: String?) -> (host: String, query: [String: String])? {
    let raw = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard let u = URLComponents(string: raw), u.scheme?.lowercased() == "confidence", let host = u.host?.lowercased() else { return nil }
    var query: [String: String] = [:]
    for part in (u.percentEncodedQuery ?? "").split(separator: "&") where !part.isEmpty {
        let kv = part.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
        let key = formDecode(String(kv[0]))
        query[key] = formDecode(kv.count > 1 ? String(kv[1]) : "")
    }
    return (host, query)
}

/// Decodes `application/x-www-form-urlencoded` text. A bad escape decodes to "", as on Android.
private func formDecode(_ s: String) -> String {
    s.replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? ""
}

private func formEncode(_ s: String) -> String {
    let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.*")
    return (s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s).replacingOccurrences(of: "%20", with: "+")
}
