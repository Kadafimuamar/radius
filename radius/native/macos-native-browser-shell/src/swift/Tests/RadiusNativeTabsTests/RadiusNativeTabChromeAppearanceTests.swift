import CoreGraphics
import XCTest
@testable import RadiusNativeTabs

/// View-free checks. These do not certify AppKit tracking, AX traversal,
/// composited appearance, or the integrated creation/loading sequence.
final class RadiusNativeTabChromeAppearanceTests: XCTestCase {
  private func paint(_ kind: RadiusNativeTabChromeControlKind = .closeTab,
      active: Bool = false, dark: Bool = false, tint: RadiusNativeRGBA = .clear,
      hovered: Bool = false, enabled: Bool = true, reduced: Bool = false
  ) -> RadiusNativeTabChromeControlPaint {
    RadiusNativeTabChromeAppearance.paint(kind: kind, active: active, dark: dark,
      profileTint: tint, hovered: hovered, enabled: enabled, reducedMotion: reduced)
  }

  func testColorMixPreservesPremultipliedAlphaAndUnassignedWeight() {
    let mixed = RadiusNativeTabChromeAppearance.mix(.white.withAlpha(0.5), 0.4,
      .black, 0.2)
    XCTAssertEqual(mixed.red, 0.5, accuracy: 1e-12)
    XCTAssertEqual(mixed.green, 0.5, accuracy: 1e-12)
    XCTAssertEqual(mixed.blue, 0.5, accuracy: 1e-12)
    XCTAssertEqual(mixed.alpha, 0.4, accuracy: 1e-12)
    XCTAssertEqual(RadiusNativeTabChromeAppearance.mix(.clear, 0.78, .clear, 0.08), .clear)
  }

  func testLightActiveCloseHoverUsesProductionSurfaceAndGeometry() {
    let rest = paint(active: true)
    let hover = paint(active: true, hovered: true)
    XCTAssertEqual(rest.background, .clear)
    XCTAssertEqual(rest.foreground, .rgb255(31, 35, 40, alpha: 0.72))
    XCTAssertEqual(hover.foreground, .rgb255(31, 35, 40))
    XCTAssertEqual(hover.background, .black.withAlpha(0.12))
    XCTAssertEqual(hover.cornerRadius, 4)
    XCTAssertEqual(hover.duration, RadiusNativeMotionConfiguration.interactionDurationMilliseconds / 1_000)
  }

  func testCloseOverlayPreservesContrastAcrossProfileTintsAndSelection() {
    let untinted = paint(hovered: true).background
    let tinted = paint(tint: .rgb255(255, 0, 0), hovered: true).background
    XCTAssertEqual(untinted, tinted)
    XCTAssertEqual(tinted, paint(active: true, hovered: true).background)
    // Pale selected surfaces used to nearly cancel the sampled hover fill.
    // Check composited contrast, not just a nonzero overlay alpha.
    for kind: RadiusNativeTabChromeControlKind in [.closeTab, .closeSplit] {
      for active in [false, true] {
        for dark in [false, true] {
          let overlay = paint(kind, active: active, dark: dark, hovered: true).background
          for surface in (dark ? [0.12, 0.24, 0.36] : [0.80, 0.91, 1.0]) {
            let composed = overlay.red * overlay.alpha + surface * (1 - overlay.alpha)
            XCTAssertGreaterThan(abs(composed - surface), 0.09)
            XCTAssertEqual(composed > surface, dark)
          }
        }
      }
    }
  }

  func testDarkOverridesDoNotReceiveLightIconOpacityOrTint() {
    for active in [false, true] {
      let rest = paint(active: active, dark: true)
      let hover = paint(active: active, dark: true, tint: .rgb255(255, 0, 0), hovered: true)
      XCTAssertEqual(rest.foreground, .white.withAlpha(active ? 0.98 : 0.94))
      XCTAssertEqual(hover.foreground, rest.foreground)
      XCTAssertEqual(rest.background, .clear)
      XCTAssertEqual(hover.background, .white.withAlpha(0.15))
    }
  }

  func testSplitControlDoesNotMultiplyOrdinaryCloseOpacity() {
    XCTAssertEqual(paint(.closeSplit).foreground, .rgb255(105, 109, 113, alpha: 0.70))
    XCTAssertEqual(paint(.closeSplit, hovered: true).foreground, .rgb255(105, 109, 113))
    XCTAssertEqual(paint(.closeSplit, hovered: true).background, .black.withAlpha(0.12))
    XCTAssertEqual(paint(.closeSplit, dark: true, hovered: true).background, .white.withAlpha(0.15))
    XCTAssertEqual(paint(.closeSplit).cornerRadius, 4)
  }

