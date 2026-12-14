import AppKit
import QuartzCore
import XCTest
@testable import RadiusNativeTabs

@MainActor
final class RadiusNativePaneHeaderAppearanceTests: XCTestCase {
  func testInternalPagesNeverUseScrollingContentAsHeaderColor() {
    for url in ["radius://chat/?id=example", "radius://newtab/", "radius://settings/",
      "RADIUS://chat/", "chrome://newtab/", "chrome-extension://example/chat.html",
      "about:blank", "data:text/html,chat", "", "not a URL"] {
      XCTAssertFalse(RadiusNativePaneHeaderAppearance.supportsPageColor(url: url), url)
    }
  }

  func testWebAndFilePanesKeepTheirSampledHeaders() {
    for url in ["https://example.com/chat", "http://localhost:3000/", "HTTPS://example.com/",
      "file:///tmp/document.pdf"] {
      XCTAssertTrue(RadiusNativePaneHeaderAppearance.supportsPageColor(url: url), url)
    }
  }

  func testForegroundHasContrastAcrossTheSRGBCube() {
    for r in stride(from: 0, through: 255, by: 17) {
      for g in stride(from: 0, through: 255, by: 17) {
        for b in stride(from: 0, through: 255, by: 17) {
          let appearance = RadiusNativePaneHeaderAppearance(argb: 0xff000000 |
            UInt32(r << 16 | g << 8 | b))
          let contrast = appearance.dark ? 1.05 / (appearance.luminance + 0.05)
            : (appearance.luminance + 0.05) / 0.05
          XCTAssertGreaterThanOrEqual(contrast, 4.5)
        }
      }
    }
  }
  func testHeadersAreIndependentOfEachOtherAndAppAppearance() {
    let a = RadiusNativeSplitTitleHeader(frame: .init(x: 0, y: 0, width: 400, height: 37))
    let b = RadiusNativeSplitTitleHeader(frame: a.frame)
    for header in [a, b] {
      header.update(tab: .init(tabId: 1, title: "Title"), cellId: "cell", dark: true,
        splitEnabled: true, closeEnabled: true)
      header.layoutSubtreeIfNeeded()
    }
    let frames = a.subviews.map(\.frame)
    a.setPageAppearance(.init(argb: 0xffffffff))
    b.setPageAppearance(.init(argb: 0xff102030))
    XCTAssertEqual(a.titleLabel.textColor, .black)
    XCTAssertEqual(b.titleLabel.textColor, .white)
    XCTAssertEqual(a.closeButton.contentTintColor, .black)
    a.update(tab: .init(tabId: 1, title: "Title"), cellId: "cell", dark: true,
      splitEnabled: true, closeEnabled: true)
    XCTAssertEqual(a.titleLabel.textColor, .black, "Unrelated snapshots must preserve page appearance")
    XCTAssertEqual(a.subviews.map(\.frame), frames)
    a.setPageAppearance(nil)
    XCTAssertEqual(a.titleLabel.textColor, NSColor(white: 0.82, alpha: 1))
    XCTAssertEqual(b.titleLabel.textColor, .white)
  }
  func testColorAnimationUsesSharedTimingAndCanBeCancelled() {
    let layer = CAShapeLayer()
    layer.fillColor = NSColor.red.cgColor
    RadiusNativePaneHeaderMotion.fill(layer, color: NSColor.blue.cgColor, animated: true)
    XCTAssertEqual(layer.fillColor, NSColor.blue.cgColor)
    if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      XCTAssertEqual(layer.animation(forKey: "pane-header-color")?.duration,
        RadiusNativeMotionConfiguration.interactionDurationMilliseconds / 1_000)
    }
    RadiusNativePaneHeaderMotion.fill(layer, color: NSColor.green.cgColor, animated: false)
    XCTAssertNil(layer.animation(forKey: "pane-header-color"))
    XCTAssertEqual(layer.fillColor, NSColor.green.cgColor)
  }
}
