import ConfidenceCore
import SwiftUI

/// Draws a message as Markdown: headings, emphasis, code, links (bare URLs too), lists, quotes, tables and rules.
struct MarkdownView: View {
    let blocks: [MdBlock]

    init(_ text: String) {
        blocks = parseMarkdown(text)
    }

    var body: some View {
        Blocks(blocks: blocks, spacing: 8)
            .textSelection(.enabled)
    }
}

private struct Blocks: View {
    let blocks: [MdBlock]
    let spacing: CGFloat

    var body: some View {
        VStack(alignment: .leading, spacing: spacing) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, b in BlockView(block: b) }
        }
    }
}

private struct BlockView: View {
    let block: MdBlock

    var body: some View {
        switch block {
        case .paragraph(let i):
            Text(attributed(i)).fixedSize(horizontal: false, vertical: true)
        case .heading(let level, let i):
            Text(attributed(i))
                .font(level == 1 ? .title2 : level == 2 ? .title3 : .headline)
                .fontWeight(.semibold)
        case .code(let code):
            ScrollView(.horizontal) {
                Text(code.trimmingTrailingNewlines()).font(.callout.monospaced()).padding(10)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.quaternary.opacity(0.6), in: .rect(cornerRadius: 6))
        case .quote(let inner):
            HStack(spacing: 10) {
                RoundedRectangle(cornerRadius: 1.5).fill(.separator).frame(width: 3)
                Blocks(blocks: inner, spacing: 8)
            }
            .fixedSize(horizontal: false, vertical: true)
        case .list(let ordered, let start, let items):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { i, item in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(ordered ? "\(start + i)." : "•").frame(minWidth: 20, alignment: .trailing)
                        Blocks(blocks: item, spacing: 4)
                    }
                }
            }
        case .rule:
            Divider().padding(.vertical, 4)
        case .table(let rows):
            ScrollView(.horizontal) {
                Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { r, row in
                        if r > 0 { Divider() }
                        GridRow {
                            ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                                Text(attributed(cell.content))
                                    .fontWeight(cell.header ? .semibold : .regular)
                                    .frame(minWidth: 48, maxWidth: 240, alignment: .leading)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                            }
                        }
                    }
                }
                .overlay(RoundedRectangle(cornerRadius: 4).stroke(.separator))
                .padding(1)
            }
        }
    }
}

private func attributed(_ inlines: [MdInline]) -> AttributedString {
    var out = AttributedString()
    for i in inlines { out += attributed(i) }
    return out
}

private func attributed(_ inline: MdInline) -> AttributedString {
    switch inline {
    case .text(let s):
        return AttributedString(s)
    case .lineBreak:
        return AttributedString("\n")
    case .code(let s):
        var a = AttributedString(s)
        a.inlinePresentationIntent = .code
        a.backgroundColor = Color.secondary.opacity(0.15)
        return a
    case .emphasis(let i): return adding(.emphasized, to: attributed(i))
    case .strong(let i): return adding(.stronglyEmphasized, to: attributed(i))
    case .strike(let i): return adding(.strikethrough, to: attributed(i))
    case .link(let url, let i):
        var a = attributed(i)
        if let u = URL(string: url) {
            a.link = u
            a.underlineStyle = .single
        }
        return a
    }
}

private func adding(_ intent: InlinePresentationIntent, to a: AttributedString) -> AttributedString {
    var a = a
    for run in a.runs {
        a[run.range].inlinePresentationIntent = (run.inlinePresentationIntent ?? []).union(intent)
    }
    return a
}

private extension String {
    func trimmingTrailingNewlines() -> String {
        var s = self
        while s.hasSuffix("\n") { s.removeLast() }
        return s
    }
}
