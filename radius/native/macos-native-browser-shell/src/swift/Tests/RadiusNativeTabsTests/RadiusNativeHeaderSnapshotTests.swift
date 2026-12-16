import AppKit
import XCTest
@testable import RadiusNativeTabs

@MainActor final class RadiusNativeHeaderSnapshotTests: XCTestCase {
  func testHeaderlessInsertionDoesNotConstructOrDrawAHeader() throws {
    var configured = false
    let image = try XCTUnwrap(RadiusNativeSplitTitleHeader.insertionImage(
      size: .init(width: 600, height: 0), scale: 2, configure: { _ in configured = true }))
    XCTAssertFalse(configured)
    XCTAssertEqual(image.width, 1)
    XCTAssertEqual(image.height, 1)
    XCTAssertEqual(NSBitmapImageRep(cgImage: image).colorAt(x: 0, y: 0)?.alphaComponent, 0)
  }

  func testInvalidGeometryAndScalesAreRejectedBeforeAppKitAllocation() {
    let rects: [CGRect] = [.zero, .null, .infinite,
      .init(x: CGFloat.nan, y: 0, width: 10, height: 10),
      .init(x: 0, y: 0, width: CGFloat.infinity, height: 1),
      .init(x: 0, y: 0, width: 10, height: CGFloat.nan),
      .init(x: 0, y: 0, width: -10, height: 10),
      .init(x: 0, y: 0, width: 10, height: 0),
      .init(x: 0, y: 0, width: 1e20, height: 1),
      .init(x: 0, y: 0, width: 16_384, height: 16_384)]
    let header = RadiusNativeSplitTitleHeader(frame: .init(x: 0, y: 0, width: 600, height: 36))
    for rect in rects {
      XCTAssertNil(RadiusNativeSplitTitleHeader.snapshotPixels(in: rect, scale: 1))
      XCTAssertNil(header.dragImage(in: rect, scale: 1))
    }
    for scale: CGFloat in [0, -1, .nan, .infinity, .greatestFiniteMagnitude] {
      XCTAssertNil(header.dragImage(in: header.bounds, scale: scale))
    }
    XCTAssertNil(RadiusNativeSplitTitleHeader.snapshotPixels(
      in: .init(x: 0, y: 0, width: 1, height: 0.25), scale: .leastNonzeroMagnitude))
  }

  func testInsertionRejectsInvalidGeometryWithoutConfiguringHeader() {
    for size in [CGSize(width: 0, height: 0), .init(width: CGFloat.infinity, height: 0),
      .init(width: 600, height: -1), .init(width: 600, height: CGFloat.nan)] {
      XCTAssertNil(RadiusNativeSplitTitleHeader.insertionImage(size: size, scale: 2,
        configure: { _ in XCTFail("Invalid geometry must not construct a header") }))
    }
  }

  func testTransientEmptyBoundsRecoverOnTheSameHeader() throws {
    _ = NSApplication.shared
    let header = RadiusNativeSplitTitleHeader(frame: .zero)
    header.update(tab: .init(tabId: 1, title: "Resized pane"), cellId: "a", dark: false,
      splitEnabled: true, closeEnabled: true)
    for _ in 0..<20 {
      header.frame.size = .zero
      XCTAssertNil(header.dragImage(in: header.bounds, scale: 2, includingActions: true))
      header.frame.size = .init(width: 300.25, height: 36.25)
      let image = try XCTUnwrap(header.dragImage(in: header.bounds, scale: 2, includingActions: true))
      XCTAssertGreaterThan(image.width, 0)
      XCTAssertGreaterThan(image.height, 0)
    }
  }

  func testInsertionSnapshotRetainsRequestedScaleAndRendersTitle() throws {
    _ = NSApplication.shared
    for scale: CGFloat in [1, 2] {
      let image = try XCTUnwrap(RadiusNativeSplitTitleHeader.insertionImage(
        size: .init(width: 600, height: 36), scale: scale, configure: { header in
          header.update(tab: .init(tabId: 1, title: "Snapshot regression"), cellId: "a", dark: false,
            splitEnabled: true, closeEnabled: true)
        }))
      XCTAssertEqual(image.width, Int(600 * scale))
      XCTAssertEqual(image.height, Int(36 * scale))
      let bitmap = NSBitmapImageRep(cgImage: image)
      XCTAssertTrue((0..<image.height).contains { y in
        (0..<image.width).contains { x in (bitmap.colorAt(x: x, y: y)?.alphaComponent ?? 0) > 0 }
      }, "A successful snapshot must not silently replace a real header with transparent pixels")
    }
  }

  func testInsertionSnapshotOfOnePointHeaderDoesNotCrash() throws {
    _ = NSApplication.shared
    let header = RadiusNativeSplitTitleHeader(frame: .init(x: 0, y: 0, width: 600, height: 1))
    header.update(tab: .init(tabId: 1, title: "New Tab"), cellId: "a", dark: false,
      splitEnabled: true, closeEnabled: true)
    let image = try XCTUnwrap(header.dragImage(in: header.bounds, scale: 2, includingActions: true))
    XCTAssertGreaterThan(image.width, 0)
    XCTAssertGreaterThan(image.height, 0)
  }
}
