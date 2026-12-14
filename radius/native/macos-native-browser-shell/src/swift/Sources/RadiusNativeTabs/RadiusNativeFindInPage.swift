import AppKit
import Foundation
import QuartzCore

enum RadiusNativeFindInPageAction: String, Codable, Sendable {
  case queryChanged = "query-changed"
  case next
  case previous
  case close
}

enum RadiusNativeFindInPageAppearance: String, Decodable, Sendable {
  case light
  case dark
}

struct RadiusNativeFindInPageRect: Codable, Equatable, Sendable {
  let x: Double
  let y: Double
  let width: Double
  let height: Double

  var cgRect: CGRect {
    CGRect(x: x, y: y, width: max(0, width), height: max(0, height))
  }
}

struct RadiusNativeFindInPageRequest: Decodable, Equatable, Sendable {
  let viewportRect: RadiusNativeFindInPageRect
  let value: String
  let matchCount: Int
  let activeMatchOrdinal: Int
  let appearance: RadiusNativeFindInPageAppearance?

  private enum CodingKeys: String, CodingKey {
    case viewportRect
    case value
    case matchCount
    case activeMatchOrdinal
    case appearance
  }

  init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    viewportRect = try values.decode(RadiusNativeFindInPageRect.self, forKey: .viewportRect)
    value = String((try values.decodeIfPresent(String.self, forKey: .value) ?? "").prefix(16_384))
    matchCount = try values.decodeIfPresent(Int.self, forKey: .matchCount) ?? -1
    activeMatchOrdinal = try values.decodeIfPresent(Int.self, forKey: .activeMatchOrdinal) ?? -1
    appearance = try values.decodeIfPresent(
      RadiusNativeFindInPageAppearance.self,
      forKey: .appearance
    )
  }
}

struct RadiusNativeFindInPageUpdate: Decodable, Equatable, Sendable {
  let viewportRect: RadiusNativeFindInPageRect?
  let value: String?
  let matchCount: Int?
  let activeMatchOrdinal: Int?

  private enum CodingKeys: String, CodingKey {
    case viewportRect
    case value
    case matchCount
    case activeMatchOrdinal
  }

  init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    viewportRect = try values.decodeIfPresent(RadiusNativeFindInPageRect.self, forKey: .viewportRect)
    value = try values.decodeIfPresent(String.self, forKey: .value).map {
      String($0.prefix(16_384))
    }
    matchCount = try values.decodeIfPresent(Int.self, forKey: .matchCount)
    activeMatchOrdinal = try values.decodeIfPresent(Int.self, forKey: .activeMatchOrdinal)
  }
}

struct RadiusNativeFindInPageEvent: Codable, Equatable, Sendable {
  let sessionId: String
  let action: RadiusNativeFindInPageAction
  let value: String?
}

enum RadiusNativeFindInPagePresentation {
  static let panelSize = CGSize(width: 300, height: 32)
  static let viewportInset: CGFloat = 12

  static func panelFrame(in viewportRect: CGRect) -> CGRect {
    let x = viewportRect.width < panelSize.width + viewportInset * 2
      ? viewportRect.minX + viewportInset
      : viewportRect.maxX - panelSize.width - viewportInset
    return CGRect(
      x: x,
      y: viewportRect.minY + viewportInset,
      width: panelSize.width,
      height: panelSize.height
    )
  }

  static func resultLabel(matchCount: Int, activeMatchOrdinal: Int) -> String? {
    guard matchCount >= 0, activeMatchOrdinal >= 0 else { return nil }
    return matchCount > 0 ? "\(activeMatchOrdinal)/\(matchCount)" : "0/0"
  }

  static func navigationEnabled(matchCount: Int, activeMatchOrdinal: Int) -> Bool {
    matchCount > 0 && activeMatchOrdinal >= 0
  }
}

@MainActor
class RadiusNativeFindInPagePanel: NSPanel {
  override init(contentRect: NSRect, styleMask style: NSWindow.StyleMask,
                backing backingStoreType: NSWindow.BackingStoreType, defer flag: Bool) {
    super.init(contentRect: contentRect, styleMask: style, backing: backingStoreType, defer: flag)
    hasShadow = false
  }

  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }
}

