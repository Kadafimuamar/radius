import AppKit
import CElectronNativeBrowser
import XCTest
@testable import RadiusBrowserBridge
@testable import RadiusNativeTabs

@MainActor
final class NativeBrowserPaneColorControllerTests: XCTestCase {
  /// Satisfy the capture visibility fence without showing a desktop window.
  private final class TestWindow: NSWindow {
    var reportsVisible = false
    override var isVisible: Bool { reportsVisible }
    override var occlusionState: NSWindow.OcclusionState { reportsVisible ? [.visible] : [] }
    var actuallyVisible: Bool { super.isVisible }
  }

  private func state(_ firstURL: String, _ secondURL: String) -> RadiusNativeBrowserShellState {
    let tabs: [RadiusNativeTab] = [
      .init(tabId: 100, title: "First", url: firstURL, active: true),
      .init(tabId: 200, title: "Second", url: secondURL)
    ]
    return .init(nativeLayoutRevision: 4, shellId: "pane-colors", activeTabId: 100,
      splitPaneToolbars: tabs.map {
        .init(cellId: "cell-\($0.tabId)", tabId: $0.tabId,
          addressBarPresentation: .init(tabId: $0.tabId, url: $0.url))
      }, nativeSplitControlEnabled: true, tabs: tabs,
      splitLayout: .init(slots: [.init(id: "slot", root: .split(id: "split", axis: .horizontal,
        children: [.leaf(id: "cell-100", tabId: 100), .leaf(id: "cell-200", tabId: 200)],
        sizes: [0.5, 0.5]))], activeSlotId: "slot", focusedCellId: "cell-100"))
  }

  private func withShell(_ initial: RadiusNativeBrowserShellState,
    _ body: (RadiusNativeBrowserShellController, FakeBrowser) throws -> Void
  ) throws {
    _ = NSApplication.shared
    let window = TestWindow(contentRect: .init(x: 0, y: 0, width: 1200, height: 720),
      styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    let canvas = try XCTUnwrap(window.contentView)
    let source = NSView(frame: canvas.bounds)
    canvas.addSubview(source)
    let suite = "PaneColorController.\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    let fake = FakeBrowser()
    var api = FakeBrowser.api
    api.capabilities |= UInt64(ELECTRON_NATIVE_BROWSER_CAP_PANE_COLORS)
    api.observe_pane_colors = { host, ids, count, callback, context in
      let fake = FakeBrowser.from(host)
      fake.paneColorIDs = Array(UnsafeBufferPointer(start: ids, count: Int(count)))
      fake.paneColorObserver = callback
      fake.paneColorContext = context
      return UInt32(ELECTRON_NATIVE_BROWSER_OK)
    }
    let controller = RadiusNativeBrowserShellController(sourceView: source, state: initial,
      intentDelivery: .legacyJSON { _ in }, sidebarPreferenceStore: .init(defaults: defaults),
      paneColorClientFactory: { view in
        XCTAssertTrue(view === source)
        return try NativeBrowserClient(nativeContentView: fake.nativeView, api: api)
      })
    controller.debugSetReducedMotion(true)
    XCTAssertTrue(controller.attach())
    defer {
      window.reportsVisible = false
      controller.detach()
      window.close()
      defaults.removePersistentDomain(forName: suite)
    }
    window.reportsVisible = true
    controller.update(state: initial, animated: false)
    try body(controller, fake)
    XCTAssertFalse(window.actuallyVisible)
  }

  private func emit(_ fake: FakeBrowser, tab: Int32, color: UInt32, sequence: UInt64) {
    var value = ElectronNativeBrowserPaneColorV1(web_contents_id: tab, argb: color,
      generation: 1, sequence: sequence, valid: 1, reserved: 0)
    fake.paneColorObserver?(fake.paneColorContext, &value)
  }

  func testMixedSplitObservesOnlyWebsiteAndIgnoresChatColorCallbacks() throws {
    try withShell(state("radius://chat/?id=fixture", "https://example.com/")) { controller, fake in
      XCTAssertEqual(fake.paneColorIDs, [200])
      let chatColor = try XCTUnwrap(controller.debugPaneHeaderColor(tabID: 100))
      emit(fake, tab: 200, color: 0xff102030, sequence: 1)
      XCTAssertEqual(controller.debugPaneHeaderColor(tabID: 200),
        RadiusNativePaneHeaderAppearance(argb: 0xff102030).background.cgColor)
      emit(fake, tab: 100, color: 0xffef3030, sequence: 2)
      XCTAssertEqual(controller.debugPaneHeaderColor(tabID: 100), chatColor)
      XCTAssertEqual(fake.activations, 0)
    }
  }

  func testWebsiteToChatClearsCachedColorAndRejectsLateCallback() throws {
    let websites = state("https://example.com/", "https://example.org/")
    try withShell(websites) { controller, fake in
      XCTAssertEqual(fake.paneColorIDs, [100, 200])
      let neutral = try XCTUnwrap(controller.debugPaneHeaderColor(tabID: 100))
      emit(fake, tab: 100, color: 0xffef3030, sequence: 1)
      XCTAssertNotEqual(controller.debugPaneHeaderColor(tabID: 100), neutral)
      controller.update(state: state("radius://chat/?id=fixture", "https://example.org/"), animated: false)
      XCTAssertEqual(fake.paneColorIDs, [200])
      XCTAssertEqual(controller.debugPaneHeaderColor(tabID: 100), neutral)
      emit(fake, tab: 100, color: 0xff102030, sequence: 2)
      XCTAssertEqual(controller.debugPaneHeaderColor(tabID: 100), neutral)
      controller.update(state: websites, animated: false)
      XCTAssertEqual(fake.paneColorIDs, [100, 200])
      XCTAssertEqual(controller.debugPaneHeaderColor(tabID: 100), neutral,
        "Returning to a website must wait for a new sample, not revive the discarded cache")
      emit(fake, tab: 100, color: 0xff102030, sequence: 3)
      XCTAssertEqual(controller.debugPaneHeaderColor(tabID: 100),
        RadiusNativePaneHeaderAppearance(argb: 0xff102030).background.cgColor)
      controller.update(state: state("radius://chat/?id=fixture", "radius://newtab/"), animated: false)
      XCTAssertEqual(fake.paneColorIDs, [])
      emit(fake, tab: 100, color: 0xffef3030, sequence: 4)
      XCTAssertEqual(controller.debugPaneHeaderColor(tabID: 100), neutral)
    }
  }
}
