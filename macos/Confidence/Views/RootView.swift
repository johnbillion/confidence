import ConfidenceCore
import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            if !model.state.loaded {
                ProgressView()
            } else if model.state.servers.isEmpty {
                PairingView(firstRun: true)
            } else {
                MainView()
            }
        }
        .overlay(alignment: .bottom) { ToastView() }
        .alert(
            "Pair with \(model.pendingPair?.name ?? "")?",
            isPresented: Binding(get: { model.pendingPair != nil }, set: { if !$0 { model.pendingPair = nil } }),
            presenting: model.pendingPair
        ) { link in
            Button("Pair") {
                model.pair(link)
                model.pendingPair = nil
            }
            Button("Cancel", role: .cancel) { model.pendingPair = nil }
        } message: { link in
            Text(link.url)
        }
        .modifier(ConfirmationAlert())
        .alert(
            "Are you sure?",
            isPresented: Binding(get: { model.pendingSettle != nil }, set: { if !$0 { model.pendingSettle = nil } }),
            presenting: model.pendingSettle
        ) { pending in
            Button("Settle") {
                model.pendingSettle = nil
                pending.settle()
            }
            Button("Cancel", role: .cancel) { model.pendingSettle = nil }
        } message: { pending in
            Text(pending.text)
        }
    }
}

/// The permanent-operation prompt ("Are you sure?").
private struct ConfirmationAlert: ViewModifier {
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        let server = model.state.servers.first { $0.confirmation != nil }
        content.alert(
            "Are you sure?",
            isPresented: Binding(get: { server != nil }, set: { if !$0, let server { model.confirm(false, server: server.key) } }),
            presenting: server
        ) { s in
            Button("Delete", role: .destructive) { model.confirm(true, server: s.key) }
            Button("Cancel", role: .cancel) { model.confirm(false, server: s.key) }
        } message: { s in
            Text(s.confirmation?.text ?? "")
        }
    }
}
