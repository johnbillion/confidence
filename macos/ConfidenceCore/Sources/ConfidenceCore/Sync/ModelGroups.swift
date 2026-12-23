import Foundation

public struct ModelGroup: Equatable, Sendable {
    public let label: String
    public let models: [AgentModel]

    public init(label: String, models: [AgentModel]) {
        self.label = label
        self.models = models
    }
}

private let tierLabels: [(ModelTier?, String)] = [
    (.mostCapable, "Most capable"),
    (.balanced, "Balanced"),
    (.fast, "Fast and cheap"),
    (nil, "Other"),
]

/// The model list grouped by tier, in the server's order within each group, leaving out empty groups.
public func modelGroups(_ models: [AgentModel]) -> [ModelGroup] {
    tierLabels
        .map { tier, label in ModelGroup(label: label, models: models.filter { $0.tier == tier }) }
        .filter { !$0.models.isEmpty }
}
