import AppKit
import QuartzCore
import RadiusPaneKit
import RadiusBrowserBridge

/// Only insertion into the currently displayed layout animates. Restoration,
/// activation, removal, resize and divider tracking never acquire this lease.
struct RadiusNativePaneInsertionLayout: Equatable {
  struct Pane: Equatable {
    let tabID: Int32
    let frame: CGRect
    let viewport: CGRect
    var nativeCanvas = false
    var headerHeight: CGFloat { max(0, viewport.minY - frame.minY) }
    var viewportInsets: NSEdgeInsets {
      .init(top: headerHeight, left: viewport.minX - frame.minX,
        bottom: frame.maxY - viewport.maxY, right: frame.maxX - viewport.maxX)
    }
    // Match the viewport owner's shared-edge quantization, not rounded sizes.
    var nativeViewportSize: CGSize {
      .init(width: viewport.maxX.rounded() - viewport.minX.rounded(),
        height: viewport.maxY.rounded() - viewport.minY.rounded())
    }
  }
  let bounds: CGRect
  let revision: UInt64
  let panes: [String: Pane]
  func inserts(into previous: Self) -> Bool {
    bounds == previous.bounds && revision > previous.revision &&
      !previous.panes.isEmpty && panes.count > previous.panes.count && panes.count <= 16 &&
      Set(previous.panes.keys).isSubset(of: Set(panes.keys)) &&
      previous.panes.allSatisfy { panes[$0.key]?.tabID == $0.value.tabID }
  }
}

@MainActor final class RadiusNativePaneInsertionPresenter {
  private weak var root: NSView?
  private weak var source: NSView?
  private let now: () -> TimeInterval
  private let reducedMotion: @MainActor () -> Bool
  private let open: @MainActor (NSView) throws -> NativeBrowserClient
  private let isPresented: @MainActor (NSView) -> Bool
  private var previous: RadiusNativePaneInsertionLayout?
  private var target: RadiusNativePaneInsertionLayout?
  private var client: NativeBrowserClient?
  private var lease: NativeBrowserPaneTransition?
  private var motion = PaneMotion()
  private var insets: [String: NSEdgeInsets] = [:]
  private var fromInsets: [String: NSEdgeInsets] = [:]
  private var chrome: [String: NativeBrowserPaneChrome] = [:]
  private var canvases: [String: CGImage] = [:]
  private var startTime: TimeInterval = 0
  private var motionStartTime: TimeInterval = 0
  private var stopLink: (() -> Void)?
  private var readiness: Timer?
  private var deadline: TimeInterval = 0
  private var monitor: Any?
  private var observers: [NSObjectProtocol] = []
  private var configuring = false
  private var completing = false
  private var awaitingInitialPresentation = false
  private(set) var coveringChrome = false
  private(set) var startedCount = 0
  private(set) var finishedCount = 0
  private(set) var failureCount = 0
  private(set) var motionFrameCount = 0
  private(set) var firstTransitionWidths: [Double] = []
  private(set) var lastFailure: String?
  var onPresentation: ((Bool) -> Void)?
  var onPrepareHandoff: (() -> Void)?
  var canFinish: (() -> Bool)?
  var makeChrome: ((String, RadiusNativePaneInsertionLayout.Pane) -> NativeBrowserPaneChrome?)?
  var makeCanvas: ((RadiusNativePaneInsertionLayout.Pane) -> CGImage?)?
  var active: Bool { lease != nil }
  static let enabled = false
  static var supported: Bool {
    if #available(macOS 14, *) { return NativeBrowserClient.supportsPaneTransition }
    return false
  }
  init(root: NSView, source: NSView,
    now: @escaping () -> TimeInterval = CACurrentMediaTime,
    reducedMotion: @escaping @MainActor () -> Bool = { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion },
    open: @escaping @MainActor (NSView) throws -> NativeBrowserClient = {
      try NativeBrowserClient(nativeContentView: Unmanaged.passUnretained($0).toOpaque())
    },
    isPresented: @escaping @MainActor (NSView) -> Bool = {
      $0.window?.isVisible == true && !$0.isHiddenOrHasHiddenAncestor
    }) {
    self.root = root; self.source = source; self.now = now
    self.reducedMotion = reducedMotion; self.open = open
    self.isPresented = isPresented
  }
  deinit {
    MainActor.assumeIsolated {
      stopLink?(); readiness?.invalidate()
      if let monitor { NSEvent.removeMonitor(monitor) }
      for observer in observers { NotificationCenter.default.removeObserver(observer); NSWorkspace.shared.notificationCenter.removeObserver(observer) }
      lease?.cancel(); try? client?.close()
    }
  }

