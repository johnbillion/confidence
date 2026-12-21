import Foundation

/// An MCP tool's name split for showing: `mcp__confidence_session__wait_for_tasks` gives
/// `lead` "confidence" and `rest` " session: wait for tasks", the lead shown in bold.
public struct McpToolLabel: Equatable, Sendable {
    public let lead: String
    public let rest: String

    public init(lead: String, rest: String) {
        self.lead = lead
        self.rest = rest
    }

    /// Nil for a tool that isn't an MCP tool.
    public init?(_ name: String) {
        guard name.hasPrefix("mcp__") else { return nil }
        let body = name.dropFirst(5)
        guard let split = body.range(of: "__"), split.lowerBound > body.startIndex, split.upperBound < body.endIndex else { return nil }
        let words = body[..<split.lowerBound].split(separator: "_", omittingEmptySubsequences: false).map(String.init)
        lead = words[0]
        rest = words.dropFirst().map { " \($0)" }.joined() + ": " + body[split.upperBound...].replacingOccurrences(of: "_", with: " ")
    }
}
