import XCTest

/// The real app (UI, storage, sync engine) against the in-process fake server, with its own data
/// that starts empty. The macOS counterpart of Android's `TestGraph`.
@MainActor
func launchApp(network: String = "online", paired: Bool = true) -> XCUIApplication {
    let app = XCUIApplication()
    app.launchEnvironment = [
        "CONFIDENCE_PROFILE": "uitest",
        "CONFIDENCE_RESET": "1",
        "CONFIDENCE_FAKE_SERVER": "1",
        "CONFIDENCE_FAKE_NETWORK": network,
        "CONFIDENCE_FAKE_PAIRED": paired ? "1" : "0",
    ]
    app.launch()
    return app
}

extension XCUIApplication {
    /// Changes the fake network or server (see `AppModel.testHook`).
    func test(_ path: String) {
        open(URL(string: "confidence://test/\(path)")!)
    }

    func text(_ s: String) -> XCUIElement {
        descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", s, s)).firstMatch
    }

    func id(_ identifier: String) -> XCUIElement {
        descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    /// Starts a session from the toolbar's New Session button.
    func startSession(_ prompt: String) {
        let new = id("new-session")
        XCTAssertTrue(new.waitForExistence(timeout: 10))
        new.click()
        let input = id("message-input")
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        input.click()
        input.typeText(prompt)
        id("send").click()
    }
}

func waitGone(_ element: XCUIElement, timeout: TimeInterval = 5) -> Bool {
    let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: element)
    return XCTWaiter.wait(for: [gone], timeout: timeout) == .completed
}