@MainActor
private final class RadiusNativeFindInPageTextFieldCell: NSTextFieldCell {
  override func drawingRect(forBounds bounds: NSRect) -> NSRect {
    var rect = super.drawingRect(forBounds: bounds)
    // Center the single line, not the 20pt control box. Use the same rectangle
    // for display and AppKit's field editor so focusing cannot move the text.
    let lineHeight = ceil(NSAttributedString(string: "Mg", attributes: [
      .font: font ?? NSFont.systemFont(ofSize: 13),
    ]).size().height)
    let inset = max(0, floor((rect.height - lineHeight) / 2))
    rect.origin.y += inset
    rect.size.height = min(rect.height, lineHeight)
    return rect
  }

  override func edit(withFrame rect: NSRect, in controlView: NSView, editor textObj: NSText,
    delegate: Any?, event: NSEvent?) {
    super.edit(withFrame: drawingRect(forBounds: rect), in: controlView, editor: textObj,
      delegate: delegate, event: event)
  }

  override func select(withFrame rect: NSRect, in controlView: NSView, editor textObj: NSText,
    delegate: Any?, start selStart: Int, length selLength: Int) {
    super.select(withFrame: drawingRect(forBounds: rect), in: controlView, editor: textObj,
      delegate: delegate, start: selStart, length: selLength)
  }
}

@MainActor
final class RadiusNativeFindInPageTextField: RadiusNativeTextField {
  var onPrevious: (() -> Void)?
  var onNext: (() -> Void)?
  var onClose: (() -> Void)?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    configureCell()
  }

  required init?(coder: NSCoder) {
    super.init(coder: coder)
    configureCell()
  }

  private func configureCell() {
    let centeredCell = RadiusNativeFindInPageTextFieldCell(textCell: stringValue)
    centeredCell.usesSingleLineMode = true
    centeredCell.lineBreakMode = .byTruncatingTail
    centeredCell.isScrollable = true
    centeredCell.wraps = false
    centeredCell.isEditable = true
    centeredCell.isSelectable = true
    cell = centeredCell
  }

  override func performKeyEquivalent(with event: NSEvent) -> Bool {
    let modifiers = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
    if modifiers.contains(.command), !modifiers.contains(.control),
       !modifiers.contains(.option) {
      switch event.charactersIgnoringModifiers?.lowercased() {
      case "g":
        if modifiers.contains(.shift) { onPrevious?() } else { onNext?() }
        return true
      case "f" where !modifiers.contains(.shift):
        selectText(nil)
        return true
      default:
        break
      }
    }
    // An input method owns Return and Esc while text is being composed
    // (Esc cancels the composition); don't treat them as find shortcuts.
    if (currentEditor() as? NSTextView)?.hasMarkedText() == true {
      return super.performKeyEquivalent(with: event)
    }
    switch event.keyCode {
    case 53:
      onClose?()
      return true
    case 36, 76:
      if event.modifierFlags.contains(.shift) {
        onPrevious?()
      } else {
        onNext?()
      }
      return true
    default:
      return super.performKeyEquivalent(with: event)
    }
  }
}

@MainActor
private final class RadiusNativeFindInPageButton: NSButton {
  var dark = false { didSet { updatePresentation() } }
  private var hovered = false
  private var trackingAreaRef: NSTrackingArea?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    isBordered = false
    imagePosition = .imageOnly
    imageScaling = .scaleProportionallyDown
    focusRingType = .none
    wantsLayer = true
    layer?.cornerRadius = 5
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let trackingAreaRef { removeTrackingArea(trackingAreaRef) }
    let area = NSTrackingArea(
      rect: bounds,
      options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
      owner: self,
      userInfo: nil
    )
    addTrackingArea(area)
    trackingAreaRef = area
  }

  override func mouseEntered(with event: NSEvent) {
    hovered = true
    updatePresentation()
  }

  override func mouseExited(with event: NSEvent) {
    hovered = false
    updatePresentation()
  }

  override var isEnabled: Bool {
    didSet { updatePresentation() }
  }

  func updatePresentation() {
    let foreground = dark ? NSColor.white : NSColor.black
    contentTintColor = foreground.withAlphaComponent(isEnabled ? (dark ? 0.90 : 0.68) : (dark ? 0.42 : 0.30))
    layer?.backgroundColor = hovered && isEnabled
      ? foreground.withAlphaComponent(dark ? 0.12 : 0.07).cgColor
      : NSColor.clear.cgColor
  }
}

