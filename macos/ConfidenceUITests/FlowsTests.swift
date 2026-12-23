import XCTest

/// End-to-end flows on the Mac: real UI, storage and sync engine against the fake server.
/// The counterpart of Android's `FlowsTest`.
@MainActor
final class FlowsTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    func testStartASessionOfflineThenReconnect() {
        let app = launchApp(network: "offline")
        app.startSession("hello from the train")
        XCTAssertTrue(app.text("hello from the train").waitForExistence(timeout: 5))
        XCTAssertTrue(app.id("message-status").exists)
        XCTAssertTrue(app.text("No network").waitForExistence(timeout: 5))
        // Starting a session is a create: it can be deleted later, so there is no Undo.
        XCTAssertFalse(app.buttons["Undo"].exists)

        app.test("network/online")
        XCTAssertTrue(app.text("You said: hello from the train").waitForExistence(timeout: 10))
        XCTAssertTrue(waitGone(app.id("message-status")))
    }

    func testAnUnsentNewSessionIsKeptAsADraft() {
        let app = launchApp()
        app.id("new-session").click()
        let input = app.id("message-input")
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        input.click()
        input.typeText("half a thought")
        app.text("Settled sessions").click()
        XCTAssertTrue(app.text("half a thought").waitForExistence(timeout: 5))
        app.text("half a thought").click()
        XCTAssertEqual(app.id("message-input").value as? String, "half a thought")
        app.id("send").click()
        XCTAssertTrue(app.text("You said: half a thought").waitForExistence(timeout: 10))
    }

    func testAnUnsentMessageIsPutBack() {
        let app = launchApp()
        app.startSession("first")
        XCTAssertTrue(app.text("You said: first").waitForExistence(timeout: 10))
        let input = app.id("message-input")
        input.click()
        input.typeText("second, not sent")
        app.text("Settled sessions").click()
        app.id("session-row").click()
        XCTAssertTrue(app.text("You said: first").waitForExistence(timeout: 10))
        XCTAssertEqual(app.id("message-input").value as? String, "second, not sent")
    }

    func testReturnSendsAndShiftReturnAddsALine() {
        let app = launchApp()
        app.startSession("first")
        XCTAssertTrue(app.text("You said: first").waitForExistence(timeout: 10))
        let input = app.id("message-input")
        input.click()
        input.typeText("one")
        input.typeKey(.return, modifierFlags: .shift)
        input.typeText("two\r")
        XCTAssertTrue(app.text("You said: one\ntwo").waitForExistence(timeout: 10))
    }

    func testTailscaleDownSaysSoAndOffersTheTailscaleApp() {
        let app = launchApp(network: "noVpn")
        XCTAssertTrue(app.text("Tailscale is off").waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Open Tailscale"].exists)
    }

    func testAServerWithANewerApiVersionShowsAWarning() {
        let app = launchApp(network: "offline")
        XCTAssertTrue(app.id("new-session").waitForExistence(timeout: 10))
        XCTAssertFalse(app.id("version-banner").exists)
        app.test("server/protocol/999")
        app.test("network/online")
        XCTAssertTrue(app.id("version-banner").waitForExistence(timeout: 10))
    }

    func testAServerWithTheSameApiVersionShowsNoWarning() {
        let app = launchApp()
        app.startSession("hi")
        XCTAssertTrue(app.text("You said: hi").waitForExistence(timeout: 10))
        XCTAssertFalse(app.id("version-banner").exists)
    }

    func testAnswerAnApproval() {
        let app = launchApp()
        app.startSession("approve: rm -rf build")
        let allow = app.id("option-allow")
        XCTAssertTrue(allow.waitForExistence(timeout: 10))
        XCTAssertTrue(app.text("rm -rf build").exists)
        allow.click()
        XCTAssertTrue(app.text("Answered: Allow").waitForExistence(timeout: 10))
    }

    func testSettleASessionAndUndoIt() {
        let app = launchApp()
        app.startSession("tidy up")
        XCTAssertTrue(app.text("You said: tidy up").waitForExistence(timeout: 10))
        app.id("session-menu").click()
        app.menuItems["Settle"].click()
        XCTAssertTrue(app.buttons["Undo"].waitForExistence(timeout: 5))
        app.buttons["Undo"].click()
        XCTAssertTrue(waitGone(app.buttons["Undo"]))
    }

    func testSettlingAWorkingSessionAsksFirst() {
        let app = launchApp()
        app.startSession("approve: ls")
        XCTAssertTrue(app.id("option-allow").waitForExistence(timeout: 10))
        app.id("session-menu").click()
        app.menuItems["Settle"].click()
        XCTAssertTrue(app.text("The agent is waiting for your answer. Settling the session stops it.").waitForExistence(timeout: 5))
        app.buttons["Cancel"].click()
        XCTAssertFalse(app.buttons["Undo"].waitForExistence(timeout: 2))
        XCTAssertTrue(app.id("option-allow").exists)

        app.id("session-menu").click()
        app.menuItems["Settle"].click()
        XCTAssertTrue(app.buttons["Settle"].waitForExistence(timeout: 5))
        app.buttons["Settle"].click()
        XCTAssertTrue(app.buttons["Undo"].waitForExistence(timeout: 5))
    }

    func testRepliesAreRenderedAsMarkdown() {
        let app = launchApp()
        app.startSession("some **bold** text")
        XCTAssertTrue(app.text("You said: some bold text").waitForExistence(timeout: 10))
        XCTAssertFalse(app.text("You said: some **bold**").exists)
    }

    func testASessionLinkOpensTheSession() {
        let app = launchApp()
        app.startSession("link me")
        XCTAssertTrue(app.text("You said: link me").waitForExistence(timeout: 10))
        app.text("Settled sessions").click()
        XCTAssertTrue(waitGone(app.text("You said: link me")))
        app.id("session-row").rightClick()
        app.menuItems["Copy Link"].click()
        let link = NSPasteboard.general.string(forType: .string) ?? ""
        XCTAssertTrue(link.hasPrefix("confidence://session"))
        app.open(URL(string: link)!)
        XCTAssertTrue(app.text("You said: link me").waitForExistence(timeout: 10))
    }

    func testPermanentDeleteAsksFirstAndCancelChangesNothing() {
        let app = launchApp()
        app.startSession("short lived")
        XCTAssertTrue(app.text("You said: short lived").waitForExistence(timeout: 10))
        app.id("session-menu").click()
        app.menuItems["Settle"].click()
        app.text("Settled sessions").click()
        app.id("session-row").rightClick()
        app.menuItems["Move to Trash"].click()
        app.text("Trash").click()
        XCTAssertTrue(app.text("30 days left").waitForExistence(timeout: 10))
        app.id("purge").click()
        XCTAssertTrue(app.text("Are you sure").waitForExistence(timeout: 5))
        app.buttons["Cancel"].click()
        XCTAssertTrue(app.text("short lived").exists)
    }

    func testAddAProjectFromAServerFolder() {
        let app = launchApp()
        XCTAssertTrue(app.id("new-session").waitForExistence(timeout: 10))
        app.buttons["Add project"].click()
        app.buttons["Existing Folder"].click()
        app.buttons["Choose a Folder…"].click()
        XCTAssertTrue(app.buttons["Choose This Folder"].waitForExistence(timeout: 5))
        app.buttons["Choose This Folder"].click()
        app.buttons["Add"].click()
        XCTAssertTrue(waitGone(app.buttons["Add"]))
    }

    func testScheduleANewSessionThenEditAndCancelIt() {
        let app = launchApp()
        app.id("new-session").click()
        let input = app.id("message-input")
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        input.click()
        input.typeText("nightly build")
        app.id("send-options").click()
        app.menuItems["Schedule…"].click()
        XCTAssertTrue(app.id("schedule-save").waitForExistence(timeout: 5))
        app.id("schedule-save").click()
        XCTAssertTrue(app.id("schedule-clear").waitForExistence(timeout: 5))
        app.id("send").click()
        XCTAssertTrue(app.text("Starts ").waitForExistence(timeout: 10))
        // A session that hasn't started takes no messages.
        XCTAssertFalse(app.id("message-input").exists)
        XCTAssertFalse(app.text("You said: nightly build").exists)

        app.id("schedule-edit").click()
        XCTAssertEqual(app.id("schedule-prompt").value as? String, "nightly build")
        app.id("schedule-save").click()
        XCTAssertTrue(app.buttons["Undo"].waitForExistence(timeout: 5))

        app.id("schedule-stop").click()
        XCTAssertTrue(waitGone(app.id("schedule-card")))
        XCTAssertTrue(app.buttons["Undo"].waitForExistence(timeout: 5))
    }

    func testScheduleAMessageInASessionThenStopIt() {
        let app = launchApp()
        app.startSession("first")
        XCTAssertTrue(app.text("You said: first").waitForExistence(timeout: 10))
        let input = app.id("message-input")
        input.click()
        input.typeText("check again later")
        app.id("send-options").click()
        app.menuItems["Schedule…"].click()
        XCTAssertTrue(app.id("schedule-save").waitForExistence(timeout: 5))
        app.id("schedule-save").click()
        XCTAssertTrue(app.text("Sends ").waitForExistence(timeout: 10))
        XCTAssertEqual(app.id("message-input").value as? String, "")

        app.id("schedule-stop").click()
        XCTAssertTrue(waitGone(app.id("schedule-card")))
    }

    func testScheduleANewSessionToStartWhenAnotherIsSettled() {
        let app = launchApp()
        app.startSession("first")
        XCTAssertTrue(app.text("You said: first").waitForExistence(timeout: 10))
        app.id("new-session").click()
        let input = app.id("message-input")
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        input.click()
        input.typeText("review it")
        app.id("schedule-picker").click()
        XCTAssertTrue(app.id("schedule-save").waitForExistence(timeout: 5))
        app.text("When a session is settled").click()
        let first = app.radioButtons["first"]
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        XCTAssertFalse(app.id("schedule-repeat").exists)
        XCTAssertFalse(app.id("schedule-save").isEnabled)
        first.click()
        app.id("schedule-save").click()
        XCTAssertTrue(app.text("When \"first\" is settled").waitForExistence(timeout: 5))

        app.id("send").click()
        let target = app.id("schedule-target")
        XCTAssertTrue(target.waitForExistence(timeout: 10))
        XCTAssertTrue(app.text("Starts when").exists)
        XCTAssertFalse(app.id("message-input").exists)
        target.click()
        XCTAssertTrue(app.text("You said: first").waitForExistence(timeout: 10))

        app.id("session-menu").click()
        app.menuItems["Settle"].click()
        app.text("review it").click()
        XCTAssertTrue(app.text("You said: review it").waitForExistence(timeout: 10))
    }
}

