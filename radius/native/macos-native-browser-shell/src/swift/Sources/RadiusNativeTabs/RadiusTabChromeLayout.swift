import CoreGraphics
import Foundation

public enum RadiusTabChromeVariant: Equatable, Sendable {
  case empty
  case groupHeader
  case grouped
  case normal
  case pinned
  case split(segmentStatusVisible: [Bool])
}

public struct RadiusTabSplitSegmentGeometry: Equatable, Sendable {
  public let frame: CGRect
  public let iconFrame: CGRect
  public let titleFrame: CGRect
  public let statusFrame: CGRect
  public let closeFrame: CGRect

  public init(
    frame: CGRect,
    iconFrame: CGRect,
    titleFrame: CGRect,
    statusFrame: CGRect,
    closeFrame: CGRect
  ) {
    self.frame = frame
    self.iconFrame = iconFrame
    self.titleFrame = titleFrame
    self.statusFrame = statusFrame
    self.closeFrame = closeFrame
  }
}

/// Renderer-neutral geometry for the visible chrome inside a tab row. Keeping
/// these boxes outside AppKit makes optical alignment and split compression a
/// testable contract instead of a collection of view-local offsets.
public struct RadiusTabChromeGeometry: Equatable, Sendable {
  public let surfaceFrame: CGRect
  public let iconFrame: CGRect
  public let titleFrame: CGRect
  public let statusFrame: CGRect
  public let closeFrame: CGRect
  public let splitSegments: [RadiusTabSplitSegmentGeometry]

  public init(
    surfaceFrame: CGRect,
    iconFrame: CGRect,
    titleFrame: CGRect,
    statusFrame: CGRect,
    closeFrame: CGRect,
    splitSegments: [RadiusTabSplitSegmentGeometry] = []
  ) {
    self.surfaceFrame = surfaceFrame
    self.iconFrame = iconFrame
    self.titleFrame = titleFrame
    self.statusFrame = statusFrame
    self.closeFrame = closeFrame
    self.splitSegments = splitSegments
  }
}

public enum RadiusTabChromeLayoutEngine {
  public static func splitSegmentContent(
    bounds: CGRect,
    index: Int,
    statusVisible: Bool,
    statusProgress: CGFloat? = nil,
    hasChatAppFavicon: Bool = false,
    appearance: RadiusNativeTabAppearance = .radiusDefaults
  ) -> RadiusTabSplitSegmentGeometry {
    let leadingMargin: CGFloat = index == 0 ? 0 : 4
    let iconContainerWidth: CGFloat = hasChatAppFavicon ? 22 : 18
    let splitIconSize: CGFloat = hasChatAppFavicon ? 22 : 16
    let closeSize = CGFloat(appearance.closeControlSize)
    let iconFrame = CGRect(
      x: leadingMargin + (iconContainerWidth - splitIconSize) / 2,
      y: (bounds.height - splitIconSize) / 2,
      width: splitIconSize,
      height: splitIconSize
    ).integral
    let closeFrame = CGRect(
      x: max(0, bounds.width - closeSize),
      y: (bounds.height - closeSize) / 2,
      width: closeSize,
      height: closeSize
    ).integral
    let statusInset = (closeSize - 16) / 2
    let statusFrame = CGRect(
      x: leadingMargin + iconContainerWidth + 4 - statusInset,
      y: (bounds.height - closeSize) / 2,
      width: closeSize,
      height: closeSize
    ).integral
    let progress = min(1, max(0, statusProgress ?? (statusVisible ? 1 : 0)))
    let titleX = leadingMargin + iconContainerWidth + 4 + 20 * progress
    let titleTrailing = closeFrame.minX - 2
    let titleFrame = CGRect(
      x: titleX,
      y: 0,
      width: max(0, titleTrailing - titleX),
      height: bounds.height
    ).integral
    return RadiusTabSplitSegmentGeometry(
      frame: bounds,
      iconFrame: iconFrame,
      titleFrame: titleFrame,
      statusFrame: statusFrame,
      closeFrame: closeFrame
    )
  }

