import XCTest

/// ci/mac-checks.sh puts one finished and one partly received recording in the app first.
final class WatchMemosUITests: XCTestCase {
    private func shoot(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot()); shot.name = name; shot.lifetime = .keepAlways; add(shot)
    }
    func testReadPlayAndDelete() {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.buttons["워치 기록"].waitForExistence(timeout: 20))
        app.buttons["워치 기록"].tap()
        let finished = app.staticTexts.matching(NSPredicate(format: "label CONTAINS '오늘 회의는'")).firstMatch
        XCTAssertTrue(finished.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["워치에서 받는 중 · 여기까지 저장됨"].exists)
        shoot(app, "memo-list")
        finished.tap()
        let play = app.buttons["듣기"]
        XCTAssertTrue(play.waitForExistence(timeout: 5))
        play.tap()
        XCTAssertTrue(app.buttons["정지"].waitForExistence(timeout: 5), "the recording did not play")
        shoot(app, "memo-detail")
        app.buttons["정지"].tap()
        XCTAssertTrue(play.waitForExistence(timeout: 5))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(finished.waitForExistence(timeout: 5))
        finished.swipeLeft()
        app.buttons.matching(NSPredicate(format: "label IN {'Delete', '삭제'}")).firstMatch.tap()
        XCTAssertTrue(finished.waitForNonExistence(timeout: 5))
        shoot(app, "memo-deleted")
    }
}