@MainActor
final class RadiusNativeFindInPageView: NSView, NSTextFieldDelegate {
  var onEvent: ((RadiusNativeFindInPageAction, String?) -> Void)?
  let searchField = RadiusNativeFindInPageTextField(frame: CGRect(x: 32, y: 6, width: 232, height: 20))

  private let searchIconView = NSImageView(frame: CGRect(x: 11, y: 8, width: 15, height: 15))
  private let countLabel = RadiusNativeTextField(labelWithString: "")
  private let previousButton = RadiusNativeFindInPageButton(frame: CGRect(x: 214, y: 4, width: 24, height: 24))
  private let nextButton = RadiusNativeFindInPageButton(frame: CGRect(x: 240, y: 4, width: 24, height: 24))
  private let closeButton = RadiusNativeFindInPageButton(frame: CGRect(x: 268, y: 4, width: 24, height: 24))
  private var suppressChangeEvent = false
  private(set) var matchCount = -1
  private(set) var activeMatchOrdinal = -1
  private let dark: Bool

  override var isFlipped: Bool { true }

  init(request: RadiusNativeFindInPageRequest) {
    dark = request.appearance == .dark
    super.init(frame: CGRect(origin: .zero, size: RadiusNativeFindInPagePresentation.panelSize))
    configure()
    update(
      value: request.value,
      matchCount: request.matchCount,
      activeMatchOrdinal: request.activeMatchOrdinal
    )
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    applyAppearance()
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    applyAppearance()
  }

