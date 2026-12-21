import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// The message box. ↩ (or ⌘↩) sends and ⇧↩ adds a line; the menu beside Send has Queue (⇧⌘↩), Fork and Schedule.
/// Files come from the attach button, pasting or dropping. Nothing about the agent's configuration is in or attached to it.
struct Composer<Trailing: View>: View {
    @Environment(AppModel.self) private var model
    @Binding var text: String
    @Binding var files: [DraftAttachment]
    var turnRunning = false
    let send: (_ queue: Bool) -> Void
    var fork: (() -> Void)?
    var schedule: (() -> Void)?
    @ViewBuilder var trailing: () -> Trailing

    @FocusState private var focused: Bool
    @State private var selection: TextSelection?
    @State private var picking = false
    @State private var dropTargeted = false
    @State private var paste = PasteWatch()

    var body: some View {
        let hasMessage = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !files.isEmpty
        VStack(alignment: .leading, spacing: 8) {
            if !files.isEmpty { chips }
            HStack(alignment: .bottom, spacing: 8) {
                Button { picking = true } label: { Image(systemName: "paperclip") }
                    .buttonStyle(QuietButtonStyle())
                    .help("Attach files")
                // A plain field has no focus ring of its own, so the border shows focus.
                TextField("", text: $text, selection: $selection, axis: .vertical)
                    .textFieldStyle(.plain)
                    .focused($focused)
                    .accessibilityIdentifier("message-input")
                    // As in Slack: ↩ sends, ⇧↩ adds a line. Other modifiers fall through to the shortcuts.
                    .onKeyPress(.return, phases: .down) { press in
                        if press.modifiers == .shift {
                            insertNewline()
                            return .handled
                        }
                        guard press.modifiers.isEmpty else { return .ignored }
                        if hasMessage { send(false) }
                        return .handled
                    }
                    .lineLimit(1...10)
                    .padding(8)
                    .background(.background, in: .rect(cornerRadius: 8))
                    .overlay {
                        RoundedRectangle(cornerRadius: 8)
                            .strokeBorder(focused || dropTargeted ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(.separator), lineWidth: focused || dropTargeted ? 2 : 1)
                    }
                trailing()
                Button { send(false) } label: { Image(systemName: "paperplane.fill") }
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(!hasMessage)
                    .help("Send (↩)")
                    .hoverHighlight()
                    .accessibilityIdentifier("send")
                if fork != nil || schedule != nil {
                    Menu {
                        if let fork {
                            Button("Queue After This Turn") { send(true) }
                                .keyboardShortcut(.return, modifiers: [.command, .shift])
                                .disabled(!(turnRunning && hasMessage))
                            // Fork and Schedule are never disabled, so they can say why they can't run.
                            Button(hasMessage ? "Send in a Fork" : "Fork") { fork() }
                        }
                        if let schedule { Button("Schedule…") { schedule() } }
                    } label: {
                        Image(systemName: "chevron.down")
                    }
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .help("More ways to send")
                    .hoverHighlight()
                    .accessibilityIdentifier("send-options")
                }
            }
        }
        .padding(12)
        .dropDestination(for: URL.self) { urls, _ in
            let fileURLs = urls.filter(\.isFileURL)
            guard !fileURLs.isEmpty else { return false }
            model.attach(fileURLs, to: &files)
            return true
        } isTargeted: { dropTargeted = $0 }
        .fileImporter(isPresented: $picking, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { model.attach(urls, to: &files) }
        }
        .onChange(of: focused, initial: true) { paste.focused = focused }
        .onAppear { paste.start { pasteFiles() } }
        .onDisappear { paste.stop() }
    }

    private var chips: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(files) { f in
                    Button { files.removeAll { $0.id == f.id } } label: {
                        HStack(spacing: 6) {
                            Image(systemName: f.mimeType.hasPrefix("image/") ? "photo" : "doc")
                            Text("\(f.name) · \(formatSize(f.size))").lineLimit(1)
                            Image(systemName: "xmark").font(.caption2)
                        }
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                    }
                    .buttonStyle(QuietButtonStyle(cornerRadius: 8))
                    .background(.quaternary.opacity(0.6), in: .rect(cornerRadius: 8))
                    .help("Remove \(f.name)")
                }
            }
        }
        .scrollIndicators(.never)
    }

    /// Files or an image on the clipboard become attachments. Text is left to the text field.
    private func pasteFiles() -> Bool {
        let pb = NSPasteboard.general
        if let urls = pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty {
            model.attach(urls, to: &files)
            return true
        }
        // Rich text from some apps carries a picture of itself too, so text wins.
        guard pb.string(forType: .string) == nil,
              let image = pb.data(forType: .png) ?? pb.data(forType: .tiff).flatMap({ NSBitmapImageRep(data: $0)?.representation(using: .png, properties: [:]) })
        else { return false }
        model.attach(image, name: "pasted.png", mimeType: "image/png", to: &files)
        return true
    }

    /// Replaces the selection, or inserts at the cursor, and leaves the cursor after the new line.
    private func insertNewline() {
        guard case .selection(let range)? = selection?.indices,
              range.lowerBound >= text.startIndex, range.upperBound <= text.endIndex else {
            text.append("\n")
            return
        }
        // Edit a copy: reading the binding straight back can still give the old text.
        var edited = text
        let offset = edited.utf16.distance(from: edited.startIndex, to: range.lowerBound)
        edited.replaceSubrange(range, with: "\n")
        let cursor = edited.utf16.index(edited.startIndex, offsetBy: offset + 1, limitedBy: edited.endIndex) ?? edited.endIndex
        text = edited
        selection = TextSelection(insertionPoint: cursor)
    }
}

extension Composer where Trailing == EmptyView {
    init(text: Binding<String>, files: Binding<[DraftAttachment]>, schedule: (() -> Void)? = nil, send: @escaping (_ queue: Bool) -> Void) {
        self.init(text: text, files: files, send: send, schedule: schedule, trailing: { EmptyView() })
    }
}

/// Catches ⌘V while the message box has focus. The text field's own paste runs before any SwiftUI paste
/// handler, so files would otherwise paste as their names.
@MainActor
final class PasteWatch {
    var focused = false
    private var monitor: Any?

    func start(_ handle: @escaping () -> Bool) {
        stop()
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, self.focused,
                  event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
                  event.charactersIgnoringModifiers == "v"
            else { return event }
            return handle() ? nil : event
        }
    }

    func stop() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
    }
}