  public static func layout(
    bounds: CGRect,
    variant: RadiusTabChromeVariant,
    statusVisible: Bool = false,
    statusProgress: CGFloat? = nil,
    hasChatAppFavicon: Bool = false,
    appearance: RadiusNativeTabAppearance = .radiusDefaults
  ) -> RadiusTabChromeGeometry {
    // Group membership changes the row's outer frame in RadiusTabLayout; it
    // does not add another inset inside the tab surface. Applying both made
    // grouped and split content visibly drift to the right.
    let contentLeftInset: CGFloat = 0
    let contentRightInset: CGFloat = 0
    let surfaceFrame = CGRect(
      x: contentLeftInset,
      y: 0,
      width: max(0, bounds.width - contentLeftInset - contentRightInset),
      height: bounds.height
    )
    let leadingInset = contentLeftInset + CGFloat(appearance.rowHorizontalPadding)
    let iconSize: CGFloat
    switch variant {
    case .pinned:
      iconSize = hasChatAppFavicon ? 24 : 20
    case .groupHeader:
      iconSize = CGFloat(appearance.groupHeaderIconSize)
    case .grouped:
      iconSize = hasChatAppFavicon ? 22 : CGFloat(appearance.groupedIconSize)
    case .split:
      iconSize = 0
    default:
      iconSize = hasChatAppFavicon ? 22 : CGFloat(appearance.iconSize)
    }
    let closeSize = CGFloat(appearance.closeControlSize)
    let controlRightInset = CGFloat(appearance.trailingControlRightInset)
    let iconFrame = CGRect(
      x: variant == .pinned ? (bounds.width - iconSize) / 2 : leadingInset,
      y: (bounds.height - iconSize) / 2,
      width: iconSize,
      height: iconSize
    ).integral
    let closeFrame = CGRect(
      x: bounds.width - controlRightInset - closeSize,
      y: (bounds.height - closeSize) / 2,
      width: closeSize,
      height: closeSize
    ).integral
    let statusFrame = CGRect(
      x: iconFrame.maxX + CGFloat(appearance.iconTitleGap) - (closeSize - 16) / 2,
      y: (bounds.height - closeSize) / 2,
      width: closeSize,
      height: closeSize
    ).integral
    let titleX: CGFloat
    switch variant {
    case .groupHeader:
      titleX = 38
    case .empty:
      titleX = 15
    default:
      let progress = min(1, max(0, statusProgress ?? (statusVisible ? 1 : 0)))
      titleX = iconFrame.maxX + CGFloat(appearance.iconTitleGap) + (16 + CGFloat(appearance.iconTitleGap)) * progress
    }
    let titleRightInset: CGFloat = variant == .empty
      ? 7
      : contentRightInset + CGFloat(appearance.rowHorizontalPadding)
    let titleFrame = CGRect(
      x: titleX,
      y: 0,
      width: max(0, bounds.width - titleX - titleRightInset),
      height: bounds.height
    ).integral

    guard case .split(let statusVisibility) = variant else {
      return RadiusTabChromeGeometry(
        surfaceFrame: surfaceFrame,
        iconFrame: iconFrame,
        titleFrame: titleFrame,
        statusFrame: statusFrame,
        closeFrame: closeFrame
      )
    }

    // This mirrors the observable Radius split contract: the parent tab owns
    // 8 px horizontal padding, segments share the remaining width with a 2 px
    // gap, every segment permanently reserves its 22 px close slot, and only
    // non-leading segments add a 4 px leading margin around their favicon.
    let splitFrame = CGRect(
      x: contentLeftInset + CGFloat(appearance.rowHorizontalPadding),
      y: 0,
      width: max(
        0,
        bounds.width
          - contentLeftInset
          - contentRightInset
          - CGFloat(appearance.rowHorizontalPadding) * 2
      ),
      height: bounds.height
    ).integral
    let gap: CGFloat = 2
    let count = statusVisibility.count
    let availableWidth = max(0, splitFrame.width - gap * CGFloat(max(0, count - 1)))
    let segmentWidth = count > 0 ? availableWidth / CGFloat(count) : 0
    let segments = statusVisibility.enumerated().map { index, statusVisible in
      let frame = CGRect(
        x: splitFrame.minX + CGFloat(index) * (segmentWidth + gap),
        y: splitFrame.minY,
        width: segmentWidth,
        height: splitFrame.height
      )
      let content = splitSegmentContent(
        bounds: CGRect(origin: .zero, size: frame.size),
        index: index,
        statusVisible: statusVisible,
        appearance: appearance
      )
      return RadiusTabSplitSegmentGeometry(
        frame: frame.integral,
        iconFrame: content.iconFrame,
        titleFrame: content.titleFrame,
        statusFrame: content.statusFrame,
        closeFrame: content.closeFrame
      )
    }
    return RadiusTabChromeGeometry(
      surfaceFrame: surfaceFrame,
      iconFrame: .zero,
      titleFrame: .zero,
      statusFrame: .zero,
      closeFrame: .zero,
      splitSegments: segments
    )
  }
}
