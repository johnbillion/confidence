import AppKit
import ConfidenceCore
import SwiftUI

/// Add a project: a new folder, a clone of a git repository, or an existing folder on the server.
struct NewProjectView: View {
    enum Kind: String, CaseIterable, Identifiable {
        case new = "New", clone = "Clone", existing = "Existing Folder"
        var id: String { rawValue }
    }

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let server: ServerState

    @State private var kind = Kind.new
    @State private var name = ""
    @State private var url = ""
    @State private var gitInit = true
    @State private var folder: String?
    @State private var picking = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Add Project").font(.title2.bold())
            Picker("", selection: $kind) {
                ForEach(Kind.allCases) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .hoverHighlight()
            .onChange(of: kind) { folder = nil }
            Form {
                if kind == .clone {
                    TextField("Repository URL", text: $url)
                }
                if kind != .existing {
                    TextField(kind == .clone ? "Folder name (optional)" : "Name", text: $name)
                }
                if kind == .new {
                    Toggle("Make it a git repository", isOn: $gitInit).hoverHighlight()
                }
                LabeledContent(kind == .existing ? "Folder" : "Put it in") {
                    Button(folder ?? (server.connected ? "Choose a Folder…" : "Connect to Choose a Folder")) { picking = true }
                        .disabled(!server.connected)
                        .hoverHighlight()
                }
            }
            .formStyle(.columns)
            Spacer()
            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .hoverHighlight()
                Button(kind == .new ? "Create" : kind == .clone ? "Clone" : "Add") { add() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(!ready)
                    .hoverHighlight()
            }
        }
        .padding(24)
        .frame(width: 480, height: 340)
        .sheet(isPresented: $picking) {
            FolderPicker(server: server) { folder = $0 }
        }
    }

    private var ready: Bool {
        guard folder != nil else { return false }
        switch kind {
        case .new: return !name.trimmingCharacters(in: .whitespaces).isEmpty
        case .clone: return !url.trimmingCharacters(in: .whitespaces).isEmpty
        case .existing: return true
        }
    }

    private func add() {
        guard let folder else { return }
        let n = name.trimmingCharacters(in: .whitespaces)
        switch kind {
        case .new:
            model.run(Operations.projectsCreate, ["parentPath": .string(folder), "name": .string(n), "gitInit": .bool(gitInit)], server: server.key)
        case .clone:
            var input: [String: JSONValue] = ["url": .string(url.trimmingCharacters(in: .whitespaces)), "parentPath": .string(folder)]
            if !n.isEmpty { input["name"] = .string(n) }
            model.run(Operations.projectsClone, .object(input), server: server.key)
        case .existing:
            model.run(Operations.projectsAdd, ["path": .string(folder)], server: server.key)
        }
        dismiss()
    }
}

/// Browses folders on the server, starting in the home folder.
struct FolderPicker: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let server: ServerState
    let onPick: (String) -> Void

    @State private var path: String?
    @State private var listing: FsListOutput?
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(listing?.path ?? "Folders").font(.headline).lineLimit(1).truncationMode(.head)
            if let error { Text(error).foregroundStyle(.red) }
            List {
                if let parent = listing?.parent {
                    row("..", detail: nil) { path = parent }
                }
                ForEach(listing?.entries.filter(\.isDir) ?? [], id: \.path) { e in
                    row(e.name, detail: e.isGitRepo == true ? "git repository" : nil) { path = e.path }
                }
            }
            .listStyle(.bordered)
            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .hoverHighlight()
                Button("Choose This Folder") {
                    if let p = listing?.path { onPick(p) }
                    dismiss()
                }
                .keyboardShortcut(.defaultAction)
                .disabled(listing == nil)
                .hoverHighlight()
            }
        }
        .padding(20)
        .frame(width: 460, height: 440)
        .task(id: path) { load() }
    }

    private func row(_ name: String, detail: String?, open: @escaping () -> Void) -> some View {
        Button(action: open) {
            HStack {
                Image(systemName: "folder")
                VStack(alignment: .leading) {
                    Text(name)
                    if let detail { Text(detail).font(.caption).foregroundStyle(.secondary) }
                }
                Spacer()
            }
            .contentShape(.rect)
        }
        .buttonStyle(QuietButtonStyle())
    }

    private func load() {
        var input: [String: JSONValue] = [:]
        if let path { input["path"] = .string(path) }
        model.request(Operations.fsList, .object(input), server: server.key) { r in
            if r.ok, let out = r.output, let l = try? ProtocolJSON.decode(FsListOutput.self, from: out) {
                listing = l
                error = nil
            } else {
                error = r.error?.message ?? "Couldn't list folders"
            }
        }
    }
}

/// Projects being made: their commands wait in the outbox until the server has done them.
func pendingProjects(_ server: ServerState) -> [OutboxItem] {
    let ops: Set<String> = [Operations.projectsCreate, Operations.projectsClone, Operations.projectsAdd]
    return server.outbox.filter { ops.contains($0.op) && $0.status != .sent && $0.status != .failed }
}

func pendingProjectLabel(_ o: OutboxItem) -> String {
    switch o.op {
    case Operations.projectsClone: "Cloning \(o.input["name"]?.stringValue ?? o.input["url"]?.stringValue ?? "")"
    case Operations.projectsAdd: "Adding \(o.input["path"]?.stringValue ?? "the folder")"
    default: "Creating \(o.input["name"]?.stringValue ?? "the project")"
    }
}

/// The icon the server found in the project folder, cached on this Mac by its hash. A folder while there is none.
struct ProjectIconView: View {
    @Environment(AppModel.self) private var model
    let project: Project?
    let size: CGFloat
    var fallback = true

    var body: some View {
        let key = project?.icon.map { "\(project!.id)-\($0.hash)" }
        Group {
            if let key, let image = model.projectIcons.images[key] {
                Image(nsImage: image).resizable().interpolation(.high).scaledToFit()
                    .frame(width: size, height: size)
                    .clipShape(.rect(cornerRadius: size / 5))
            } else if fallback {
                Image(systemName: project?.kind == .home ? "house" : "folder").frame(width: size, height: size)
            }
        }
        .task(id: key) {
            if let key, let project { await model.projectIcons.load(key: key, projectId: project.id, model: model) }
        }
    }
}

/// Decoded project icons, observed so every row showing a project updates when its icon arrives.
@Observable
final class ProjectIcons {
    private(set) var images: [String: NSImage] = [:]
    @ObservationIgnored private var loading: Set<String> = []
    @ObservationIgnored private let dir = Storage.root.appendingPathComponent("project-icons", isDirectory: true)

    func load(key: String, projectId: String, model: AppModel) async {
        guard images[key] == nil, loading.insert(key).inserted else { return }
        defer { loading.remove(key) }
        let file = dir.appendingPathComponent(key)
        if let image = NSImage(contentsOf: file) {
            images[key] = image
            return
        }
        // A request made before the connection is up fails at once, so keep trying for a while.
        for _ in 0..<30 {
            let r = await withCheckedContinuation { c in model.request(Operations.projectsIcon, ["projectId": .string(projectId)]) { c.resume(returning: $0) } }
            if r.ok {
                guard let out = r.output, let icon = try? ProtocolJSON.decode(ProjectsIconOutput.self, from: out),
                      let data = Data(base64Encoded: icon.data), let image = NSImage(data: data) else { return }
                try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                try? data.write(to: file, options: .atomic)
                images[key] = image
                return
            }
            if r.error?.code != "offline" { return }
            try? await Task.sleep(for: .seconds(2))
            if Task.isCancelled { return }
        }
    }
}
