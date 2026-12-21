import AppKit
import ConfidenceCore
import CoreImage.CIFilterBuiltins
import SwiftUI
import UniformTypeIdentifiers

/// The paired server's pairing link and its QR code, so the next device can pair from this one.
struct PairingLinkView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let server: ServerState

    @State private var link: String?
    @State private var error: String?

    var body: some View {
        VStack(spacing: 16) {
            Text("Pair Another Device").font(.title2.bold())
            Text("Scan the code with the Confidence app on another device, or open the link there.")
                .multilineTextAlignment(.center)
                .foregroundStyle(.secondary)
            if let link, let image = qrImage(link) {
                Image(nsImage: image)
                    .interpolation(.none)
                    .resizable()
                    .frame(width: 240, height: 240)
                    .padding(12)
                    .background(.white, in: .rect(cornerRadius: 8))
                Text(link).font(.caption.monospaced()).textSelection(.enabled).lineLimit(3)
                HStack {
                    Button("Copy Link") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(link, forType: .string)
                        model.tell("Copied the pairing link")
                    }
                    .hoverHighlight()
                    Button("Save Image…") { save(image) }.hoverHighlight()
                    ShareLink(item: link) { Label("Share", systemImage: "square.and.arrow.up") }.hoverHighlight()
                }
            } else if let error {
                Text(error).foregroundStyle(.red)
            } else {
                ProgressView()
            }
            Spacer()
            Button("Done") { dismiss() }.keyboardShortcut(.defaultAction).hoverHighlight()
        }
        .padding(24)
        .task(id: server.connected) { load() }
    }

    private func load() {
        model.request(Operations.serverPair, server: server.key) { r in
            if r.ok, let out = r.output, let p = try? ProtocolJSON.decode(ServerPairOutput.self, from: out) {
                link = p.link
                error = nil
            } else if link == nil {
                error = r.error?.code == "offline" ? "Connect to the server to show its pairing link." : (r.error?.message ?? "Couldn't get the pairing link")
            }
        }
    }

    private func qrImage(_ text: String) -> NSImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 10, y: 10)) else { return nil }
        let rep = NSCIImageRep(ciImage: output)
        let image = NSImage(size: rep.size)
        image.addRepresentation(rep)
        return image
    }

    private func save(_ image: NSImage) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = "confidence-pairing.png"
        panel.allowedContentTypes = [.png]
        guard panel.runModal() == .OK, let url = panel.url,
              let tiff = image.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:])
        else { return }
        try? png.write(to: url)
    }
}
