import ConfidenceCore
import Foundation
import UniformTypeIdentifiers

/// Keep in step with MAX_ATTACHMENT_BYTES on the server.
nonisolated let maxAttachmentBytes = 10 * 1024 * 1024
nonisolated let maxAttachments = 10

/// A file attached on this Mac and not sent yet. `id` names its copy in `AttachmentFiles`.
struct DraftAttachment: Codable, Hashable, Identifiable {
    var id: String
    var name: String
    var mimeType: String
    var size: Int

    /// How it goes in a queued command: no bytes, which the sync engine adds when it sends.
    var input: JSONValue { ["id": .string(id), "name": .string(name), "mimeType": .string(mimeType)] }
}

enum AttachmentError: LocalizedError {
    case tooLarge(String)
    case unreadable(String)

    var errorDescription: String? {
        switch self {
        case .tooLarge(let name): "\(name) is too large: a message can carry \(maxAttachmentBytes / 1024 / 1024) MB of files"
        case .unreadable(let name): "Couldn't attach \(name)"
        }
    }
}

/// Files attached to drafts and queued messages, copied into the app's container as soon as they are
/// picked, pasted or dropped. Access to a picked file ends with the app, and a message may wait in the
/// outbox for days, so the app keeps its own copy until the message is sent.
nonisolated final class AttachmentFiles: AttachmentSource, @unchecked Sendable {
    private let dir = Storage.root.appendingPathComponent("attachments", isDirectory: true)
    private func file(_ id: String) -> URL? {
        let safe = !id.isEmpty && id.count <= 100 && id.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }
        return safe ? dir.appendingPathComponent(id) : nil
    }

    func read(_ id: String) -> Data? {
        file(id).flatMap { try? Data(contentsOf: $0) }
    }

    /// Copies a picked or dropped file. `budget` is how many bytes the message may still take.
    func importFile(_ url: URL, budget: Int) throws -> DraftAttachment {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let name = url.lastPathComponent
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        if size > budget { throw AttachmentError.tooLarge(name) }
        guard let data = try? Data(contentsOf: url) else { throw AttachmentError.unreadable(name) }
        let type = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        return try importData(data, name: name, mimeType: type, budget: budget)
    }

    func importData(_ data: Data, name: String, mimeType: String, budget: Int) throws -> DraftAttachment {
        if data.count > budget { throw AttachmentError.tooLarge(name) }
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let id = UUID().uuidString.lowercased()
        try data.write(to: dir.appendingPathComponent(id), options: .atomic)
        return DraftAttachment(id: id, name: name, mimeType: mimeType, size: data.count)
    }

    /// Deletes files no draft or unsent message refers to. Files younger than a minute stay, since one
    /// just picked is copied before its draft is saved.
    func collect(_ referenced: Set<String>) {
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey]) else { return }
        for f in files where !referenced.contains(f.lastPathComponent) {
            let modified = (try? f.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            if Date().timeIntervalSince(modified) > 60 { try? fm.removeItem(at: f) }
        }
    }
}

func formatSize(_ bytes: Int) -> String {
    if bytes < 1024 { return "\(bytes) B" }
    if bytes < 1024 * 1024 { return "\(bytes / 1024) KB" }
    return String(format: "%.1f MB", Double(bytes) / 1024 / 1024)
}
