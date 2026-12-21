import ConfidenceCore
import SwiftUI

/// Before a server has synced once there is nothing to list, so this says what the app is waiting for
/// instead of showing empty sessions and projects. It offers Tailscale and pairing with another server.
struct ConnectingView: View {
    @Environment(AppModel.self) private var model
    let server: ServerState
    @State private var pairing = false

    var body: some View {
        VStack(spacing: 16) {
            if server.connection.status == .connecting || server.connection.status == .connected {
                ProgressView()
            } else {
                Image(systemName: "network.slash").font(.system(size: 40)).foregroundStyle(.secondary)
            }
            Text("Connecting to \(server.name)").font(.title2.bold())
            Text(message)
                .multilineTextAlignment(.center)
                .foregroundStyle(.secondary)
                .frame(maxWidth: 420)
            HStack {
                if server.connection.status == .tailscaleDown {
                    Button("Open Tailscale") { ConnectionBanner.openTailscale() }.hoverHighlight()
                }
                Button("Pair with a Different Server…") { pairing = true }.hoverHighlight()
            }
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("connecting")
        .sheet(isPresented: $pairing) {
            PairingView(firstRun: false).frame(width: 520, height: 320)
        }
    }

    private var message: String {
        switch server.connection.status {
        case .connected, .connecting: "Getting your sessions and projects."
        case .noNetwork: "This Mac has no network. Your sessions and projects show once it's back."
        case .tailscaleDown: "Tailscale is off, so the server can't be reached. Turn it on in the Tailscale app."
        case .serverUnreachable: "The server isn't answering. Check that it's running and that this Mac is on your tailnet."
        }
    }
}
