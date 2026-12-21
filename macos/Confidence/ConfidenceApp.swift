import AppKit
import ConfidenceCore
import SwiftUI

@main
struct ConfidenceApp: App {
    @NSApplicationDelegateAdaptor private var delegate: AppDelegate
    private var model: AppModel { delegate.model }

    var body: some Scene {
        // One main window; closing it leaves the app running so the outbox keeps flushing.
        Window("Confidence", id: "main") {
            RootView()
                .environment(model)
                .frame(minWidth: 760, minHeight: 480)
                .onOpenURL { model.handle($0) }
        }
        .handlesExternalEvents(matching: ["*"])
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("New Session") { model.route = .newSession(projectId: nil, draftId: nil) }
                    .keyboardShortcut("n")
            }
        }

        Settings {
            SettingsView()
                .environment(model)
                .frame(width: 560, height: 520)
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    /// Owned here rather than by a window, so syncing starts at launch even when no window opens (at login).
    let model = AppModel()

    func applicationDidFinishLaunching(_ notification: Notification) { model.start() }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationWillTerminate(_ notification: Notification) { model.flush() }

    /// Clicking the Dock icon with no window open brings the main window back.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { true }

    /// New Session, and the sessions that are waiting for you or working.
    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        let menu = NSMenu()
        menu.addItem(DockItem("New Session") { [model] in
            model.route = .newSession(projectId: nil, draftId: nil)
        })
        guard let server = model.state.current else { return menu }
        let sessions = activeSessions(server).filter { $0.status == .waiting || $0.status == .running }.prefix(8)
        if !sessions.isEmpty { menu.addItem(.separator()) }
        for s in sessions {
            let item = DockItem((s.status == .waiting ? "Waiting: " : "Working: ") + s.title) { [model] in
                model.route = .session(s.id)
            }
            menu.addItem(item)
        }
        return menu
    }
}

/// Runs a Dock menu item's action after bringing the main window forward.
private final class DockAction: NSObject {
    private let run: () -> Void

    init(_ run: @escaping () -> Void) { self.run = run }

    @objc func fire(_ sender: Any?) {
        NSApp.activate()
        // The URL handler reopens the main window if it was closed.
        if let url = URL(string: "confidence://open") { NSWorkspace.shared.open(url) }
        run()
    }
}

private func DockItem(_ title: String, run: @escaping () -> Void) -> NSMenuItem {
    let action = DockAction(run)
    let item = NSMenuItem(title: title, action: #selector(DockAction.fire(_:)), keyEquivalent: "")
    item.target = action
    // A menu item holds its target weakly, so it keeps the action alive this way.
    item.representedObject = action
    return item
}
