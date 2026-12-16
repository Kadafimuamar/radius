import AppKit
import XCTest
@testable import RadiusNativeTabs

@MainActor
final class RadiusNativeSplitTitleHeaderTests: XCTestCase {
  func testContextMenuUsesTheSameEnabledWindowOwnedActionWithoutChangingPrimaryButtons() throws {
    let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 600, height: 60),
      styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    defer { window.close() }
    let header = RadiusNativeSplitTitleHeader(frame: .init(x: 0, y: 0, width: 600, height: 37))
    window.contentView?.addSubview(header)
    var menus = 0, primary: [RadiusNativeSplitTitleHeader.Action] = []
    header.onOpenSplitMenu = { menus += 1 }
    header.onAction = { primary.append($0) }
    header.update(tab: .init(tabId: 1, title: "Pane"), cellId: "cell", dark: false,
      splitEnabled: true, closeEnabled: true)
    XCTAssertTrue(header.openSplitMenu())
    header.sidewaysButton.performClick(nil)
    header.downButton.performClick(nil)
    XCTAssertEqual(menus, 1)
    XCTAssertEqual(primary, [.sideways, .down])
    header.isHidden = true
    XCTAssertFalse(header.openSplitMenu())
    header.isHidden = false
    header.update(tab: .init(tabId: 1, title: "Pane"), cellId: "cell", dark: true,
      splitEnabled: false, closeEnabled: true)
    XCTAssertFalse(header.openSplitMenu())
    header.removeFromSuperview()
    XCTAssertFalse(header.openSplitMenu())
    XCTAssertEqual(menus, 1)
  }

  func testDragActionsStayRightAlignedAndInertThroughResizeAndParking() throws {
    let root = NSView(frame: .init(x: 0, y: 0, width: 1200, height: 800))
    let header = RadiusNativeSplitTitleHeader(frame: .init(x: 0, y: 0, width: 480, height: 37))
    for dark in [false, true] {
      for enabled in [false, true] {
        header.update(tab: .init(tabId: 1, title: "Home"), cellId: "a", dark: dark,
          splitEnabled: enabled, closeEnabled: true)
        let actions = header.makeDragActions()
        let identities = actions.icons.map(ObjectIdentifier.init)
        for width: CGFloat in [86, 180, 480, 900, 280] {
          let pane = CGRect(x: 80, y: 100, width: width, height: 400)
          actions.present(pane: pane, in: root)
          XCTAssertEqual(actions.frame, RadiusNativeSplitTitleHeaderGeometry.frame(in: pane))
          XCTAssertFalse(actions.isHidden)
          XCTAssertNil(actions.hitTest(.init(x: width - 20, y: 16)), "Preview cannot swallow release or click controls")
          let grid = RadiusNativeSplitTitleHeaderGeometry.layout(in: actions.bounds)
          XCTAssertEqual(actions.icons.map(\.frame), [grid.sideways, grid.down, grid.close])
          for (icon, button) in zip(actions.icons, [header.sidewaysButton, header.downButton, header.closeButton]) {
            XCTAssertTrue(icon.image === button.image)
            XCTAssertEqual(icon.contentTintColor, button.contentTintColor)
            XCTAssertFalse(icon.isHidden)
          }
          XCTAssertEqual(actions.icons.map(ObjectIdentifier.init), identities, "Reuse artwork/views throughout pointer motion")
        }
        actions.present(pane: .init(x: 1201, y: 10, width: 400, height: 400), in: root)
        XCTAssertTrue(actions.isHidden, "Extracted pane controls must not linger above the sidebar")
        actions.present(pane: .init(x: 50, y: 10, width: 400, height: 400), in: root)
        XCTAssertFalse(actions.isHidden)
        actions.removeFromSuperview()
        XCTAssertNil(actions.superview)
      }
    }
  }

  func testNarrowNonSourcePaneCanStillParticipateInDragPresentation() throws {
    let header = RadiusNativeSplitTitleHeader(frame: .init(x: 0, y: 0, width: 86, height: 37))
    header.update(tab: .init(tabId: 1, title: "Home"), cellId: "a", dark: false,
      splitEnabled: true, closeEnabled: true)
    header.layoutSubtreeIfNeeded()
    XCTAssertTrue(header.titleDragRect.isEmpty)
    let image = try XCTUnwrap(header.dragImage(in: header.bounds, scale: 2))
    XCTAssertEqual(image.width, 2, "An empty title uses a transparent placeholder, not a failed drag")
    let bitmap = NSBitmapImageRep(cgImage: image)
    for y in 0..<bitmap.pixelsHigh { for x in 0..<bitmap.pixelsWide {
      XCTAssertEqual(bitmap.colorAt(x: x, y: y)?.alphaComponent, 0)
    }}
  }

  func testDragSnapshotPreservesLiveHeaderPixelsAndPaneOrigin() throws {
    let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 600, height: 60),
      styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    defer { window.close() }
    let header = RadiusNativeSplitTitleHeader(frame: .zero)
    window.contentView?.addSubview(header)
    header.onPaneDragPress = { _ in true }
    for width: CGFloat in [180, 180.25, 480, 480.75] {
      header.frame = RadiusNativeSplitTitleHeaderGeometry.frame(in:
        .init(x: 0, y: 0, width: width, height: 500))
      for dark in [false, true] {
        header.update(tab: .init(tabId: 1, title: "Home · A long page title"),
          cellId: "a", dark: dark, splitEnabled: true, closeEnabled: true)
        // A deterministic non-template favicon catches missing icon captures.
        header.favicon.image = NSImage(size: .init(width: 16, height: 16), flipped: true) { rect in
          NSColor.magenta.setFill(); rect.fill(); return true
        }
        header.favicon.contentTintColor = nil
        header.layoutSubtreeIfNeeded()
        let frames = header.subviews.map(\.frame)
        for hovered in [false, true, false] {
          header.setTitleHovered(hovered, animated: false)
          for scale: CGFloat in [1, 2] {
            let live = NSBitmapImageRep(cgImage: try XCTUnwrap(header.dragImage(in: header.bounds, scale: scale)))
            let paneRect = CGRect(x: 0, y: -1, width: width, height: 38)
            let drag = NSBitmapImageRep(cgImage: try XCTUnwrap(header.dragImage(in: paneRect, scale: scale)))
            XCTAssertEqual(drag.pixelsWide, Int(ceil(header.titleDragRect.maxX * scale)))
            XCTAssertLessThanOrEqual(CGFloat(drag.pixelsWide) / scale,
              header.sidewaysButton.frame.minX - 7)
            XCTAssertEqual(drag.pixelsHigh, Int(38 * scale))
            // The only offset is the existing one-point pane top inset.
            for y in 0..<live.pixelsHigh {
              for x in 0..<live.pixelsWide {
                XCTAssertEqual(live.colorAt(x: x, y: y), drag.colorAt(x: x, y: y + Int(scale)))
              }
            }
            if !hovered {
              let icon = try XCTUnwrap(drag.colorAt(x: Int(20 * scale), y: Int(19 * scale))?.usingColorSpace(.sRGB))
              XCTAssertGreaterThan(icon.redComponent, 0.9)
              XCTAssertGreaterThan(icon.blueComponent, 0.9)
              XCTAssertLessThan(icon.greenComponent, 0.1)
            }
          }
          XCTAssertEqual(header.subviews.map(\.frame), frames)
        }
      }
    }
  }

  func testPaneHeaderHasOneBalancedControlGridAtEveryWidth() throws {
    let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 600, height: 50),
      styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    defer { window.close() }
    let header = RadiusNativeSplitTitleHeader(frame: .zero)
    window.contentView?.addSubview(header)
    header.onPaneDragPress = { _ in true }
    for width: CGFloat in [180, 280, 480] {
      let pane = CGRect(x: 0, y: 0, width: width, height: 500)
      header.frame = RadiusNativeSplitTitleHeaderGeometry.frame(in: pane)
      XCTAssertEqual(header.frame, CGRect(x: 0, y: 1, width: width, height: 37))
      for dark in [false, true] {
        for title in ["Home", "Pane 2 · Drag to rearrange", String(repeating: "Long title ", count: 20)] {
          header.update(tab: .init(tabId: 1, title: title), cellId: "pane", dark: dark,
            splitEnabled: true, closeEnabled: true)
          header.layoutSubtreeIfNeeded()
          header.setTitleHovered(true, animated: false)
          let pill = header.titleDragRect
          XCTAssertEqual(pill.minX, 4)
          XCTAssertEqual(header.bounds.maxX - header.closeButton.frame.maxX, 8)
          XCTAssertEqual(header.favicon.frame.minX, 12)
          XCTAssertEqual(pill.minY, header.bounds.maxY - pill.maxY)
          XCTAssertEqual(pill.height, 28)
          XCTAssertEqual(pill.midY, header.favicon.frame.midY)
          XCTAssertEqual(pill.midY, header.titleLabel.frame.midY)
          XCTAssertGreaterThanOrEqual(header.sidewaysButton.frame.minX - pill.maxX, 8)
          XCTAssertEqual(header.downButton.frame.minX - header.sidewaysButton.frame.maxX, 4)
          XCTAssertEqual(header.closeButton.frame.minX - header.downButton.frame.maxX, 4)
          XCTAssertFalse(pill.contains(CGPoint(x: 2, y: pill.midY)), "Pane margin is not a drag handle")
          if title == "Pane 2 · Drag to rearrange",
            let directory = ProcessInfo.processInfo.environment["RADIUS_SPLIT_HEADER_RENDER_DIR"] {
            window.contentView?.wantsLayer = true
            window.contentView?.layer?.backgroundColor = NSColor(white: dark ? 0.12 : 1, alpha: 1).cgColor
            let rep = try XCTUnwrap(header.bitmapImageRepForCachingDisplay(in: header.bounds))
            header.cacheDisplay(in: header.bounds, to: rep)
            try XCTUnwrap(rep.representation(using: .png, properties: [:]))
              .write(to: URL(fileURLWithPath: directory).appendingPathComponent("polished-\(Int(width))-\(dark ? "dark" : "light").png"))
            let iconFrame = header.favicon.frame, titleFrame = header.titleLabel.frame
            header.setTitleHovered(false, animated: false)
            XCTAssertEqual(header.favicon.frame, iconFrame)
            XCTAssertEqual(header.titleLabel.frame, titleFrame)
            XCTAssertEqual(header.moveIcon.frame, iconFrame)
            header.cacheDisplay(in: header.bounds, to: rep)
            try XCTUnwrap(rep.representation(using: .png, properties: [:]))
              .write(to: URL(fileURLWithPath: directory).appendingPathComponent("normal-\(Int(width))-\(dark ? "dark" : "light").png"))
          }
        }
      }
    }
    XCTAssertFalse(window.isVisible)
  }

  func testTitleHoverPillMatchesDragRegionWithoutMovingContent() throws {
    let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 420, height: 44),
      styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    defer { window.close() }
    let header = RadiusNativeSplitTitleHeader(frame: .init(x: 8, y: 6, width: 404, height: 31))
    window.contentView?.addSubview(header)
    header.onPaneDragPress = { _ in true }
    for dark in [false, true] {
      for title in ["Home", String(repeating: "Long title ", count: 20), "Home"] {
        header.update(tab: .init(tabId: 1, title: title), cellId: "pane", dark: dark,
          splitEnabled: true, closeEnabled: true)
        header.layoutSubtreeIfNeeded()
        header.setTitleHovered(false, animated: false)
        let frames = header.subviews.map(\.frame)
        let pill = header.titleHoverBackground
        XCTAssertEqual(pill.opacity, 0)
        XCTAssertEqual(pill.frame, header.titleDragRect)
        XCTAssertEqual(pill.cornerRadius, 6)
        XCTAssertEqual(pill.frame.minX, 4)
        XCTAssertEqual(header.favicon.frame.minX - pill.frame.minX, 8)
        let textWidth = ceil((title as NSString).size(withAttributes: [.font: header.titleLabel.font!]).width)
        XCTAssertEqual(pill.frame.maxX - (header.titleLabel.frame.minX + min(textWidth, header.titleLabel.frame.width)), 8)
        XCTAssertEqual(pill.frame.height, header.closeButton.frame.height)
        XCTAssertEqual(pill.frame.midY, header.closeButton.frame.midY)
        XCTAssertFalse(pill.frame.intersects(header.sidewaysButton.frame))
        XCTAssertFalse(pill.frame.contains(.init(x: 30, y: 1)))
        let color = try XCTUnwrap(NSColor(cgColor: try XCTUnwrap(pill.backgroundColor))?.usingColorSpace(.sRGB))
        XCTAssertEqual(color.redComponent, color.greenComponent, accuracy: 0.001)
        XCTAssertEqual(color.greenComponent, color.blueComponent, accuracy: 0.001)
        XCTAssertEqual(color.alphaComponent, dark ? 0.12 : 0.08, accuracy: 0.001)
        header.setTitleHovered(true)
        XCTAssertEqual(pill.opacity, 1)
        XCTAssertEqual(header.subviews.map(\.frame), frames)
        if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
          XCTAssertEqual(pill.animation(forKey: "pane-title-hover")?.duration,
            RadiusNativeMotionConfiguration.interactionDurationMilliseconds / 1_000)
        }
        header.setTitleHovered(false, animated: false)
        XCTAssertEqual(pill.opacity, 0)
        XCTAssertNil(pill.animation(forKey: "pane-title-hover"))
      }
    }
    header.setTitleHovered(true, animated: false)
    header.onPaneDragPress = nil
    XCTAssertEqual(header.titleHoverBackground.opacity, 0)
    header.setTitleHovered(true, animated: false)
    XCTAssertEqual(header.titleHoverBackground.opacity, 0)
    XCTAssertFalse(window.isVisible)
  }

  func testGeometryKeepsTitleLeftAndOrderedButtonsRightWithoutOverlap() {
    for width: CGFloat in [0, 40, 96, 140, 240, 480, 900] {
      let bounds = CGRect(x: 0, y: 0, width: width, height: 31)
      let g = RadiusNativeSplitTitleHeaderGeometry.layout(in: bounds)
      for frame in [g.favicon, g.title, g.sideways, g.down, g.close] {
        XCTAssertGreaterThanOrEqual(frame.minX, 0)
        XCTAssertLessThanOrEqual(frame.maxX, width)
        XCTAssertGreaterThanOrEqual(frame.width, 0)
      }
      XCTAssertEqual(g.close.maxX, width - min(8, width / 2))
      XCTAssertLessThanOrEqual(g.sideways.maxX, g.down.minX + 0.000001)
      XCTAssertLessThanOrEqual(g.down.maxX, g.close.minX)
      if !g.title.isEmpty { XCTAssertLessThanOrEqual(g.title.maxX + 8, g.sideways.minX) }
      if width >= 180 {
        XCTAssertEqual(g.favicon.minX, 12)
        XCTAssertEqual(g.favicon.width, 16)
        XCTAssertEqual(g.title.minX, 34)
        XCTAssertEqual(g.close.width, 28)
      }
    }
  }

  func testChatDetailsToggleSharesTheNativeSplitControlsRow() {
    let bounds = CGRect(x: 0, y: 0, width: 480, height: 31)
    let layout = RadiusNativeSplitTitleHeaderGeometry.layout(in: bounds, showsInspectorToggle: true)
    let standard = RadiusNativeSplitTitleHeaderGeometry.layout(in: bounds)
    XCTAssertTrue(standard.inspectorToggle.isEmpty)
    XCTAssertEqual(layout.inspectorToggle.midY, layout.sideways.midY)
    XCTAssertEqual(layout.inspectorToggle.maxX + 4, layout.sideways.minX)
    XCTAssertLessThan(layout.title.maxX, layout.inspectorToggle.minX)
    XCTAssertEqual(layout.close, standard.close)

    _ = NSApplication.shared
    let window = NSWindow(contentRect: bounds, styleMask: [.borderless], backing: .buffered, defer: false)
    let header = RadiusNativeSplitTitleHeader(frame: bounds)
    window.contentView?.addSubview(header)
    var toggleCount = 0
    header.onInspectorToggle = { toggleCount += 1 }
    header.update(tab: .init(tabId: 7, title: "Chat", url: "radius://chat/"),
      cellId: "pane-7", dark: false, splitEnabled: true, closeEnabled: true, showsInspectorToggle: true)
    XCTAssertFalse(header.inspectorToggleButton.isHidden)
    XCTAssertNotNil(header.inspectorToggleButton.image)
    header.inspectorToggleButton.performClick(nil)
    XCTAssertEqual(toggleCount, 1)
  }

  func testNativeButtonsHaveIndependentActionsAndNoAddressInput() throws {
    _ = NSApplication.shared
    let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 420, height: 44),
      styleMask: [.borderless], backing: .buffered, defer: false)
    let header = RadiusNativeSplitTitleHeader(frame: .init(x: 8, y: 6, width: 404, height: 31))
    window.contentView?.addSubview(header)
    var actions: [RadiusNativeSplitTitleHeader.Action] = []
    header.onAction = { actions.append($0) }
    for dark in [false, true] {
      header.update(tab: .init(tabId: 7, title: "A page title, not an address", url: "https://example.test/path"),
        cellId: "pane-7", dark: dark, splitEnabled: true, closeEnabled: true)
      header.layoutSubtreeIfNeeded()
      XCTAssertEqual(header.titleLabel.stringValue, "A page title, not an address")
      XCTAssertFalse(header.titleLabel.isEditable)
      XCTAssertFalse(header.titleLabel.isSelectable)
      XCTAssertEqual(header.subviews.compactMap { $0 as? NSTextField }.count, 1)
      let frames = header.subviews.map(\.frame)
      for action in RadiusNativeSplitTitleHeader.Action.allCases { XCTAssertTrue(header.perform(action)) }
      XCTAssertEqual(header.subviews.map(\.frame), frames)
      if let directory = ProcessInfo.processInfo.environment["RADIUS_SPLIT_HEADER_RENDER_DIR"] {
        let rep = try XCTUnwrap(header.bitmapImageRepForCachingDisplay(in: header.bounds))
        header.cacheDisplay(in: header.bounds, to: rep)
        try XCTUnwrap(rep.representation(using: .png, properties: [:]))
          .write(to: URL(fileURLWithPath: directory).appendingPathComponent(dark ? "dark.png" : "light.png"))
      }
    }
    XCTAssertEqual(actions, [.sideways, .down, .close, .sideways, .down, .close])
    header.update(tab: .init(tabId: 7, title: ""), cellId: "pane-7", dark: false,
      splitEnabled: false, closeEnabled: false)
    XCTAssertEqual(header.titleLabel.stringValue, "Untitled")
    for action in RadiusNativeSplitTitleHeader.Action.allCases { XCTAssertFalse(header.perform(action)) }
    XCTAssertEqual(actions.count, 6)
    header.removeFromSuperview()
    XCTAssertFalse(header.perform(.close))
    XCTAssertFalse(window.isVisible)
  }

  func testHeaderTitleUsesCompactTypeAndCenteredFaviconWithoutGrowingChrome() throws {
    let header = RadiusNativeSplitTitleHeader(frame: .init(x: 0, y: 0, width: 404, height: 31))
    header.update(tab: .init(tabId: 1, title: "New Tab"), cellId: "pane", dark: false,
      splitEnabled: true, closeEnabled: true)
    header.layoutSubtreeIfNeeded()
    XCTAssertEqual(header.titleLabel.font?.pointSize, 13)
    XCTAssertEqual(header.titleLabel.font, NSFont.systemFont(ofSize: 13, weight: .medium))
    XCTAssertEqual(header.favicon.frame.size, CGSize(width: 16, height: 16))
    XCTAssertEqual(header.favicon.frame.midY, header.bounds.midY)
    XCTAssertEqual(header.titleLabel.frame.midY, header.favicon.frame.midY)
    XCTAssertEqual(header.titleLabel.frame.minX - header.favicon.frame.maxX, 6)
    XCTAssertEqual(header.frame.height, 31)
  }

  func testEveryHeaderButtonHasVisibleNeutralHoverAndPressedFeedback() throws {
    let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 420, height: 44),
      styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    defer { window.close() }
    let header = RadiusNativeSplitTitleHeader(frame: .init(x: 8, y: 6, width: 404, height: 31))
    window.contentView?.addSubview(header)
    for dark in [false, true] {
      header.update(tab: .init(tabId: 1, title: "New Tab"), cellId: "pane", dark: dark,
        splitEnabled: true, closeEnabled: true)
      window.contentView?.wantsLayer = true
      window.contentView?.layer?.backgroundColor = NSColor(calibratedWhite: dark ? 0.12 : 0.98, alpha: 1).cgColor
      header.layoutSubtreeIfNeeded()
      for button in [header.sidewaysButton, header.downButton, header.closeButton] {
        let frame = button.frame
        let event = try XCTUnwrap(NSEvent.enterExitEvent(with: .mouseEntered, location: .zero,
          modifierFlags: [], timestamp: 1, windowNumber: window.windowNumber, context: nil,
          eventNumber: 1, trackingNumber: 1, userData: nil))
        button.mouseExited(with: event)
        XCTAssertEqual(button.layer?.backgroundColor?.alpha, 0)
        button.mouseEntered(with: event)
        let hover = try XCTUnwrap(button.layer?.backgroundColor)
        if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
          XCTAssertEqual(button.layer?.animation(forKey: "toolbar-hover")?.duration,
            RadiusNativeMotionConfiguration.interactionDurationMilliseconds / 1_000)
        }
        if let directory = ProcessInfo.processInfo.environment["RADIUS_SPLIT_HEADER_RENDER_DIR"] {
          button.layer?.removeAnimation(forKey: "toolbar-hover")
          let canvas = try XCTUnwrap(window.contentView)
          let rep = try XCTUnwrap(canvas.bitmapImageRepForCachingDisplay(in: canvas.bounds))
          canvas.cacheDisplay(in: canvas.bounds, to: rep)
          let name = "\(dark ? "dark" : "light")-hover-\(button.accessibilityLabel() ?? "action").png"
          try XCTUnwrap(rep.representation(using: .png, properties: [:]))
            .write(to: URL(fileURLWithPath: directory).appendingPathComponent(name))
        }
        let hoverColor = try XCTUnwrap(NSColor(cgColor: hover)?.usingColorSpace(.sRGB))
        XCTAssertEqual(hoverColor.redComponent, dark ? 1 : 0, accuracy: 0.01,
          "Light-header hover needs dark ink, not white on white")
        XCTAssertGreaterThanOrEqual(hoverColor.alphaComponent, 0.07)
        XCTAssertLessThanOrEqual(hoverColor.alphaComponent, 0.16)
        button.highlight(true)
        XCTAssertGreaterThan(try XCTUnwrap(button.layer?.backgroundColor).alpha, hover.alpha)
        button.highlight(false)
        XCTAssertEqual(button.layer?.backgroundColor, hover)
        button.mouseExited(with: event)
        XCTAssertEqual(button.layer?.backgroundColor?.alpha, 0)
        XCTAssertEqual(button.frame, frame)
        XCTAssertEqual(frame.size, CGSize(width: 28, height: 28))
        button.isEnabled = false
        button.mouseEntered(with: event)
        XCTAssertEqual(button.layer?.backgroundColor?.alpha, 0, "Disabled actions must not look actionable")
        button.isEnabled = true
        button.mouseExited(with: event)
      }
    }
    XCTAssertFalse(window.isVisible)
  }

  func testRenderedCapHeightIsCenteredAndLongTitlesRemainInsideTheirLane() throws {
    let header = RadiusNativeSplitTitleHeader(frame: .init(x: 0, y: 0, width: 404, height: 31))
    header.update(tab: .init(tabId: 1, title: "H"), cellId: "pane", dark: false,
      splitEnabled: true, closeEnabled: true)
    header.layoutSubtreeIfNeeded()
    let title = header.titleLabel
    let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil,
      pixelsWide: Int(title.bounds.width * 2), pixelsHigh: Int(title.bounds.height * 2),
      bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
      colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
    bitmap.size = title.bounds.size
    title.cacheDisplay(in: title.bounds, to: bitmap)
    var inkRows: [Int] = []
    for y in 0..<bitmap.pixelsHigh {
      if (0..<bitmap.pixelsWide).contains(where: {
        (bitmap.colorAt(x: $0, y: y)?.alphaComponent ?? 0) > 0.25
      }) { inkRows.append(y) }
    }
    let top = CGFloat(try XCTUnwrap(inkRows.first)) / 2
    let bottom = CGFloat(try XCTUnwrap(inkRows.last) + 1) / 2
    XCTAssertEqual((top + bottom) / 2, title.bounds.midY, accuracy: 0.5,
      "Visible capital ink, not the text-field cell, must be vertically centered")
    XCTAssertEqual(bottom - top, try XCTUnwrap(title.font).capHeight, accuracy: 1)

    let longTitle = String(repeating: "A long page title with descenders gyp — 日本語 ", count: 8)
    header.update(tab: .init(tabId: 1, title: longTitle), cellId: "pane", dark: true,
      splitEnabled: true, closeEnabled: true)
    header.frame.size.width = 200
    header.layoutSubtreeIfNeeded()
    XCTAssertLessThanOrEqual(title.frame.maxX + 8, header.sidewaysButton.frame.minX)
    XCTAssertEqual(title.stringValue, longTitle.trimmingCharacters(in: .whitespacesAndNewlines))
    XCTAssertEqual(title.toolTip, title.stringValue)
    XCTAssertEqual(title.lineBreakMode, .byTruncatingTail)
    XCTAssertFalse(title.isEditable)
    XCTAssertFalse(title.isSelectable)
  }

  func testTitleAndFaviconKeepPaneFocusSeparateFromTheActionButtons() throws {
    let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 420, height: 44),
      styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false; defer { window.close() }
    let header = RadiusNativeSplitTitleHeader(frame: .init(x: 8, y: 6, width: 404, height: 31))
    window.contentView?.addSubview(header)
    header.update(tab: .init(tabId: 1, title: "New Tab"), cellId: "pane", dark: false,
      splitEnabled: true, closeEnabled: true)
    header.layoutSubtreeIfNeeded()
    var focusCount = 0
    var actions: [RadiusNativeSplitTitleHeader.Action] = []
    header.onFocus = { focusCount += 1 }; header.onAction = { actions.append($0) }
    for view in [header.titleLabel, header.favicon] {
      let local = CGPoint(x: view.bounds.midX, y: view.bounds.midY)
      let hit = header.hitTest(view.convert(local, to: header.superview))
      XCTAssertTrue(hit === header)
      hit?.mouseDown(with: try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown,
        location: view.convert(local, to: nil), modifierFlags: [], timestamp: 1,
        windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)))
    }
    XCTAssertEqual(focusCount, 2)
    XCTAssertTrue(actions.isEmpty)
    for action in RadiusNativeSplitTitleHeader.Action.allCases { XCTAssertTrue(header.perform(action)) }
    XCTAssertEqual(actions, [.sideways, .down, .close])
    XCTAssertEqual(focusCount, 2)
  }

  func testFaviconsKeepTheirColorAndMalformedPayloadsFallBack() throws {
    _ = NSApplication.shared
    let header = RadiusNativeSplitTitleHeader(frame: .init(x: 0, y: 0, width: 360, height: 31))
    let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 16, pixelsHigh: 16,
      bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
      colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
    bitmap.setColor(NSColor(srgbRed: 1, green: 0, blue: 0, alpha: 1), atX: 8, y: 8)
    let data = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
    let uri = "DATA:IMAGE/PNG;base64," + data.base64EncodedString()
    header.update(tab: .init(tabId: 1, title: "Page", favicons: [uri]), cellId: "a", dark: false,
      splitEnabled: true, closeEnabled: true)
    let image = try XCTUnwrap(header.favicon.image)
    XCTAssertFalse(image.isTemplate)
    XCTAssertNil(header.favicon.contentTintColor)
    header.update(tab: .init(tabId: 1, title: "Updated", favicons: [uri]), cellId: "a", dark: true,
      splitEnabled: true, closeEnabled: true)
    XCTAssertTrue(header.favicon.image === image, "Metadata/layout updates must not decode the favicon again")
    XCTAssertNil(header.favicon.contentTintColor)
    header.update(tab: .init(tabId: 1, title: "Page", favicons: ["data:image/png;base64,broken"]),
      cellId: "a", dark: true, splitEnabled: true, closeEnabled: true)
    XCTAssertNotNil(header.favicon.image)
    XCTAssertNotNil(header.favicon.contentTintColor)
  }
}
