import XCTest
@testable import ConfidenceCore

/// Ports `AutolinkTest.kt`, plus the block types the chat draws.
final class MarkdownTests: XCTestCase {
    func testLinksBareUrlsAndLeavesTheRest() {
        XCTAssertEqual(
            autolinks("See https://example.com/a?b=1 now"),
            [AutolinkRun("See "), AutolinkRun("https://example.com/a?b=1", "https://example.com/a?b=1"), AutolinkRun(" now")]
        )
    }

    func testWwwUrlsGetHttps() {
        XCTAssertEqual(autolinks("www.example.com"), [AutolinkRun("www.example.com", "https://www.example.com")])
    }

    func testTrailingPunctuationIsNotPartOfTheUrl() {
        XCTAssertEqual(autolinks("Go to http://x.io/path."), [AutolinkRun("Go to "), AutolinkRun("http://x.io/path", "http://x.io/path"), AutolinkRun(".")])
        XCTAssertEqual(autolinks("(https://x.io/a),"), [AutolinkRun("("), AutolinkRun("https://x.io/a", "https://x.io/a"), AutolinkRun("),")])
        XCTAssertEqual(
            autolinks("https://en.wikipedia.org/wiki/A_(b)"),
            [AutolinkRun("https://en.wikipedia.org/wiki/A_(b)", "https://en.wikipedia.org/wiki/A_(b)")]
        )
    }

    func testTextWithoutUrlsIsOnePlainRun() {
        XCTAssertEqual(autolinks("no links: http:// or www."), [AutolinkRun("no links: http:// or www.")])
    }

    func testParsesTheBlocksTheChatDraws() {
        let blocks = parseMarkdown("""
        # Title

        Some **bold**, *italic*, ~~gone~~ and `code`.
        Next line

        - one
        - two

        3. three

        > quoted

        ```
        let x = 1
        ```

        ---

        | A | B |
        | - | - |
        | 1 | 2 |
        """)
        XCTAssertEqual(blocks, [
            .heading(level: 1, [.text("Title")]),
            .paragraph([
                .text("Some "), .strong([.text("bold")]), .text(", "), .emphasis([.text("italic")]), .text(", "),
                .strike([.text("gone")]), .text(" and "), .code("code"), .text("."), .lineBreak, .text("Next line"),
            ]),
            .list(ordered: false, start: 1, items: [[.paragraph([.text("one")])], [.paragraph([.text("two")])]]),
            .list(ordered: true, start: 3, items: [[.paragraph([.text("three")])]]),
            .quote([.paragraph([.text("quoted")])]),
            .code("let x = 1\n"),
            .rule,
            .table([
                [MdCell(header: true, content: [.text("A")]), MdCell(header: true, content: [.text("B")])],
                [MdCell(header: false, content: [.text("1")]), MdCell(header: false, content: [.text("2")])],
            ]),
        ])
    }

    func testBareUrlsInTextBecomeLinksButLinkTextIsLeftAlone() {
        XCTAssertEqual(parseMarkdown("See https://x.io and [www.y.io](https://z.io)"), [
            .paragraph([
                .text("See "), .link(url: "https://x.io", [.text("https://x.io")]), .text(" and "),
                .link(url: "https://z.io", [.text("www.y.io")]),
            ]),
        ])
    }
}
