import Foundation
import Markdown

/// A parsed message, simplified to what the chat draws: the same subset as Android's `Markdown.kt`.
public indirect enum MdBlock: Equatable, Sendable {
    case paragraph([MdInline])
    case heading(level: Int, [MdInline])
    case code(String)
    case quote([MdBlock])
    case list(ordered: Bool, start: Int, items: [[MdBlock]])
    case rule
    /// The header row first.
    case table([[MdCell]])
}

public struct MdCell: Equatable, Sendable {
    public var header: Bool
    public var content: [MdInline]
}

public indirect enum MdInline: Equatable, Sendable {
    case text(String)
    case code(String)
    case emphasis([MdInline])
    case strong([MdInline])
    case strike([MdInline])
    case link(url: String, [MdInline])
    case lineBreak
}

public struct AutolinkRun: Equatable, Sendable {
    public var text: String
    public var url: String?

    public init(_ text: String, _ url: String? = nil) {
        self.text = text
        self.url = url
    }
}

public func parseMarkdown(_ text: String) -> [MdBlock] {
    Document(parsing: text).children.map(block)
}

private func block(_ m: Markup) -> MdBlock {
    switch m {
    case let p as Paragraph: return .paragraph(inlines(p))
    case let h as Heading: return .heading(level: h.level, inlines(h))
    case let c as CodeBlock: return .code(c.code)
    case let h as HTMLBlock: return .code(h.rawHTML)
    case let q as BlockQuote: return .quote(q.children.map(block))
    case let l as OrderedList: return .list(ordered: true, start: Int(l.startIndex), items: l.listItems.map { $0.children.map(block) })
    case let l as UnorderedList: return .list(ordered: false, start: 1, items: l.listItems.map { $0.children.map(block) })
    case is ThematicBreak: return .rule
    case let t as Markdown.Table:
        let head = [Array(t.head.cells).map { MdCell(header: true, content: inlines($0)) }]
        let body = t.body.rows.map { row in Array(row.cells).map { MdCell(header: false, content: inlines($0)) } }
        return .table(head + body)
    default: return .paragraph([.text(plain(m))])
    }
}

private func inlines(_ m: Markup, inLink: Bool = false) -> [MdInline] {
    m.children.flatMap { inline($0, inLink: inLink) }
}

private func inline(_ m: Markup, inLink: Bool) -> [MdInline] {
    switch m {
    case let t as Markdown.Text:
        if inLink { return [.text(t.string)] }
        return autolinks(t.string).map { run in run.url.map { .link(url: $0, [.text(run.text)]) } ?? .text(run.text) }
    case let c as InlineCode: return [.code(c.code)]
    case let e as Emphasis: return [.emphasis(inlines(e, inLink: inLink))]
    case let s as Strong: return [.strong(inlines(s, inLink: inLink))]
    case let s as Strikethrough: return [.strike(inlines(s, inLink: inLink))]
    case let l as Markdown.Link: return [.link(url: l.destination ?? "", inlines(l, inLink: true))]
    // Agents write single line breaks meaning a new line, so keep them.
    case is SoftBreak, is LineBreak: return [.lineBreak]
    case let h as InlineHTML: return [.text(h.rawHTML)]
    default: return inlines(m, inLink: inLink)
    }
}

private func plain(_ m: Markup) -> String {
    switch m {
    case let t as Markdown.Text: t.string
    case let c as InlineCode: c.code
    case is SoftBreak, is LineBreak: "\n"
    default: m.children.map(plain).joined()
    }
}

private let bareURL = try! NSRegularExpression(pattern: #"\b(?:https?://|www\.)[^\s<>]+"#, options: [.caseInsensitive])

/// Splits text into plain runs and bare URLs, trimming trailing punctuation and an unmatched `)` as GFM does.
public func autolinks(_ text: String) -> [AutolinkRun] {
    var runs: [AutolinkRun] = []
    let ns = text as NSString
    var at = 0
    for match in bareURL.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
        var url = ns.substring(with: match.range)
        while let last = url.last {
            if "?!.,:*_~'\";".contains(last) {
                url.removeLast()
            } else if last == ")" && url.filter({ $0 == ")" }).count > url.filter({ $0 == "(" }).count {
                url.removeLast()
            } else {
                break
            }
        }
        if url.isEmpty || url.lowercased() == "www." || url.hasSuffix("://") { continue }
        if match.range.location > at { runs.append(AutolinkRun(ns.substring(with: NSRange(location: at, length: match.range.location - at)))) }
        runs.append(AutolinkRun(url, url.lowercased().hasPrefix("www.") ? "https://\(url)" : url))
        at = match.range.location + (url as NSString).length
    }
    if at < ns.length { runs.append(AutolinkRun(ns.substring(from: at))) }
    return runs
}
