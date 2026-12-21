import XCTest
@testable import ConfidenceCore

/// Matches `HelpersTest.mcpToolNamesSplitIntoTheServersFirstWordAndTheRest` on Android.
final class ToolNameTests: XCTestCase {
    func testMcpToolNamesSplitIntoTheServersFirstWordAndTheRest() {
        XCTAssertEqual(McpToolLabel("mcp__confidence_session__wait_for_tasks"), McpToolLabel(lead: "confidence", rest: " session: wait for tasks"))
        XCTAssertEqual(McpToolLabel("mcp__github__create_issue"), McpToolLabel(lead: "github", rest: ": create issue"))
        XCTAssertNil(McpToolLabel("Bash"))
        XCTAssertNil(McpToolLabel("mcp__broken"))
    }
}
