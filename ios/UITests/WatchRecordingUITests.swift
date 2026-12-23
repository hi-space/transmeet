import XCTest

final class WatchRecordingUITests: XCTestCase {
    func testRecordAndStop() {
        let app = XCUIApplication()
        app.launch()
        app.buttons["녹음 시작"].tap()
        let allow = XCUIApplication(bundleIdentifier: "com.apple.Carousel").buttons.matching(
            NSPredicate(format: "label IN {'Allow', '허용', 'OK', '확인'}")).firstMatch
        if allow.waitForExistence(timeout: 5) { allow.tap() }
        let stop = app.buttons["녹음 끝내기"]
        let started = stop.waitForExistence(timeout: 10)
        add(XCTAttachment(screenshot: app.screenshot()))
        XCTAssertTrue(started, "recording did not start: \(app.staticTexts.allElementsBoundByIndex.map(\.label))")
        XCTAssertTrue(app.staticTexts["워치에 저장하는 중"].exists)
        // ci/mac-checks.sh speaks into the microphone and watches the file grow meanwhile.
        sleep(40)
        stop.tap()
        XCTAssertTrue(app.buttons["녹음 시작"].waitForExistence(timeout: 5))
        // No iPhone is paired, so the recording must still be on the watch.
        let waiting = app.staticTexts["아이폰으로 보낼 녹음 1개"].waitForExistence(timeout: 5)
        add(XCTAttachment(screenshot: app.screenshot()))
        XCTAssertTrue(waiting, "\(app.staticTexts.allElementsBoundByIndex.map(\.label))")
    }
}
