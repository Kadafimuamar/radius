import CoreGraphics
import XCTest
@testable import RadiusNativeTabs

final class RadiusTabChromeLayoutTests: XCTestCase {
  func testNormalTabChromeUsesCenteredRadiusBoxes() {
    let geometry = RadiusTabChromeLayoutEngine.layout(
      bounds: CGRect(x: 0, y: 0, width: 210, height: 34),
      variant: .normal
    )

    XCTAssertEqual(geometry.surfaceFrame, CGRect(x: 0, y: 0, width: 210, height: 34))
    XCTAssertEqual(geometry.iconFrame, CGRect(x: 8, y: 8, width: 18, height: 18))
    XCTAssertEqual(geometry.titleFrame, CGRect(x: 34, y: 0, width: 168, height: 34))
    XCTAssertEqual(geometry.closeFrame, CGRect(x: 182, y: 6, width: 22, height: 22))
    XCTAssertEqual(geometry.statusFrame, CGRect(x: 31, y: 6, width: 22, height: 22))
  }

  func testAgentArtworkStaysSquareAndLeavesRoomForTheTitle() {
    let bounds = CGRect(x: 0, y: 0, width: 210, height: 34)
    for variant: RadiusTabChromeVariant in [.normal, .grouped, .pinned] {
      let geometry = RadiusTabChromeLayoutEngine.layout(bounds: bounds, variant: variant, hasChatAppFavicon: true)
      let side: CGFloat = variant == .pinned ? 24 : 22
      XCTAssertEqual(geometry.iconFrame.size, CGSize(width: side, height: side))
      XCTAssertEqual(geometry.iconFrame.midY, bounds.midY)
      XCTAssertGreaterThan(geometry.titleFrame.minX, geometry.iconFrame.maxX)
    }
    let segment = RadiusTabChromeLayoutEngine.splitSegmentContent(bounds: bounds, index: 1,
      statusVisible: false, hasChatAppFavicon: true)
    XCTAssertEqual(segment.iconFrame.size, CGSize(width: 22, height: 22))
    XCTAssertGreaterThan(segment.titleFrame.minX, segment.iconFrame.maxX)
  }

  func testAudioProgressInterpolatesTitleSpacingWithoutMovingOtherControls() {
    let bounds = CGRect(x: 0, y: 0, width: 210, height: 34)
    for variant: RadiusTabChromeVariant in [.normal, .grouped] {
      let start = RadiusTabChromeLayoutEngine.layout(bounds: bounds, variant: variant, statusProgress: 0)
      let middle = RadiusTabChromeLayoutEngine.layout(bounds: bounds, variant: variant, statusProgress: 0.5)
      let end = RadiusTabChromeLayoutEngine.layout(bounds: bounds, variant: variant, statusProgress: 1)
      XCTAssertEqual(middle.titleFrame.minX, (start.titleFrame.minX + end.titleFrame.minX) / 2)
      XCTAssertEqual(start.titleFrame.maxX, end.titleFrame.maxX)
      XCTAssertEqual(start.iconFrame, end.iconFrame)
      XCTAssertEqual(start.closeFrame, end.closeFrame)
      XCTAssertEqual(start.statusFrame.size, start.closeFrame.size)
    }
    let start = RadiusTabChromeLayoutEngine.splitSegmentContent(bounds: bounds, index: 0, statusVisible: false)
    let middle = RadiusTabChromeLayoutEngine.splitSegmentContent(bounds: bounds, index: 0,
      statusVisible: false, statusProgress: 0.5)
    let end = RadiusTabChromeLayoutEngine.splitSegmentContent(bounds: bounds, index: 0, statusVisible: true)
    XCTAssertEqual(middle.titleFrame.minX, (start.titleFrame.minX + end.titleFrame.minX) / 2)
    XCTAssertEqual(start.closeFrame, end.closeFrame)
    XCTAssertEqual(start.statusFrame.size, start.closeFrame.size)
  }

  func testGroupedTabDoesNotApplyASecondInternalIndent() {
    let geometry = RadiusTabChromeLayoutEngine.layout(
      bounds: CGRect(x: 0, y: 0, width: 182, height: 34),
      variant: .grouped
    )

    XCTAssertEqual(geometry.surfaceFrame, CGRect(x: 0, y: 0, width: 182, height: 34))
    XCTAssertEqual(geometry.iconFrame, CGRect(x: 8, y: 9, width: 16, height: 16))
    XCTAssertEqual(geometry.titleFrame, CGRect(x: 32, y: 0, width: 142, height: 34))
  }

