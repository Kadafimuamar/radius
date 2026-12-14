import AppKit
import XCTest
@testable import RadiusNativeTabs

@MainActor
final class RadiusNativeSplitHeaderWindowDragTests: XCTestCase {
  // Exercise production hit testing and AppKit handoff without ordering a
  // window or touching the physical pointer/Window Server drag loop.
  private final class DragWindow: NSWindow {
    var reportsVisible = false
    var dragEvents: [NSEvent] = []
    override var isVisible: Bool { reportsVisible }
    var actuallyVisible: Bool { super.isVisible }
    override func performDrag(with event: NSEvent) { dragEvents.append(event) }
  }

  private func withShell(axis: RadiusNativeSplitAxis = .horizontal, collapsed: Bool = false,
    dark: Bool = false, chatInspectorAvailable: Bool = false,
    _ body: (RadiusNativeBrowserShellController, DragWindow, NSView, () -> [[String: Any]]) throws -> Void
  ) throws {
    _ = NSApplication.shared
    let window = DragWindow(contentRect: .init(x: 0, y: 0, width: 1200, height: 720),
      styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    let canvas = try XCTUnwrap(window.contentView)
    let source = NSView(frame: canvas.bounds); canvas.addSubview(source)
    let suite = "SplitHeaderWindowDrag.\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    var intents: [[String: Any]] = []
    let tabs: [RadiusNativeTab] = [
      .init(tabId: 11, title: "New Chat", url: "radius://chat", chatInspectorAvailable: chatInspectorAvailable),
      .init(tabId: 12, title: "Home", url: "radius://terminal", active: true)
    ]
    let state = RadiusNativeBrowserShellState(nativeLayoutRevision: 4,
      shellId: "header-window-drag", dark: dark, activeTabId: 12,
      splitPaneToolbars: tabs.map {
        .init(cellId: "cell-\($0.tabId)", tabId: $0.tabId,
          addressBarPresentation: .init(tabId: $0.tabId, url: $0.url),
          splitActionVisible: true, splitActionEnabled: true)
      }, nativeSplitControlEnabled: true, tabs: tabs,
      splitLayout: .init(slots: [.init(id: "slot", root:
        .split(id: "split", axis: axis, children: [
          .leaf(id: "cell-11", tabId: 11), .leaf(id: "cell-12", tabId: 12)
        ], sizes: [0.5, 0.5]))], activeSlotId: "slot", focusedCellId: "cell-12"))
    let controller = RadiusNativeBrowserShellController(sourceView: source, state: state,
      intentHandler: { intents.append($0) }, sidebarPreferenceStore: .init(defaults: defaults))
    controller.debugSetReducedMotion(true)
    XCTAssertTrue(controller.attach())
    if collapsed { XCTAssertTrue(controller.requestSidebarToggleFromShortcut()) }
    canvas.layoutSubtreeIfNeeded()
    window.reportsVisible = true
    defer {
      window.reportsVisible = false
      controller.detach(); window.close(); defaults.removePersistentDomain(forName: suite)
    }
    try body(controller, window, canvas, { intents })
    XCTAssertFalse(window.actuallyVisible, "No window may be shown by this fixture")
  }

  private func event(_ view: NSView, point: CGPoint? = nil, type: NSEvent.EventType = .leftMouseDown,
    flags: NSEvent.ModifierFlags = [], windowNumber: Int? = nil) throws -> NSEvent {
    let location = view.convert(point ?? .init(x: view.bounds.midX, y: view.bounds.midY), to: nil)
    return try XCTUnwrap(NSEvent.mouseEvent(with: type, location: location,
      modifierFlags: flags, timestamp: 1, windowNumber: windowNumber ?? view.window!.windowNumber,
      context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
  }

  private func hit(_ canvas: NSView, event: NSEvent) -> NSView? {
    let point = canvas.superview.map { $0.convert(event.locationInWindow, from: nil) }
      ?? canvas.convert(event.locationInWindow, from: nil)
    return canvas.hitTest(point)
  }

  func testTitleFaviconAndEmptyHeaderStartNativeWindowDragForEveryPaneLayout() throws {
    for axis in [RadiusNativeSplitAxis.horizontal, .vertical] {
      for collapsed in [false, true] {
        for dark in [false, true] {
          try withShell(axis: axis, collapsed: collapsed, dark: dark) { controller, window, canvas, intents in
            let windowFrame = window.frame
            for tabId in [11, 12] {
              let header = try XCTUnwrap(controller.debugSplitTitleHeader(tabId: tabId))
              header.layoutSubtreeIfNeeded()
              let frames = header.subviews.map(\.frame)
              let points = [
                CGPoint(x: header.favicon.frame.midX, y: header.favicon.frame.midY),
                CGPoint(x: header.titleLabel.frame.midX, y: header.titleLabel.frame.midY),
                CGPoint(x: header.titleLabel.frame.maxX + 4, y: header.bounds.midY)
              ]
              for point in points {
                let down = try event(header, point: point)
                let receiver = hit(canvas, event: down)
                XCTAssertTrue(receiver === header)
                let before = window.dragEvents.count
                receiver?.mouseDown(with: down)
                XCTAssertEqual(window.dragEvents.count, before + 1)
                XCTAssertTrue(window.dragEvents.last === down, "AppKit must receive the original mouseDown")
                XCTAssertEqual(header.subviews.map(\.frame), frames)
              }
            }
            XCTAssertEqual(window.frame, windowFrame, "Radius must not implement its own window movement")
            let focus = intents().filter { $0["action"] as? String == "focus-split-cell" }
            XCTAssertEqual(focus.count, 1, "Plain presses still focus the inactive pane once")
            XCTAssertEqual(focus.first?["tabId"] as? Int, 11)
            XCTAssertFalse(intents().contains { $0["action"] as? String == "focus-address" })
          }
        }
      }
    }
  }

  func testSplitAndCloseButtonsKeepIndependentHitsAndActions() throws {
    try withShell { controller, window, canvas, intents in
      let left = try XCTUnwrap(controller.debugSplitTitleHeader(tabId: 11))
      let right = try XCTUnwrap(controller.debugSplitTitleHeader(tabId: 12))
      for (header, button, action) in [
        (left, left.sidewaysButton, RadiusNativeSplitTitleHeader.Action.sideways),
        (right, right.downButton, .down), (left, left.closeButton, .close)
      ] {
        let down = try event(button)
        XCTAssertTrue(hit(canvas, event: down) === button)
        XCTAssertFalse(button.mouseDownCanMoveWindow)
        // A control event forwarded up the responder chain must never move the window.
        header.mouseDown(with: down)
        XCTAssertTrue(window.dragEvents.isEmpty)
        XCTAssertTrue(header.perform(action))
      }
      XCTAssertEqual(intents().filter { $0["action"] as? String == "split-menu-command" }
        .compactMap { $0["command"] as? String }, ["add-right-split", "add-down-split"])
      XCTAssertEqual(intents().filter { $0["action"] as? String == "close-split-cell" }
        .compactMap { $0["tabId"] as? Int }, [11])
      XCTAssertTrue(window.dragEvents.isEmpty)
      left.update(tab: .init(tabId: 11, title: "New Chat"), cellId: "cell-11", dark: false,
        splitEnabled: false, closeEnabled: false)
      for button in [left.sidewaysButton, left.downButton, left.closeButton] {
        let down = try event(button)
        XCTAssertTrue(hit(canvas, event: down) === button)
        left.mouseDown(with: down)
      }
      XCTAssertTrue(window.dragEvents.isEmpty, "Disabled buttons are not draggable background")
    }
  }

  func testChatInspectorToggleEmitsADistinctCommandForEachClick() throws {
    try withShell(chatInspectorAvailable: true) { controller, _, _, intents in
      let header = try XCTUnwrap(controller.debugSplitTitleHeader(tabId: 11))
      XCTAssertFalse(header.inspectorToggleButton.isHidden)
      header.inspectorToggleButton.performClick(nil)
      header.inspectorToggleButton.performClick(nil)

      let toggles = intents().filter { $0["command"] as? String == "open-chat-inspector" }
      XCTAssertEqual(toggles.compactMap { $0["value"] as? String }, ["toggle", "toggle"])
      XCTAssertEqual(toggles.compactMap { $0["tabId"] as? Int }, [11, 11])
      XCTAssertEqual(Set(toggles.compactMap { $0["commandId"] as? String }).count, 2)
    }
  }

  func testCloseProbeUsesThePresentedTitleHeaderButton() throws {
    for tabId in [11, 12] {
      try withShell { controller, _, _, intents in
        XCTAssertTrue(controller.debugPerformSplitPaneCloseSplit(tabId: tabId))
        XCTAssertEqual(intents().filter { $0["action"] as? String == "close-split-cell" }
          .compactMap { $0["tabId"] as? Int }, [tabId])
        XCTAssertFalse(controller.debugPerformSplitPaneCloseSplit(tabId: 99))
        let header = try XCTUnwrap(controller.debugSplitTitleHeader(tabId: tabId))
        header.closeButton.isEnabled = false
        XCTAssertFalse(controller.debugPerformSplitPaneCloseSplit(tabId: tabId))
      }
    }
  }

  func testOverlayPageAndForeignWindowEventsCannotBecomeHeaderDrags() throws {
    try withShell { controller, window, canvas, _ in
      let header = try XCTUnwrap(controller.debugSplitTitleHeader(tabId: 12))
      let down = try event(header.titleLabel)
      let overlay = NSView(frame: header.convert(header.bounds, to: canvas))
      canvas.addSubview(overlay, positioned: .above, relativeTo: nil)
      XCTAssertTrue(hit(canvas, event: down) === overlay)
      header.mouseDown(with: down)
      overlay.removeFromSuperview()
      let foreign = DragWindow(contentRect: .init(x: 0, y: 0, width: 100, height: 100),
        styleMask: [.borderless], backing: .buffered, defer: false)
      foreign.isReleasedWhenClosed = false; defer { foreign.close() }
      header.mouseDown(with: try event(header.titleLabel, windowNumber: foreign.windowNumber))
      header.mouseDown(with: try event(header, point: .init(x: 100, y: header.bounds.maxY + 50)))
      header.mouseDown(with: try event(header.titleLabel, flags: [.control]))
      header.mouseDown(with: try event(header.titleLabel, type: .rightMouseDown))
      header.mouseDown(with: try event(header.titleLabel, type: .leftMouseDragged))
      XCTAssertTrue(window.dragEvents.isEmpty)
      header.mouseDown(with: down)
      XCTAssertTrue(window.dragEvents.last === down)
    }
  }

  func testHiddenTransparentImmovableAndDetachedHeadersDeclineDragAndRecover() throws {
    try withShell { controller, window, _, _ in
      let header = try XCTUnwrap(controller.debugSplitTitleHeader(tabId: 12))
      let down = try event(header.titleLabel)
      header.isHidden = true; header.mouseDown(with: down); header.isHidden = false
      header.alphaValue = 0; header.mouseDown(with: down); header.alphaValue = 1
      window.reportsVisible = false; header.mouseDown(with: down); window.reportsVisible = true
      window.isMovable = false; header.mouseDown(with: down); window.isMovable = true
      XCTAssertTrue(window.dragEvents.isEmpty)
      header.mouseDown(with: down)
      XCTAssertEqual(window.dragEvents.count, 1)
      controller.detach()
      header.mouseDown(with: down)
      XCTAssertEqual(window.dragEvents.count, 1)
    }
  }

  func testRepeatedOriginalMouseDownHandoffsDoNotDependOnReceivingMouseUp() throws {
    try withShell { controller, window, _, _ in
      let header = try XCTUnwrap(controller.debugSplitTitleHeader(tabId: 12))
      for index in 0..<25 {
        let down = try event(header.titleLabel, flags: index.isMultiple(of: 2) ? [] : [.command])
        XCTAssertTrue(header.acceptsFirstMouse(for: down))
        XCTAssertTrue(header.shouldDelayWindowOrdering(for: down))
        XCTAssertFalse(header.mouseDownCanMoveWindow, "Only the explicitly gated native path may move the window")
        header.mouseDown(with: down)
        XCTAssertTrue(window.dragEvents.last === down)
      }
      XCTAssertEqual(window.dragEvents.count, 25)
    }
  }
}