  func configure(_ next: RadiusNativePaneInsertionLayout?, enabled: Bool) {
    guard !configuring else { return }
    configuring = true
    defer { configuring = false }
    let before = previous
    previous = next
    guard enabled, !reducedMotion(),
      let root, root.window != nil, isPresented(root), let next else {
      cancel(); return
    }
    if let target, target.panes == next.panes && target.bounds == next.bounds && target.revision == next.revision { return }
    guard let before, next.inserts(into: before), let source else { cancel(); return }
    do {
      let now = now()
      let motionTime = motionStartTime + (awaitingInitialPresentation ? 0 : max(0, now - startTime))
      if active { _ = sample(at: now) }
      fromInsets = active ? insets : before.panes.mapValues(\.viewportInsets)
      let nextChrome = try Dictionary(uniqueKeysWithValues: next.panes.map { id, pane in
        guard let value = makeChrome?(id, pane) else { throw PaneLayoutError.invalidGeometry }
        return (id, value)
      })
      chrome = nextChrome
      for (id, pane) in next.panes where pane.nativeCanvas && canvases[id] == nil {
        guard let image = makeCanvas?(before.panes[id] ?? pane) else { throw PaneLayoutError.invalidGeometry }
        canvases[id] = image
      }
      if !active {
        motion = PaneMotion()
        motion.retarget(to: before.panes.mapValues(\.frame), at: motionTime, reducedMotion: true)
      }
      target = next; startTime = now; motionStartTime = motionTime
      awaitingInitialPresentation = false
      motion.retarget(to: next.panes.mapValues(\.frame), at: motionTime,
        duration: RadiusNativeMotionConfiguration.interactionDurationMilliseconds / 1_000)
      if client == nil { client = try open(source) }
      guard let client else { throw PaneLayoutError.invalidGeometry }
      let snapshot = try client.readSnapshot()
      guard snapshot.layoutRevision == next.revision else { throw PaneLayoutError.staleRevision }
      let frames = sample(at: now)
      if let lease { try lease.retarget(frames, expecting: snapshot) }
      else { lease = try NativeBrowserPaneTransition(client: client, frames: frames, expecting: snapshot) }
      startedCount += 1
      completing = false; readiness?.invalidate(); readiness = nil
      deadline = 0
      coveringChrome = true
      onPresentation?(true)
      installCancellation()
      if #available(macOS 14, *), stopLink == nil {
        let tick = RadiusPaneInsertionTick(self)
        let link = root.displayLink(target: tick, selector: #selector(RadiusPaneInsertionTick.tick(_:)))
        link.add(to: .main, forMode: .common)
        stopLink = { link.invalidate() }
      }
      // Snapshotting and installing native chrome can be expensive on a cold
      // path. They are preparation, not elapsed visible animation time.
      startTime = self.now()
      awaitingInitialPresentation = try lease?.isReady(frames) != true
      deadline = awaitingInitialPresentation ? startTime + 2 : 0
    } catch { fail("acquire: \(error)") }
  }

  private func sample(at now: TimeInterval) -> [NativeBrowserPaneTransitionFrame] {
    guard let target else { return [] }
    let duration = RadiusNativeMotionConfiguration.interactionDurationMilliseconds / 1_000
    let elapsed = awaitingInitialPresentation ? 0 : max(0, now - startTime)
    let t = min(1, elapsed / duration)
    let p = CGFloat(1 - pow(1 - t, 3))
    let poses = motion.sample(at: motionStartTime + elapsed)
    return target.panes.keys.sorted().compactMap { id in
      guard let pane = target.panes[id], let pose = poses[id], let c = chrome[id] else { return nil }
      let to = pane.viewportInsets, from = fromInsets[id] ?? to
      func interpolate(_ a: CGFloat, _ b: CGFloat) -> CGFloat { a + (b - a) * p }
      let inset = NSEdgeInsets(top: interpolate(from.top, to.top), left: interpolate(from.left, to.left),
        bottom: interpolate(from.bottom, to.bottom), right: interpolate(from.right, to.right))
      insets[id] = inset
      let header = min(max(0, pose.frame.height - 1), inset.top)
      let viewport = CGRect(x: pose.frame.minX + inset.left, y: pose.frame.minY + header,
        width: max(1, pose.frame.width - inset.left - inset.right),
        height: max(1, pose.frame.height - header - inset.bottom))
      let appearance = NativeBrowserPaneChrome(titleImage: c.titleImage, imageScale: c.imageScale,
        headerHeight: header, cornerRadius: c.cornerRadius, borderWidth: 0,
        backgroundARGB: c.backgroundARGB, borderARGB: 0)
      let actions = RadiusNativeSplitTitleHeaderGeometry.layout(in:
        CGRect(x: 0, y: 0, width: pane.frame.width, height: pane.headerHeight))
      return .init(pane: .init(tabID: pane.tabID, frame: viewport, chrome: appearance),
        opacity: pose.opacity, contentSize: pane.nativeViewportSize, nativeContentImage: canvases[id],
        trailingActionsWidth: min(pane.nativeViewportSize.width, max(0, pane.frame.width - actions.sideways.minX)))
    }
  }