/// Pairing on first run and from links. The counterpart of Android's `PairingTest`.
@MainActor
final class PairingTests: XCTestCase {
    private let link = "confidence://pair?v=1&url=https%3A%2F%2Fbox.tail1234.ts.net&name=box&id=srv-fake"

    override func setUp() {
        continueAfterFailure = false
    }

    func testFirstRunAsksToPairNotForAnAddress() {
        let app = launchApp(paired: false)
        XCTAssertTrue(app.text("Pair with your server").waitForExistence(timeout: 10))
        XCTAssertTrue(app.id("pairing-link").exists)
        XCTAssertTrue(app.buttons["Paste QR Image"].exists)
        XCTAssertTrue(app.buttons["Choose QR Image…"].exists)
    }

    func testPastingABadLinkSaysWhyAndAGoodOnePairs() {
        let app = launchApp(paired: false)
        let field = app.id("pairing-link")
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.click()
        field.typeText("example.com\r")
        XCTAssertFalse(app.id("new-session").waitForExistence(timeout: 2))
        field.typeKey("a", modifierFlags: .command)
        field.typeText(link + "\r")
        XCTAssertTrue(app.id("new-session").waitForExistence(timeout: 10))
    }

    func testPastingAWebAppAddressPairs() {
        let app = launchApp(paired: false)
        let field = app.id("pairing-link")
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.click()
        field.typeText("https://box.tail1234.ts.net:7443/\r")
        XCTAssertTrue(app.id("new-session").waitForExistence(timeout: 10))
    }

    func testOpeningALinkAsksFirstThenPairs() {
        let app = launchApp(paired: false)
        XCTAssertTrue(app.id("pairing-link").waitForExistence(timeout: 10))
        app.open(URL(string: link)!)
        XCTAssertTrue(app.text("Pair with box?").waitForExistence(timeout: 5))
        app.buttons["Pair"].firstMatch.click()
        XCTAssertTrue(app.id("new-session").waitForExistence(timeout: 10))
    }

    func testCancellingALinkChangesNothing() {
        let app = launchApp(paired: false)
        XCTAssertTrue(app.id("pairing-link").waitForExistence(timeout: 10))
        app.open(URL(string: link)!)
        XCTAssertTrue(app.text("Pair with box?").waitForExistence(timeout: 5))
        app.buttons["Cancel"].click()
        XCTAssertTrue(app.id("pairing-link").exists)
        XCTAssertFalse(app.id("new-session").exists)
    }
}