  func testSplitSegmentsReserveTrailingControlsAtRest() throws {
    let geometry = RadiusTabChromeLayoutEngine.layout(
      bounds: CGRect(x: 0, y: 0, width: 210, height: 34),
      variant: .split(segmentStatusVisible: [false, false])
    )

    XCTAssertEqual(geometry.splitSegments.count, 2)
    let first = try XCTUnwrap(geometry.splitSegments.first)
    let second = try XCTUnwrap(geometry.splitSegments.last)
    XCTAssertEqual(first.frame, CGRect(x: 8, y: 0, width: 96, height: 34))
    XCTAssertEqual(second.frame, CGRect(x: 106, y: 0, width: 96, height: 34))
    XCTAssertEqual(first.iconFrame, CGRect(x: 1, y: 9, width: 16, height: 16))
    XCTAssertEqual(second.iconFrame, CGRect(x: 5, y: 9, width: 16, height: 16))
    XCTAssertEqual(first.closeFrame, CGRect(x: 74, y: 6, width: 22, height: 22))
    XCTAssertEqual(first.titleFrame, CGRect(x: 22, y: 0, width: 50, height: 34))
    XCTAssertEqual(second.titleFrame, CGRect(x: 26, y: 0, width: 46, height: 34))
  }

  func testSplitStatusPrecedesTitleAndKeepsThePersistentCloseSlot() throws {
    let geometry = RadiusTabChromeLayoutEngine.layout(
      bounds: CGRect(x: 0, y: 0, width: 210, height: 34),
      variant: .split(segmentStatusVisible: [true, false])
    )
    let first = try XCTUnwrap(geometry.splitSegments.first)

    XCTAssertEqual(first.statusFrame, CGRect(x: 19, y: 6, width: 22, height: 22))
    XCTAssertEqual(first.titleFrame, CGRect(x: 42, y: 0, width: 30, height: 34))
  }

  func testDragPresentationUsesASeparateStableGhostIdentity() {
    let source = RadiusTabPresentationItem(
      id: "slot:split-a",
      kind: .tab,
      tabIds: [1, 2],
      groupId: nil,
      title: "One · Two",
      active: true,
      pinned: false,
      collapsed: false,
      segments: [
        RadiusTabSegmentPresentation(
          id: "cell:1",
          tabId: 1,
          title: "One",
          active: true,
          loading: false,
          audible: false,
          muted: false,
          favicons: []
        ),
      ],
      frame: CGRect(x: 8, y: 100, width: 210, height: 34)
    )

    let presentation = RadiusTabDragPresentationBuilder.make(source: source)
    XCTAssertEqual(presentation.sourceItemID, source.id)
    XCTAssertEqual(presentation.draggedTabIds, [1, 2])
    XCTAssertEqual(presentation.ghostItem.id, "drag-ghost:\(source.id)")
    XCTAssertEqual(presentation.ghostItem.frame, source.frame)
    XCTAssertEqual(presentation.ghostItem.segments, source.segments)
  }

  func testDraggingASplitSegmentDoesNotCreateAPartialCollectionSlot() throws {
    let segment = RadiusTabSegmentPresentation(
      id: "cell:1",
      tabId: 1,
      title: "One",
      active: true,
      loading: false,
      audible: false,
      muted: false,
      favicons: []
    )
    let source = RadiusTabPresentationItem(
      id: "slot:split-a",
      kind: .tab,
      tabIds: [1, 2],
      groupId: nil,
      title: "One · Two",
      active: true,
      pinned: false,
      collapsed: false,
      segments: [segment],
      frame: CGRect(x: 8, y: 8, width: 210, height: 34)
    )
    let target = RadiusTabPresentationItem(
      id: "slot:tab:3",
      kind: .tab,
      tabIds: [3],
      groupId: nil,
      title: "Three",
      active: false,
      pinned: false,
      collapsed: false,
      frame: CGRect(x: 8, y: 46, width: 210, height: 34)
    )
    let trailing = RadiusTabPresentationItem(
      id: "slot:tab:4",
      kind: .tab,
      tabIds: [4],
      groupId: nil,
      title: "Four",
      active: false,
      pinned: false,
      collapsed: false,
      frame: CGRect(x: 8, y: 84, width: 210, height: 34)
    )
    let presentation = RadiusTabDragPresentationBuilder.make(
      source: source,
      segment: segment
    )
    let drop = RadiusResolvedTabDrop(
      targetItem: target,
      index: 2,
      targetGroupId: nil,
      targetGroupTabIndex: nil,
      targetPinned: false,
      targetPinnedIndex: nil,
      targetPosition: .after
    )
    let projection =
      RadiusTabDragPresentationBuilder.partialSplitProjection(
        presentation: presentation,
        source: source,
        drop: drop,
        items: [source, target, trailing],
        rowSpacing: 4
      )

    XCTAssertNil(presentation.hiddenSegmentID)
    XCTAssertEqual(presentation.primaryTabID, segment.tabId)
    XCTAssertEqual(presentation.draggedTabIds, [1, 2])
    XCTAssertEqual(presentation.ghostItem.segments, source.segments)
    XCTAssertEqual(presentation.ghostItem.frame, source.frame)
    XCTAssertNil(projection)
  }
}