  override func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    applyAppearance()
  }

  @objc private func accessibilityDisplayOptionsChanged(_ notification: Notification) {
    applyAppearance()
  }

  func controlTextDidChange(_ notification: Notification) {
    guard !suppressChangeEvent else { return }
    update(value: searchField.stringValue, matchCount: -1, activeMatchOrdinal: -1)
    onEvent?(.queryChanged, searchField.stringValue)
  }

  func update(value: String?, matchCount: Int?, activeMatchOrdinal: Int?) {
    if let matchCount { self.matchCount = matchCount }
    if let activeMatchOrdinal { self.activeMatchOrdinal = activeMatchOrdinal }
    if let value, searchField.stringValue != value {
      suppressChangeEvent = true
      searchField.stringValue = value
      suppressChangeEvent = false
    }

    let hasValue = !searchField.stringValue.isEmpty
    let result = RadiusNativeFindInPagePresentation.resultLabel(
      matchCount: self.matchCount,
      activeMatchOrdinal: self.activeMatchOrdinal
    )
    searchField.frame = CGRect(x: 32, y: 6, width: hasValue ? 128 : 232, height: 20)
    countLabel.isHidden = !hasValue || result == nil
    countLabel.stringValue = result ?? ""
    previousButton.isHidden = !hasValue
    nextButton.isHidden = !hasValue
    let navigationEnabled = hasValue && RadiusNativeFindInPagePresentation.navigationEnabled(
      matchCount: self.matchCount,
      activeMatchOrdinal: self.activeMatchOrdinal
    )
    previousButton.isEnabled = navigationEnabled
    nextButton.isEnabled = navigationEnabled
  }

  private func configure() {
    wantsLayer = true
    layer?.cornerRadius = 8
    layer?.masksToBounds = true
    NSWorkspace.shared.notificationCenter.addObserver(self,
      selector: #selector(accessibilityDisplayOptionsChanged(_:)),
      name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil)
    setAccessibilityElement(true)
    setAccessibilityRole(.group)
    setAccessibilityLabel("Find in page")
    setAccessibilityIdentifier("radius.find-in-page.swift")

    searchIconView.imageScaling = .scaleProportionallyDown
    searchIconView.image = NSImage(
      systemSymbolName: "magnifyingglass",
      accessibilityDescription: nil
    )?.withSymbolConfiguration(.init(pointSize: 13, weight: .regular))
    searchIconView.image?.isTemplate = true
    addSubview(searchIconView)

    searchField.placeholderString = "Find in page..."
    searchField.font = .systemFont(ofSize: 13)
    searchField.delegate = self
    searchField.isBezeled = false
    searchField.isBordered = false
    searchField.drawsBackground = false
    searchField.focusRingType = .none
    searchField.isEditable = true
    searchField.isSelectable = true
    searchField.isContinuous = true
    searchField.setAccessibilityLabel("Find in page")
    searchField.setAccessibilityIdentifier("radius.find-in-page.input")
    searchField.onPrevious = { [weak self] in self?.emit(.previous) }
    searchField.onNext = { [weak self] in self?.emit(.next) }
    searchField.onClose = { [weak self] in self?.onEvent?(.close, nil) }
    addSubview(searchField)

    countLabel.frame = CGRect(x: 166, y: 8, width: 42, height: 18)
    countLabel.font = .monospacedDigitSystemFont(ofSize: 12, weight: .regular)
    countLabel.alignment = .right
    countLabel.setAccessibilityIdentifier("radius.find-in-page.result-count")
    addSubview(countLabel)

    configureButton(
      previousButton,
      symbol: "chevron.up",
      label: "Previous match",
      identifier: "radius.find-in-page.previous",
      action: #selector(previousPressed)
    )
    configureButton(
      nextButton,
      symbol: "chevron.down",
      label: "Next match",
      identifier: "radius.find-in-page.next",
      action: #selector(nextPressed)
    )
    configureButton(
      closeButton,
      symbol: "xmark",
      label: "Close find in page",
      identifier: "radius.find-in-page.close",
      action: #selector(closePressed)
    )
    applyAppearance()
    setAccessibilityChildren([searchField, countLabel, previousButton, nextButton, closeButton])
  }

  private func configureButton(
    _ button: RadiusNativeFindInPageButton,
    symbol: String,
    label: String,
    identifier: String,
    action: Selector
  ) {
    button.target = self
    button.action = action
    button.image = NSImage(
      systemSymbolName: symbol,
      accessibilityDescription: label
    )?.withSymbolConfiguration(.init(pointSize: 13, weight: .regular))
    button.image?.isTemplate = true
    button.setAccessibilityLabel(label)
    button.setAccessibilityIdentifier(identifier)
    button.dark = dark
    addSubview(button)
  }

  private func applyAppearance() {
    // bestMatch folds accessibility appearances into Aqua/Dark Aqua on macOS.
    let appearanceName = effectiveAppearance.name
    let increasedContrast = NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast
      || appearanceName == .accessibilityHighContrastAqua
      || appearanceName == .accessibilityHighContrastDarkAqua
    applyAppearance(increasedContrast: increasedContrast)
  }

  func applyAppearance(increasedContrast: Bool) {
    let foreground = dark ? NSColor.white : NSColor.black
    // One opaque surface and one pixel-aligned edge; the field has no separate bezel.
    // Increased Contrast strengthens the edge without moving any controls.
    layer?.borderWidth = increasedContrast ? 1 : 1 / max(1, window?.backingScaleFactor ?? 2)
    layer?.borderColor = foreground.withAlphaComponent(increasedContrast ? 0.55 : (dark ? 0.18 : 0.12)).cgColor
    layer?.backgroundColor = (dark
      ? NSColor(srgbRed: 31.0 / 255.0, green: 31.0 / 255.0, blue: 34.0 / 255.0, alpha: 1)
      : NSColor(srgbRed: 247.0 / 255.0, green: 247.0 / 255.0, blue: 248.0 / 255.0, alpha: 1)).cgColor
    let secondary = increasedContrast ? NSColor.labelColor : NSColor.secondaryLabelColor
    searchIconView.contentTintColor = secondary
    searchField.textColor = .labelColor
    searchField.placeholderAttributedString = NSAttributedString(
      string: "Find in page...",
      attributes: [.foregroundColor: secondary]
    )
    countLabel.textColor = secondary
    previousButton.dark = dark
    nextButton.dark = dark
    closeButton.dark = dark
  }

  private func emit(_ action: RadiusNativeFindInPageAction) {
    onEvent?(action, searchField.stringValue)
  }

  @objc private func previousPressed() { emit(.previous) }
  @objc private func nextPressed() { emit(.next) }
  @objc private func closePressed() { onEvent?(.close, nil) }
}

@MainActor
final class RadiusNativeFindInPageSession {
  let sessionId: String

  private weak var sourceView: NSView?
  private weak var sourceWindow: NSWindow?
  private let onEvent: (RadiusNativeFindInPageEvent) -> Void
  private var panel: RadiusNativeFindInPagePanel?
  private var content: RadiusNativeFindInPageView?
  private var closing = false

