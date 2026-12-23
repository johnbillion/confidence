import XCTest
@testable import ConfidenceCore

/// Matches `ModelGroupsTest` on Android.
final class ModelGroupsTests: XCTestCase {
    func testGroupsByTierInAFixedOrderKeepingTheServersOrderAndLeavingOutEmptyGroups() {
        let groups = modelGroups([
            AgentModel(id: "new", name: "New"),
            AgentModel(id: "small", name: "Small", tier: .fast),
            AgentModel(id: "large", name: "Large", tier: .mostCapable, tags: ["Security"]),
            AgentModel(id: "tiny", name: "Tiny", tier: .fast),
        ])
        XCTAssertEqual(groups.map(\.label), ["Most capable", "Fast and cheap", "Other"])
        XCTAssertEqual(groups.map { $0.models.map(\.id) }, [["large"], ["small", "tiny"], ["new"]])
        XCTAssertEqual(modelGroups([]), [])
    }
}
