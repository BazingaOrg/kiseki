import XCTest

final class FlowTests: XCTestCase {
    func testSampleCanExportFromNonlinearEditorAndOpenResults() {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.buttons["从图库新建日记"].waitForExistence(timeout: 10))
        if app.buttons["试做一篇示例"].exists {
            app.buttons["试做一篇示例"].tap()
        } else {
            app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "海风与日光 · 示例")).firstMatch.tap()
        }
        app.buttons["照片"].tap()
        XCTAssertTrue(app.buttons["继续从图库添加"].isHittable)
        XCTAssertTrue(app.buttons["补齐旁白"].isHittable)
        XCTAssertTrue(app.buttons["照片顺序"].isHittable)
        let firstPhoto = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "第 1 张照片")).firstMatch
        XCTAssertTrue(firstPhoto.waitForExistence(timeout: 5))
        firstPhoto.tap()
        let caption = app.textViews["为这张照片留一句话"]
        XCTAssertTrue(caption.waitForExistence(timeout: 5))
        let original = caption.value as? String ?? ""
        let expected = original == "静态导出旁白" ? "静态导出文字" : "静态导出旁白"
        replaceText(caption, with: expected)
        dismissKeyboard(app)
        let hintPlaceholder = "给 AI 的线索：人物、地点等（选填）"
        let hint = app.textFields[hintPlaceholder]
        replaceText(hint, with: "静态导出线索", placeholder: hintPlaceholder)
        dismissKeyboard(app)
        let stillExport = app.buttons["导出这张静态图"]
        XCTAssertTrue(stillExport.waitForExistence(timeout: 5))
        var scrollAttempts = 0
        while !stillExport.isHittable && scrollAttempts < 5 {
            app.swipeUp()
            scrollAttempts += 1
        }
        stillExport.tap()
        XCTAssertTrue(app.navigationBars["已完成的日记"].waitForExistence(timeout: 90))
        let outputManagement = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "管理成果 ")).firstMatch
        XCTAssertTrue(outputManagement.waitForExistence(timeout: 5))
        XCTAssertTrue(outputManagement.isHittable)
        app.buttons["完成"].tap()
        firstPhoto.tap()
        XCTAssertTrue(caption.waitForExistence(timeout: 5))
        XCTAssertEqual(caption.value as? String, expected)
        XCTAssertEqual(hint.value as? String, "静态导出线索")
        app.buttons["完成"].tap()
        app.buttons["画面"].tap()
        XCTAssertTrue(app.switches["显示图片旁白"].isHittable)
        XCTAssertFalse(app.staticTexts["呈现方式"].exists)
        XCTAssertFalse(app.buttons["暖胶片"].exists)
        let lookImage = XCTAttachment(screenshot: app.screenshot())
        lookImage.name = "Simplified image settings"
        lookImage.lifetime = .keepAlways
        add(lookImage)
        app.buttons["声音"].tap()
        app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "无声影像")).firstMatch.tap()
        let clearSound = app.buttons["清除并选择无声"]
        if clearSound.waitForExistence(timeout: 1) { clearSound.tap() }
        XCTAssertTrue(app.staticTexts["soundFeedback"].waitForExistence(timeout: 3))
        app.buttons["importMusic"].tap()
        let cancel = app.buttons.matching(NSPredicate(format: "label IN %@", ["取消", "Cancel"])).firstMatch
        XCTAssertTrue(cancel.waitForExistence(timeout: 8))
        let filePicker = XCTAttachment(screenshot: app.screenshot())
        filePicker.name = "Music file picker"
        filePicker.lifetime = .keepAlways
        add(filePicker)
        cancel.tap()
        let preview = app.buttons["预览"]
        XCTAssertTrue(preview.waitForExistence(timeout: 10))
        preview.tap()
        app.buttons["静态图"].tap()
        XCTAssertTrue(app.buttons["下一张照片"].waitForExistence(timeout: 5))
        let total = app.staticTexts["stillPhotoPosition"].label.components(separatedBy: "，共 ").last ?? ""
        XCTAssertFalse(total.isEmpty)
        app.buttons["下一张照片"].tap()
        XCTAssertEqual(app.staticTexts["stillPhotoPosition"].label, "第 2 张，共 \(total)")
        app.buttons["预览第 1 张照片"].tap()
        XCTAssertEqual(app.staticTexts["stillPhotoPosition"].label, "第 1 张，共 \(total)")
        let stillPicker = XCTAttachment(screenshot: app.screenshot())
        stillPicker.name = "Thumbnail still photo picker"
        stillPicker.lifetime = .keepAlways
        add(stillPicker)
        app.buttons["视频"].tap()
        let export = app.buttons["制作这支影像"]
        XCTAssertTrue(export.waitForExistence(timeout: 5))
        if !export.isHittable { app.swipeUp() }
        if export.frame.maxY > preview.frame.minY { app.swipeUp() }
        XCTAssertLessThanOrEqual(export.frame.maxY, preview.frame.minY)
        let previewImage = XCTAttachment(screenshot: app.screenshot())
        previewImage.name = "Native compact preview"
        previewImage.lifetime = .keepAlways
        add(previewImage)
        export.tap()
        XCTAssertTrue(app.navigationBars["已完成的日记"].waitForExistence(timeout: 90))
        let image = XCTAttachment(screenshot: app.screenshot())
        image.name = "Native export results"
        image.lifetime = .keepAlways
        add(image)
    }
    func testPhotoCaptionDoneSavesAndEditorControlsAreNamed() {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.buttons["从图库新建日记"].waitForExistence(timeout: 10))
        if app.buttons["试做一篇示例"].exists {
            app.buttons["试做一篇示例"].tap()
        } else {
            app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "海风与日光 · 示例")).firstMatch.tap()
        }
        app.buttons["照片"].tap()
        let firstPhoto = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "第 1 张照片")).firstMatch
        XCTAssertTrue(firstPhoto.waitForExistence(timeout: 5))
        firstPhoto.tap()
        let caption = app.textViews["为这张照片留一句话"]
        XCTAssertTrue(caption.waitForExistence(timeout: 5))
        let original = caption.value as? String ?? ""
        let expected = original == "回归旁白" ? "回归文字" : "回归旁白"
        replaceText(caption, with: expected)
        app.buttons["完成"].tap()
        firstPhoto.tap()
        XCTAssertTrue(caption.waitForExistence(timeout: 5))
        XCTAssertEqual(caption.value as? String, expected)
        app.buttons["完成"].tap()
        firstPhoto.tap()
        XCTAssertTrue(caption.waitForExistence(timeout: 5))
        let hintPlaceholder = "给 AI 的线索：人物、地点等（选填）"
        let hint = app.textFields[hintPlaceholder]
        replaceText(hint, with: String(repeating: "线", count: 41), placeholder: hintPlaceholder)
        dismissKeyboard(app)
        let saveText = app.buttons["保存文字"]
        XCTAssertTrue(saveText.waitForExistence(timeout: 2))
        XCTAssertFalse(saveText.isEnabled)
        let stillExport = app.buttons["导出这张静态图"]
        XCTAssertTrue(stillExport.waitForExistence(timeout: 2))
        XCTAssertFalse(stillExport.isEnabled)
        XCTAssertFalse(app.buttons["完成"].isEnabled)
        app.buttons["取消"].tap()
        let discard = app.buttons["放弃修改"]
        XCTAssertTrue(discard.waitForExistence(timeout: 2))
        discard.tap()
        let imageTab = app.buttons["画面"]
        let imageTabHittable = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hittable == true"), object: imageTab)
        XCTAssertEqual(XCTWaiter.wait(for: [imageTabHittable], timeout: 3), .completed)
        imageTab.tap()
        XCTAssertTrue(app.sliders["每张照片停留"].waitForExistence(timeout: 5))
        app.buttons["胶片"].tap()
        XCTAssertTrue(app.sliders["胶片强度"].waitForExistence(timeout: 5))
    }

    func testAIPrivacyConsentCanBeCancelledAndDiaryManagementIsReachable() {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.buttons["从图库新建日记"].waitForExistence(timeout: 10))
        if app.buttons["试做一篇示例"].exists {
            app.buttons["试做一篇示例"].tap()
        } else {
            app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "海风与日光 · 示例")).firstMatch.tap()
        }
        let back = app.navigationBars.buttons["kiseki · 軌跡"]
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        back.tap()
        let management = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "管理日记 ")).firstMatch
        XCTAssertTrue(management.waitForExistence(timeout: 5))
        XCTAssertTrue(management.isHittable)
        management.tap()
        let delete = app.buttons["删除这篇日记"]
        XCTAssertTrue(delete.waitForExistence(timeout: 3))
        delete.tap()
        let confirmDeletion = app.buttons["删除日记与 App 内的素材"]
        XCTAssertTrue(confirmDeletion.waitForExistence(timeout: 3))
        app.swipeDown()
        XCTAssertFalse(confirmDeletion.waitForExistence(timeout: 1))
        app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "海风与日光 · 示例")).firstMatch.tap()
        app.buttons["照片"].tap()
        app.buttons["补齐旁白"].tap()
        let batchPrivacy = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "缩小后的照片预览及已保存的文字线索会发送给 DeepSeek")).firstMatch
        XCTAssertTrue(batchPrivacy.waitForExistence(timeout: 3))
        let send = app.buttons["发送缩小预览并生成"]
        app.swipeDown()
        XCTAssertFalse(send.waitForExistence(timeout: 1))
        let firstPhoto = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "第 1 张照片")).firstMatch
        XCTAssertTrue(firstPhoto.waitForExistence(timeout: 5))
        firstPhoto.tap()
        let generate = app.buttons.matching(NSPredicate(format: "label IN %@", ["生成图片旁白", "重新生成旁白"])).firstMatch
        XCTAssertTrue(generate.waitForExistence(timeout: 3))
        var generateScrollAttempts = 0
        while !generate.isHittable && generateScrollAttempts < 5 {
            app.swipeUp()
            generateScrollAttempts += 1
        }
        XCTAssertTrue(generate.isHittable)
        generate.tap()
        let singlePrivacy = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "缩小后的照片预览及你填写的文字线索会发送给 DeepSeek")).firstMatch
        XCTAssertTrue(singlePrivacy.waitForExistence(timeout: 3))
        app.swipeDown()
        XCTAssertFalse(send.waitForExistence(timeout: 1))
    }

    func testSettingsServicesAreReadableAndKeyEntryIsReachable() {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.buttons["设置"].waitForExistence(timeout: 10))
        app.buttons["设置"].tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "图片旁白服务")).firstMatch.waitForExistence(timeout: 5))
        let settingsImage = XCTAttachment(screenshot: app.screenshot())
        settingsImage.name = "Grouped settings"
        settingsImage.lifetime = .keepAlways
        add(settingsImage)
        app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "图片旁白服务")).firstMatch.tap()
        XCTAssertTrue(app.secureTextFields["DeepSeek API Key"].waitForExistence(timeout: 5))
    }

    private func replaceText(_ element: XCUIElement, with text: String, placeholder: String? = nil) {
        let value = element.value as? String ?? ""
        let current = value == placeholder ? "" : value
        guard current != text else { return }
        element.tap()
        if !current.isEmpty {
            element.coordinate(withNormalizedOffset: CGVector(dx: 0.99, dy: 0.99)).tap()
            element.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: current.count))
        }
        element.typeText(text)
    }

    private func dismissKeyboard(_ app: XCUIApplication) {
        let returnKey = app.keyboards.buttons.matching(NSPredicate(format: "label IN %@", ["return", "Return", "完成", "Done", "换行"])).firstMatch
        if returnKey.waitForExistence(timeout: 1) { returnKey.tap() }
    }

}
