import AppKit
import ConfidenceCore
import SwiftUI

/// Says plainly why the app can't reach the server. Shows only after the connection has been down for 2 s,
/// so start-up and quick reconnects don't push the window's contents down.
struct ConnectionBanner: View {
    static let delay: Duration = .seconds(2)

    let server: ServerState
    @State private var due = false

    var body: some View {
        VStack(spacing: 0) {
            if server.serverNewer {
                bar("This server runs a newer version of Confidence than this app, so some things may not work. Update the app.", color: .red)
                    .accessibilityIdentifier("version-banner")
            }
            if due, let content {
                bar(content.text, color: .orange) {
                    if content.tailscale {
                        Button("Open Tailscale") { Self.openTailscale() }.hoverHighlight()
                    }
                }
                .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(.default, value: due)
        .task(id: "\(server.key)/\(server.connection.status == .connected)") {
            due = false
            guard server.connection.status != .connected else { return }
            try? await Task.sleep(for: Self.delay)
            due = true
        }
    }

    private var content: (text: String, tailscale: Bool)? {
        switch server.connection.status {
        case .connected: nil
        case .noNetwork: ("No network. Changes are saved and sent when you're back online.", false)
        case .tailscaleDown: ("You're online but Tailscale is off, so the server can't be reached.", true)
        case .connecting: ("Connecting…", false)
        case .serverUnreachable: ("The server isn't answering. Changes are saved and sent when it's back.", false)
        }
    }

    private func bar(_ text: String, color: Color, @ViewBuilder trailing: () -> some View = { EmptyView() }) -> some View {
        HStack {
            Text(text)
            Spacer()
            trailing()
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity)
        .background(color.opacity(0.15))
    }

    static func openTailscale() {
        for id in ["io.tailscale.ipn.macsys", "io.tailscale.ipn.macos"] {
            if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) {
                NSWorkspace.shared.openApplication(at: url, configuration: .init())
                return
            }
        }
    }
}

/// Actions the server refused (for example adding a folder that is already a project), with Retry and Dismiss.
struct FailedActions: View {
    @Environment(AppModel.self) private var model
    let server: ServerState

    var body: some View {
        let failed = server.outbox.filter { $0.status == .failed && $0.op != Operations.sessionsSend }
        ForEach(failed, id: \.commandId) { f in
            HStack {
                Text("\(opLabel(f.op)) failed: \(f.error?.message ?? "unknown error")")
                Spacer()
                Button("Retry") { model.retry(f.commandId, server: server.key) }.hoverHighlight()
                Button("Dismiss") { model.dismiss(f.commandId, server: server.key) }.hoverHighlight()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(Color.red.opacity(0.12))
        }
    }
}

/// The message at the bottom of the window. Undo counts down with a ring for 3 s.
struct ToastView: View {
    static let seconds = 3.0

    @Environment(AppModel.self) private var model
    @State private var progress = 1.0

    var body: some View {
        if let toast = model.toast {
            HStack(spacing: 12) {
                Text(toast.text)
                if toast.undo != nil {
                    Button { model.undo(toast) } label: {
                        Text("Undo")
                            .padding(10)
                            .overlay(Circle().trim(from: 0, to: progress).stroke(Color.accentColor, lineWidth: 2).rotationEffect(.degrees(-90)))
                    }
                    .buttonStyle(QuietButtonStyle(padding: 0, cornerRadius: 22))
                    .foregroundStyle(Color.accentColor)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .glassEffect()
            .padding(16)
            .task(id: toast.id) {
                let remaining = max(0, Self.seconds - Date().timeIntervalSince(toast.shownAt))
                progress = remaining / Self.seconds
                withAnimation(.linear(duration: remaining)) { progress = 0 }
                try? await Task.sleep(for: .seconds(remaining))
                if model.toast == toast { model.toast = nil }
            }
        }
    }
}

func opLabel(_ op: String) -> String {
    switch op {
    case "projects.create": "Creating the project"
    case "projects.clone": "Cloning"
    case "projects.add": "Adding the folder"
    case "projects.rename": "Renaming the project"
    case "projects.remove": "Removing the project"
    case "projects.restore": "Restoring the project"
    case "sessions.create": "Starting the session"
    case "sessions.send": "Sending"
    case "sessions.configure": "Changing agent settings"
    case "sessions.rename": "Renaming"
    case "sessions.schedule": "Changing the schedule"
    case "sessions.settle": "Settling"
    case "sessions.reopen": "Reopening"
    case "sessions.delete": "Deleting"
    case "sessions.restore": "Restoring"
    case "sessions.purge": "Deleting for good"
    case "sessions.fork": "Forking"
    case "sessions.stop": "Stopping"
    case "approvals.answer": "Answering"
    case "settings.set": "Changing the setting"
    case "undo.run": "Undo"
    default: op
    }
}

func statusLabel(_ s: OutboxStatus) -> String {
    switch s {
    case .queued: "Queued"
    case .sending: "Sending…"
    case .sent: "Sent"
    case .failed: "Failed"
    }
}
