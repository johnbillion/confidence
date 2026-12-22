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

/// Local notifications while the app runs (no APNs, so no wake), when the server sends one: it does
/// so only to the client you are using, or to every client once you have been away. Clicking one opens the session.
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    override init() {
        super.init()
        UNUserNotificationCenter.current().delegate = self
    }

    func requestPermission() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    func post(title: String, body: String, server: String, session: String) {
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
