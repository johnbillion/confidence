import AppKit
import ConfidenceCore
import ServiceManagement
import UserNotifications

/// What only the user can change on this Mac, reported to the server as `actual` values.
enum DeviceState {
    static func actual() async -> [String: JSONValue] {
        let s = await UNUserNotificationCenter.current().notificationSettings()
        let enabled = s.authorizationStatus == .authorized || s.authorizationStatus == .provisional
        let style = switch s.alertStyle {
        case .alert: "alerts"
        case .banner: "banners"
        default: "none"
        }
        return [
            "notifications.enabled": .bool(enabled),
            "notifications.alertStyle": .string(enabled ? style : "none"),
            "app.launchAtLogin": .bool(SMAppService.mainApp.status == .enabled),
        ]
    }

    /// Registers or unregisters the app as a login item. Fails quietly: the setting shows what is in force.
    static func setLaunchAtLogin(_ on: Bool) {
        let service = SMAppService.mainApp
        do {
            if on, service.status != .enabled {
                try service.register()
            } else if !on, service.status == .enabled {
                try service.unregister()
            }
        } catch {}
    }

    /// Whether the system is waiting for the user to allow the login item.
    static var launchAtLoginNeedsApproval: Bool { SMAppService.mainApp.status == .requiresApproval }

    /// Opens the System Settings pane for a setting's `systemScreen`.
    static func open(_ screen: String) {
        switch screen {
        case "loginItemsSettings":
            SMAppService.openSystemSettingsLoginItems()
        default:
            let id = Bundle.main.bundleIdentifier ?? "com.johnbillion.confidence"
            if let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(id)") {
                NSWorkspace.shared.open(url)
            }
        }
    }
}

/// Local notifications while the app runs (no APNs, so no wake): a session needs you, or its turn ended.
/// Clicking one opens the session.
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    private var statuses: [String: [String: SessionStatus]] = [:]

    override init() {
        super.init()
        UNUserNotificationCenter.current().delegate = self
    }

    func requestPermission() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    /// Compares each server's sessions with the last ones seen and notifies about the changes that matter.
    /// `looking` is the session on screen while the app is active, which needs no notification.
    /// `onlyNeedsYou` leaves out finished turns.
    func update(_ servers: [ServerState], enabled: (String) -> Bool, onlyNeedsYou: (String) -> Bool, looking: (server: String, session: String)?) {
        for s in servers {
            let now = Dictionary(s.sessions.map { ($0.id, $0.status) }, uniquingKeysWith: { _, last in last })
            // The first look at a server only records, so starting the app doesn't notify about old news.
            if let before = statuses[s.key], enabled(s.key) {
                let finished = !onlyNeedsYou(s.key)
                for session in s.sessions {
                    guard let was = before[session.id], was != session.status else { continue }
                    if let looking, looking.server == s.key, looking.session == session.id { continue }
                    let body: String? = switch session.status {
                    case .waiting: "Needs you"
                    case .idle where was == .running && finished: "Finished"
                    case .error where was == .running: "Turn failed"
                    default: nil
                    }
                    if let body { post(title: session.title, body: body, server: s.key, session: session.id) }
                }
            }
            statuses[s.key] = now
        }
    }

    private func post(title: String, body: String, server: String, session: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.userInfo = ["link": SessionLink(serverId: server, sessionId: session).description]
        let request = UNNotificationRequest(identifier: "\(server)/\(session)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard let link = response.notification.request.content.userInfo["link"] as? String, let url = URL(string: link) else { return }
        // Through the URL handler, so the main window opens even when it was closed.
        await MainActor.run { _ = NSWorkspace.shared.open(url) }
    }
}