  func tick() {
    guard let root, root.window != nil, isPresented(root),
      !reducedMotion(), let lease else { cancel(); return }
    do {
      if awaitingInitialPresentation {
        guard now() < deadline else { fail("initial presentation timeout"); return }
        guard try lease.isReady(sample(at: startTime)) else { return }
        awaitingInitialPresentation = false
        startTime = now(); deadline = 0
      }
      let frames = sample(at: now())
      if startedCount == 1, firstTransitionWidths.count < 32, let first = frames.first {
        firstTransitionWidths.append(first.pane.frame.width)
      }
      if motion.isAnimating { motionFrameCount += 1 }
      try lease.update(frames)
      if !motion.isAnimating {
        stopLink?(); stopLink = nil
        if deadline == 0 { deadline = now() + 2 } // Frame readiness bound, not animation timing.
        finish()
        if active, readiness == nil {
          readiness = Timer.scheduledTimer(withTimeInterval: 1.0 / 60, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.finish() }
          }
        }
      }
    } catch { fail("sample: \(error)") }
  }
  private func finish() {
    guard let lease else { return }
    guard let root, isPresented(root), !reducedMotion() else { cancel(); return }
    guard now() < deadline else { fail("handoff timeout; geometry ready: \(canFinish?() != false); prepared: \(completing)"); return }
    guard canFinish?() != false else { return }
    if !completing {
      completing = true
      onPrepareHandoff?() // Publish accepted chrome beneath retained pixels.
    }
    do {
      let frames = sample(at: now())
      try lease.update(frames) // Adopt a late, correctly-sized first surface once.
      if try lease.finish(frames) { finishedCount += 1; cancel() }
    } catch { fail("handoff: \(error)") }
  }
  private func fail(_ reason: String) {
    lastFailure = reason; failureCount += 1; cancel()
  }
  func cancel() {
    let ownedChrome = coveringChrome
    stopLink?(); stopLink = nil; readiness?.invalidate(); readiness = nil
    lease?.cancel(); lease = nil
    try? client?.close(); client = nil
    target = nil; chrome.removeAll(); insets.removeAll(); fromInsets.removeAll()
    canvases.removeAll()
    motion.settle(); coveringChrome = false; completing = false
    awaitingInitialPresentation = false
    deadline = 0
    if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil }
    for observer in observers { NotificationCenter.default.removeObserver(observer); NSWorkspace.shared.notificationCenter.removeObserver(observer) }
    observers.removeAll()
    if ownedChrome { onPresentation?(false) }
  }
  private func installCancellation() {
    guard monitor == nil, let window = root?.window else { return }
    // End presentation before dispatching a click; never route input through
    // a moving retained rectangle onto a different final guest coordinate.
    monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .scrollWheel, .keyDown]) { [weak self] event in
      if event.window === self?.root?.window && (event.type != .keyDown || event.keyCode == 53) { self?.cancel() }
      return event
    }
    for name in [NSWindow.willCloseNotification, NSWindow.willMiniaturizeNotification, NSWindow.didResizeNotification, NSWindow.didResignKeyNotification] {
      observers.append(NotificationCenter.default.addObserver(forName: name, object: window, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.cancel() }
      })
    }
    observers.append(NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification,
      object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion { self?.cancel() } }
      })
  }
}

@available(macOS 14, *)
@MainActor private final class RadiusPaneInsertionTick: NSObject {
  weak var presenter: RadiusNativePaneInsertionPresenter?
  init(_ presenter: RadiusNativePaneInsertionPresenter) { self.presenter = presenter }
  @objc func tick(_ link: CADisplayLink) { presenter?.tick() }
}