  func testReduceMotionAndDisabledControlsSuppressFeedback() {
    for kind: RadiusNativeTabChromeControlKind in [.closeTab, .closeSplit, .group] {
      let disabled = paint(kind, hovered: true, enabled: false, reduced: true)
      XCTAssertEqual(disabled.background, .clear)
      XCTAssertEqual(disabled.foreground.alpha, 0.35)
      XCTAssertEqual(disabled.duration, 0)
      XCTAssertEqual(paint(kind, hovered: true, reduced: true).background,
        paint(kind, hovered: true).background)
    }
  }

  func testLoadingDoesNotReplaceCloseButUnsupportedRowsStayWithoutIt() {
    for active in [false, true] {
      for hovered in [false, true] {
        for focused in [false, true] {
          for supportsClose in [false, true] {
            for loading in [false, true] {
              let value = RadiusNativeTabVisualResolver.resolve(active: active,
                hovered: hovered, focused: focused, dark: false,
                supportsClose: supportsClose, loading: loading)
              XCTAssertEqual(value.closeVisible, supportsClose && (hovered || focused))
            }
          }
        }
      }
    }
  }

  func testNormalAndGroupedCloseTargetsRemainTwentyTwoPoints() {
    for variant: RadiusTabChromeVariant in [.normal, .grouped] {
      let value = RadiusTabChromeLayoutEngine.layout(
        bounds: CGRect(x: 0, y: 0, width: 220, height: 34), variant: variant)
      XCTAssertEqual(value.closeFrame, CGRect(x: 192, y: 6, width: 22, height: 22))
    }
  }

  func testCustomCloseIsFilledEightUnitGeometryNotTheLucideX() {
    let glyph = RadiusNativeTabChromeGlyph.sidebarClose
    XCTAssertEqual(glyph.viewBox, 8)
    XCTAssertTrue(glyph.filled)
    let path = glyph.path()
    XCTAssertTrue(path.contains(CGPoint(x: 4, y: 4)))
    XCTAssertTrue(path.contains(CGPoint(x: 1.45, y: 1.45)))
    XCTAssertFalse(path.contains(CGPoint(x: 4, y: 1.5)))
    XCTAssertFalse(path.contains(CGPoint(x: 0, y: 0)))
    XCTAssertFalse(RadiusNativeTabChromeGlyph.groupClose.filled)
    XCTAssertEqual(RadiusNativeTabChromeGlyph.groupClose.viewBox, 24)
  }

  func testGeneratedGlyphsHaveFiniteInViewBoxNativePaths() {
    for glyph in RadiusNativeTabChromeGlyph.allCases {
      let box = glyph.path().boundingBoxOfPath
      XCTAssertFalse(box.isEmpty)
      XCTAssertFalse(box.isInfinite)
      XCTAssertGreaterThanOrEqual(box.minX, 0)
      XCTAssertGreaterThanOrEqual(box.minY, 0)
      XCTAssertLessThanOrEqual(box.maxX, glyph.viewBox)
      XCTAssertLessThanOrEqual(box.maxY, glyph.viewBox)
    }
    XCTAssertEqual(RadiusNativeTabChromeGlyph.chevronDown.path().boundingBoxOfPath,
      CGRect(x: 6, y: 9, width: 12, height: 6))
  }

  func testChatTabBadgeUsesPullRequestLifecycleForItsGlyph() {
    XCTAssertEqual(RadiusNativeChatIndicatorsView.pullRequestGlyph(state: "open", status: "failed"), .gitPullRequest)
    XCTAssertEqual(RadiusNativeChatIndicatorsView.pullRequestGlyph(state: "draft", status: "unknown"), .gitPullRequestDraft)
    XCTAssertEqual(RadiusNativeChatIndicatorsView.pullRequestGlyph(state: "merged", status: "unknown"), .gitMerge)
    XCTAssertEqual(RadiusNativeChatIndicatorsView.pullRequestGlyph(state: nil, status: "closed"), .gitPullRequestClosed)
    XCTAssertEqual(RadiusNativeChatIndicatorsView.pullRequestGlyph(state: nil, status: "ready"), .gitPullRequest)
  }

  func testLayerColorsExplicitlyUseSRGBRatherThanDeviceGray() {
    let value = RadiusNativeRGBA.rgb255(23, 23, 23).withAlpha(0.08).chromeCGColor
    XCTAssertEqual(value.colorSpace?.name, CGColorSpace.sRGB)
    XCTAssertEqual(value.components?.count, 4)
    XCTAssertEqual(value.alpha, 0.08, accuracy: 1e-12)
  }
}
