import AppKit
import ConfidenceCore
import SwiftUI
import UniformTypeIdentifiers
import Vision

/// Pairs by pasting the pairing link or the server's web app URL, pasting a QR image, or choosing a QR image file.
/// Opening a `confidence://pair` link pairs too (see `AppModel.handle`).
struct PairingView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let firstRun: Bool
    @State private var link = ""
    @State private var error: String?
    @State private var choosing = false
    @State private var connecting = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(firstRun ? "Pair with your server" : "Add another server").font(.largeTitle.bold())
            Text("On the server, run `confidence pair`. Then paste the link it prints, or paste or choose a picture of its QR code. You can also open the link on this Mac, or paste the server's web app address.")
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                TextField("confidence://pair?… or https://…", text: $link)
                    .accessibilityIdentifier("pairing-link")
                    .textFieldStyle(.roundedBorder)
                    .onSubmit(pairFromText)
                Button(connecting ? "Connecting…" : "Pair", action: pairFromText)
                    .disabled(link.trimmingCharacters(in: .whitespaces).isEmpty || connecting)
                    .hoverHighlight()
            }
            HStack {
                Button("Paste QR Image", action: pasteImage).hoverHighlight()
                Button("Choose QR Image…") { choosing = true }.hoverHighlight()
            }
            if let error {
                Text(error).foregroundStyle(.red)
            }
            Spacer()
        }
        .padding(32)
        .frame(maxWidth: 560)
        .fileImporter(isPresented: $choosing, allowedContentTypes: [.image]) { result in
            guard case .success(let url) = result else { return }
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            guard let image = NSImage(contentsOf: url) else {
                error = "That file isn't an image."
                return
            }
            pair(fromImage: image)
        }
    }

    private func pairFromText() {
        pair(text: link)
    }

    private func pasteImage() {
        guard let image = NSImage(pasteboard: .general) else {
            // A copied link pastes too.
            if let text = NSPasteboard.general.string(forType: .string) {
                pair(text: text)
            } else {
                error = "There's no image on the clipboard. Copy a screenshot of the QR code first."
            }
            return
        }
        pair(fromImage: image)
    }

    private func pair(fromImage image: NSImage) {
        guard let text = QRDecoder.decode(image) else {
            error = "No QR code found in that image."
            return
        }
        pair(text: text)
    }

    private func pair(text: String) {
        if let url = PairingLink.webAppURL(text) {
            guard !connecting else { return }
            connecting = true
            error = nil
            model.pair(webAppURL: url) { link, reason in
                connecting = false
                if link == nil {
                    error = "Couldn't connect to \(url): \(reason ?? "Can't reach the server")"
                } else if !firstRun {
                    dismiss()
                }
            }
            return
        }
        switch PairingLink.parse(text) {
        case .ok(let l):
            error = nil
            model.pair(l)
            if !firstRun { dismiss() }
        case .bad(let reason):
            error = reason
        }
    }
}

enum QRDecoder {
    /// The text of the first QR code in the image, or nil.
    static func decode(_ image: NSImage) -> String? {
        guard let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return nil }
        let request = VNDetectBarcodesRequest()
        request.symbologies = [.qr]
        try? VNImageRequestHandler(cgImage: cg).perform([request])
        return request.results?.compactMap(\.payloadStringValue).first
    }
}