  init(
    sessionId: String,
    request: RadiusNativeFindInPageRequest,
    sourceView: NSView,
    onEvent: @escaping (RadiusNativeFindInPageEvent) -> Void
  ) {
    self.sessionId = sessionId
    self.request = request
    self.sourceView = sourceView
    self.sourceWindow = sourceView.window
    self.onEvent = onEvent
  }

  private var request: RadiusNativeFindInPageRequest

  func present() -> Bool {
    guard let sourceView, let sourceWindow, sourceView.window === sourceWindow else {
      return false
    }
    let finalFrame = panelFrame(sourceView: sourceView, viewportRect: request.viewportRect.cgRect)
    guard !finalFrame.isEmpty else { return false }
    let initialFrame = scaledFrame(finalFrame, scale: 0.96)
    let panel = RadiusNativeFindInPagePanel(
      contentRect: initialFrame,
      styleMask: .borderless,
      backing: .buffered,
      defer: false
    )
    panel.isReleasedWhenClosed = false
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.alphaValue = 0
    panel.level = NSWindow.Level(rawValue: sourceWindow.level.rawValue + 1)
    panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
    panel.appearance = NSAppearance(named: request.appearance == .dark ? .darkAqua : .aqua)

    let content = RadiusNativeFindInPageView(request: request)
    content.appearance = panel.appearance
    content.onEvent = { [weak self] action, value in
      guard let self else { return }
      self.onEvent(RadiusNativeFindInPageEvent(
        sessionId: self.sessionId,
        action: action,
        value: value
      ))
    }
    panel.contentView = content
    self.panel = panel
    self.content = content

    sourceWindow.addChildWindow(panel, ordered: .above)
    panel.makeKeyAndOrderFront(nil)
    if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      panel.alphaValue = 1
      panel.setFrame(finalFrame, display: true)
    } else {
      NSAnimationContext.runAnimationGroup { context in
        context.duration = 0.16
        context.timingFunction = CAMediaTimingFunction(name: .easeOut)
        panel.animator().alphaValue = 1
        panel.animator().setFrame(finalFrame, display: true)
      }
    }
    panel.makeFirstResponder(content.searchField)
    return true
  }

  func update(_ update: RadiusNativeFindInPageUpdate) -> Bool {
    guard !closing, let panel, let content else { return false }
    if let viewportRect = update.viewportRect?.cgRect, let sourceView {
      panel.setFrame(
        panelFrame(sourceView: sourceView, viewportRect: viewportRect),
        display: true,
        animate: false
      )
    }
    content.update(
      value: update.value,
      matchCount: update.matchCount,
      activeMatchOrdinal: update.activeMatchOrdinal
    )
    return true
  }

  @discardableResult
  func dismiss(animated: Bool = true) -> Bool {
    guard !closing, let panel else { return false }
    closing = true
    if panel.isKeyWindow, let sourceWindow, sourceWindow.isVisible, NSApp.isActive {
      sourceWindow.makeKey()
    }
    let finish = { [weak self, weak panel] in
      guard let self else { return }
      if let panel {
        self.sourceWindow?.removeChildWindow(panel)
        panel.orderOut(nil)
      }
      self.panel = nil
      self.content = nil
    }
    guard animated, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else {
      finish()
      return true
    }
    let exitFrame = scaledFrame(panel.frame, scale: 0.96)
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0.12
      context.timingFunction = CAMediaTimingFunction(name: .easeIn)
      panel.animator().alphaValue = 0
      panel.animator().setFrame(exitFrame, display: true)
    } completionHandler: {
      finish()
    }
    return true
  }

  private func panelFrame(sourceView: NSView, viewportRect: CGRect) -> CGRect {
    let localFrame = RadiusNativeFindInPagePresentation.panelFrame(in: viewportRect)
    let windowFrame = sourceView.convert(localFrame, to: nil)
    return sourceView.window?.convertToScreen(windowFrame) ?? .zero
  }

  private func scaledFrame(_ frame: CGRect, scale: CGFloat) -> CGRect {
    let widthDelta = frame.width * (1 - scale)
    let heightDelta = frame.height * (1 - scale)
    return frame.insetBy(dx: widthDelta / 2, dy: heightDelta / 2)
  }
}
