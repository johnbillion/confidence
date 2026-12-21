import ConfidenceCore
import SwiftUI

private let ansi = try! NSRegularExpression(pattern: "\u{1B}(\\[[0-?]*[ -/]*[@-~]|\\][^\u{07}\u{1B}]*(\u{07}|\u{1B}\\\\)|[@-Z\\\\-_])")
private let maxChars = 200_000

/// Plain text from terminal output: escape codes removed, carriage returns before newlines dropped.
func plainTerminalText(_ s: String) -> String {
    let stripped = ansi.stringByReplacingMatches(in: s, range: NSRange(location: 0, length: (s as NSString).length), withTemplate: "")
    return stripped.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "")
}

/// The session's terminal, as on Android. The shell runs on the server and keeps running when the app is
/// away; on (re)connect the screen attaches from the last offset it has and the server replays the rest.
struct TerminalScreen: View {
    @Environment(AppModel.self) private var model
    let sessionId: String
    let server: ServerState

    @State private var terminalId: String?
    @State private var output = ""
    @State private var end = 0
    @State private var exited: Int?
    @State private var input = ""
    @State private var error: String?
    @State private var watcher: UUID?
    @FocusState private var focused: Bool

    var body: some View {
        VStack(spacing: 0) {
            if let error { note(error, color: .red) }
            if let exited { note("The shell exited (\(exited)). Open the terminal again to start a new one.", color: .orange) }
            ScrollViewReader { proxy in
                ScrollView([.vertical, .horizontal]) {
                    Text(output)
                        .font(.system(size: 12, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .topLeading)
                        .padding(8)
                    Color.clear.frame(height: 1).id("end")
                }
                .defaultScrollAnchor(.bottom)
                .onChange(of: output) { proxy.scrollTo("end", anchor: .bottom) }
            }
            Divider()
            HStack(spacing: 8) {
                Button("Ctrl-C") { send("\u{03}") }.hoverHighlight()
                Button("Tab") { send("\t") }.hoverHighlight()
                Button("↑") { send("\u{1B}[A") }.hoverHighlight()
                TextField("Command", text: $input)
                    .textFieldStyle(.roundedBorder)
                    .font(.body.monospaced())
                    .focused($focused)
                    .onSubmit {
                        send(input + "\r")
                        input = ""
                    }
            }
            .padding(12)
        }
        .navigationTitle("Terminal")
        .task(id: server.connected) { if server.connected { open() } }
        .onAppear {
            focused = true
            watcher = model.watchTerminal { key, message in
                guard key == server.key else { return }
                switch message {
                case .terminalOutput(let m) where m.terminalId == terminalId:
                    // Offsets count UTF-16 units, as JavaScript strings do on the server.
                    let units = Array(m.data.utf16)
                    let skip = min(max(end - m.offset, 0), units.count)
                    guard skip < units.count else { return }
                    output = String((output + plainTerminalText(String(decoding: units[skip...], as: UTF16.self))).suffix(maxChars))
                    end = m.offset + units.count
                case .terminalExit(let m) where m.terminalId == terminalId:
                    exited = m.exitCode
                default:
                    break
                }
            }
        }
        .onDisappear {
            if let watcher { model.unwatchTerminal(watcher) }
            if let terminalId { model.sendRaw(.terminalDetach(TerminalDetachMessage(terminalId: terminalId)), server: server.key) }
        }
    }

    private func note(_ text: String, color: Color) -> some View {
        Text(text)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(color.opacity(0.12))
    }

    private func open() {
        model.request(Operations.terminalOpen, ["sessionId": .string(sessionId), "cols": 80, "rows": 40], server: server.key) { r in
            guard r.ok, let out = r.output, let t = try? ProtocolJSON.decode(TerminalOpenOutput.self, from: out).terminal else {
                error = r.error?.message ?? "Couldn't open the terminal"
                return
            }
            terminalId = t.terminalId
            exited = nil
            error = nil
            model.sendRaw(.terminalAttach(TerminalAttachMessage(terminalId: t.terminalId, afterOffset: end)), server: server.key)
        }
    }

    private func send(_ data: String) {
        guard let terminalId else { return }
        model.sendRaw(.terminalInput(TerminalInputMessage(terminalId: terminalId, data: data)), server: server.key)
    }
}
