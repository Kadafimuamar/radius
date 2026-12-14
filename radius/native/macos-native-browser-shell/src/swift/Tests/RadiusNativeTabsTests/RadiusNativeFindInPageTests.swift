import AppKit
import Foundation
import XCTest

@testable import RadiusNativeTabs

final class RadiusNativeFindInPageTests: XCTestCase {
  @MainActor
  func testSearchTextUsesCenteredSingleLineBoundsForPlaceholderAndQueries() throws {
    let request = try JSONDecoder().decode(RadiusNativeFindInPageRequest.self,
      from: Data(#"{"viewportRect":{"x":0,"y":0,"width":800,"height":600}}"#.utf8))
    let view = RadiusNativeFindInPageView(request: request)
    let field = view.searchField
    let cell = try XCTUnwrap(field.cell)
    let lineHeight = ceil(NSAttributedString(string: "Mg", attributes: [.font: field.font!]).size().height)
    for query in ["", "copper", "Agjp", String(repeating: "copper ", count: 40)] {
      field.stringValue = query
      let textRect = cell.drawingRect(forBounds: field.bounds)
      XCTAssertEqual(textRect.height, lineHeight, "The cell must not top-align inside the full control height")
      XCTAssertEqual(textRect.midY, field.bounds.midY, accuracy: 0.5)
      XCTAssertEqual(field.frame.midY, view.bounds.midY)
      XCTAssertTrue(cell.usesSingleLineMode)
      XCTAssertTrue(cell.isScrollable)
      XCTAssertFalse(cell.wraps)
    }
  }

  @MainActor
  func testFocusedEditorKeepsTheCenteredTextOrigin() throws {
    let request = try JSONDecoder().decode(RadiusNativeFindInPageRequest.self,
      from: Data(#"{"viewportRect":{"x":0,"y":0,"width":800,"height":600}}"#.utf8))
    let panel = FindTestPanel(contentRect: CGRect(x: 0, y: 0, width: 300, height: 32),
      styleMask: .borderless, backing: .buffered, defer: false)
    panel.isReleasedWhenClosed = false
    let view = RadiusNativeFindInPageView(request: request)
    panel.contentView = view
    let field = view.searchField
    for query in ["", "copper", "Agjp"] {
      field.stringValue = query
      field.selectText(nil)
      let editor = try XCTUnwrap(field.currentEditor() as? NSTextView)
      let editorRect = field.convert(editor.bounds, from: editor)
      let textRect = field.cell!.drawingRect(forBounds: field.bounds)
      XCTAssertEqual(editorRect.minY, textRect.minY, accuracy: 0.5)
      XCTAssertEqual(editor.selectedRange(), NSRange(location: 0, length: query.utf16.count))
      panel.makeFirstResponder(nil)
    }
    XCTAssertFalse(panel.isVisible, "Native editor test must not show a window")
  }

  @MainActor
  func testSingleSurfaceChromeAndControlsInBothAppearances() throws {
    for (name, appearance, red, green, blue) in [
      (NSAppearance.Name.aqua, "light", 247.0, 247.0, 248.0),
      (.darkAqua, "dark", 31.0, 31.0, 34.0),
    ] {
      let request = try JSONDecoder().decode(RadiusNativeFindInPageRequest.self,
        from: Data("""
        {"viewportRect":{"x":0,"y":0,"width":800,"height":600},"appearance":"\(appearance)"}
        """.utf8))
      let view = RadiusNativeFindInPageView(request: request)
      view.appearance = NSAppearance(named: name)
      view.viewDidChangeEffectiveAppearance()
      let fill = try XCTUnwrap(view.layer?.backgroundColor).components!
      XCTAssertEqual(fill[0], red / 255, accuracy: 0.001)
      XCTAssertEqual(fill[1], green / 255, accuracy: 0.001)
      XCTAssertEqual(fill[2], blue / 255, accuracy: 0.001)
      XCTAssertEqual(fill[3], 1)
      XCTAssertEqual(view.layer?.cornerRadius, 8)
      XCTAssertGreaterThan(view.layer?.borderWidth ?? 0, 0)
      XCTAssertFalse(view.searchField.isBordered)
      XCTAssertFalse(view.searchField.isBezeled)
      XCTAssertFalse(view.searchField.drawsBackground)
      XCTAssertTrue(view.searchField.isEditable)
      XCTAssertTrue(view.searchField.isSelectable)
      XCTAssertEqual(view.frame.size, CGSize(width: 300, height: 32))
      let buttons = view.subviews.compactMap { $0 as? NSButton }
      let frames = buttons.map(\.frame)
      XCTAssertEqual(frames.map(\.size), Array(repeating: CGSize(width: 24, height: 24), count: 3))
      view.update(value: "copper", matchCount: 4, activeMatchOrdinal: 1)
      XCTAssertTrue(buttons.allSatisfy(\.isEnabled))
      view.update(value: "absent", matchCount: 0, activeMatchOrdinal: 0)
      XCTAssertEqual(buttons.map(\.isEnabled), [false, false, true])
      XCTAssertEqual(buttons.map(\.frame), frames)
      view.appearance?.performAsCurrentDrawingAppearance {
        let text = view.searchField.textColor!.usingColorSpace(.sRGB)!
        if appearance == "dark" { XCTAssertGreaterThan(text.redComponent, 0.7) }
        else { XCTAssertLessThan(text.redComponent, 0.3) }
      }
      view.applyAppearance(increasedContrast: true)
      XCTAssertEqual(view.layer?.borderWidth, 1)
      XCTAssertEqual(view.layer?.borderColor?.alpha ?? 0, 0.55, accuracy: 0.001)
      XCTAssertEqual(buttons.map(\.frame), frames)
    }
  }

  @MainActor
  func testChromeTracksBackingScaleAndIncreasedContrastWithoutShadow() throws {
    let request = try JSONDecoder().decode(RadiusNativeFindInPageRequest.self,
      from: Data(#"{"viewportRect":{"x":0,"y":0,"width":800,"height":600},"appearance":"light"}"#.utf8))
    let panel = FindTestPanel(contentRect: CGRect(x: 0, y: 0, width: 300, height: 32),
      styleMask: .borderless, backing: .buffered, defer: false)
    panel.isReleasedWhenClosed = false
    let view = RadiusNativeFindInPageView(request: request)
    panel.contentView = view
    XCTAssertFalse(panel.hasShadow)
    view.appearance = NSAppearance(named: .aqua)
    for scale in [CGFloat(1), 2] {
      panel.testScale = scale
      view.viewDidChangeBackingProperties()
      let expected: CGFloat = NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast ? 1 : 1 / scale
      XCTAssertEqual(view.layer?.borderWidth, expected)
    }
    // Exercise preference-dependent drawing without changing the user's OS setting.
    view.applyAppearance(increasedContrast: true)
    XCTAssertEqual(view.layer?.borderWidth, 1)
    XCTAssertEqual(view.layer?.borderColor?.alpha ?? 0, 0.55, accuracy: 0.001)
    XCTAssertEqual(view.frame.size, CGSize(width: 300, height: 32))
  }
  @MainActor
  func testSearchFieldOwnsFindNextPreviousAndEscape() {
    let field = RadiusNativeFindInPageTextField(frame: .zero)
    var actions: [String] = []
    field.onNext = { actions.append("next") }
    field.onPrevious = { actions.append("previous") }
    field.onClose = { actions.append("close") }
    func key(_ characters: String, _ code: UInt16, _ flags: NSEvent.ModifierFlags = []) {
      let event = NSEvent.keyEvent(with: .keyDown, location: .zero,
        modifierFlags: flags, timestamp: 0, windowNumber: 0, context: nil,
        characters: characters, charactersIgnoringModifiers: characters,
        isARepeat: false, keyCode: code)!
      XCTAssertTrue(field.performKeyEquivalent(with: event))
    }
    key("g", 5, .command)
    key("G", 5, [.command, .shift])
    key("\r", 36)
    key("\r", 36, .shift)
    key("\u{1b}", 53)
    XCTAssertEqual(actions, ["next", "previous", "next", "previous", "close"])
  }

  func testRequestDecodingAndResultPresentation() throws {
    let request = try JSONDecoder().decode(
      RadiusNativeFindInPageRequest.self,
      from: Data(#"""
      {
        "viewportRect":{"x":246,"y":44,"width":948,"height":750},
        "value":"radius",
        "matchCount":7,
        "activeMatchOrdinal":3,
        "appearance":"dark"
      }
      """#.utf8)
    )

    XCTAssertEqual(request.viewportRect.cgRect, CGRect(x: 246, y: 44, width: 948, height: 750))
    XCTAssertEqual(request.value, "radius")
    XCTAssertEqual(request.appearance, .dark)
    XCTAssertEqual(
      RadiusNativeFindInPagePresentation.resultLabel(
        matchCount: request.matchCount,
        activeMatchOrdinal: request.activeMatchOrdinal
      ),
      "3/7"
    )
    XCTAssertTrue(RadiusNativeFindInPagePresentation.navigationEnabled(
      matchCount: request.matchCount,
      activeMatchOrdinal: request.activeMatchOrdinal
    ))
  }

  func testPanelAnchorsToTheTopTrailingEdgeOfItsViewport() {
    XCTAssertEqual(
      RadiusNativeFindInPagePresentation.panelFrame(
        in: CGRect(x: 246, y: 44, width: 948, height: 750)
      ),
      CGRect(x: 882, y: 56, width: 300, height: 32)
    )
    XCTAssertEqual(
      RadiusNativeFindInPagePresentation.panelFrame(
        in: CGRect(x: 20, y: 30, width: 280, height: 500)
      ),
      CGRect(x: 32, y: 42, width: 300, height: 32)
    )
  }

  func testUnknownResultsStayHiddenUntilChromiumReportsAStableMatch() {
    XCTAssertNil(RadiusNativeFindInPagePresentation.resultLabel(
      matchCount: -1,
      activeMatchOrdinal: -1
    ))
    XCTAssertEqual(RadiusNativeFindInPagePresentation.resultLabel(
      matchCount: 0,
      activeMatchOrdinal: 0
    ), "0/0")
    XCTAssertFalse(RadiusNativeFindInPagePresentation.navigationEnabled(
      matchCount: 0,
      activeMatchOrdinal: 0
    ))
  }

  @MainActor
  func testReturnAndEscapeBelongToTheInputMethodWhileComposing() throws {
    let request = try JSONDecoder().decode(RadiusNativeFindInPageRequest.self,
      from: Data(#"{"viewportRect":{"x":0,"y":0,"width":800,"height":600}}"#.utf8))
    let panel = FindTestPanel(contentRect: CGRect(x: 0, y: 0, width: 300, height: 32),
      styleMask: .borderless, backing: .buffered, defer: false)
    panel.isReleasedWhenClosed = false
    let view = RadiusNativeFindInPageView(request: request)
    panel.contentView = view
    let field = view.searchField
    var closed = 0, next = 0
    field.onClose = { closed += 1 }
    field.onNext = { next += 1 }
    field.selectText(nil)
    let editor = try XCTUnwrap(field.currentEditor() as? NSTextView)
    func key(_ code: UInt16, _ characters: String) -> NSEvent {
      NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
        windowNumber: panel.windowNumber, context: nil, characters: characters,
        charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code)!
    }
    editor.setMarkedText("にほん", selectedRange: NSRange(location: 3, length: 0),
      replacementRange: NSRange(location: NSNotFound, length: 0))
    XCTAssertFalse(field.performKeyEquivalent(with: key(53, "\u{1b}")))
    XCTAssertFalse(field.performKeyEquivalent(with: key(36, "\r")))
    XCTAssertEqual(closed, 0, "Esc cancels the composition, not the find bar")
    XCTAssertEqual(next, 0)
    editor.unmarkText()
    XCTAssertTrue(field.performKeyEquivalent(with: key(53, "\u{1b}")))
    XCTAssertEqual(closed, 1, "Esc still closes the find bar when nothing is being composed")
    XCTAssertFalse(panel.isVisible, "Native editor test must not show a window")
  }
}

@MainActor
private final class FindTestPanel: RadiusNativeFindInPagePanel {
  var testScale: CGFloat = 2
  override var backingScaleFactor: CGFloat { testScale }
}
