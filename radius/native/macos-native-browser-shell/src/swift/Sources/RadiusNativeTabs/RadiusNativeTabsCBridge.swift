import AppKit
import Darwin
import Foundation

public typealias RadiusNativeTabsIntentCallback =
  @convention(c) (
    UnsafePointer<CChar>?,
    UnsafeMutableRawPointer?
  ) -> Void

public typealias RadiusNativeTabsGeometryCallback =
  @convention(c) (
    UnsafePointer<CChar>?,
    UnsafeMutableRawPointer?
  ) -> Void

public typealias RadiusNativeOmniboxCallback =
  @convention(c) (
    UnsafePointer<CChar>?,
    UnsafeMutableRawPointer?
  ) -> Void

public typealias RadiusNativeTabHoverCardCallback =
  @convention(c) (
    UnsafePointer<CChar>?,
    UnsafeMutableRawPointer?
  ) -> Void

private func onMain<T>(_ operation: @MainActor @escaping () -> T) -> T {
  if Thread.isMainThread {
    return MainActor.assumeIsolated(operation)
  }
  return DispatchQueue.main.sync {
    MainActor.assumeIsolated(operation)
  }
}

private func decodeState(_ json: UnsafePointer<CChar>?) -> RadiusNativeBrowserShellState? {
  guard let json else { return nil }
  let value = String(cString: json)
  guard let data = value.data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativeBrowserShellState.self, from: data)
}

private func nativeSidebarPreferenceStore() -> RadiusNativeSidebarPreferenceStore {
  guard let suiteName = ProcessInfo.processInfo.environment[
    "RADIUS_NATIVE_SIDEBAR_PREFERENCES_SUITE"
  ], !suiteName.isEmpty, let defaults = UserDefaults(suiteName: suiteName)
  else { return .standard }
  return RadiusNativeSidebarPreferenceStore(defaults: defaults)
}

private func decodeCommandResult(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativeShellCommandResult? {
  guard let json else { return nil }
  let value = String(cString: json)
  guard let data = value.data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativeShellCommandResult.self, from: data)
}

private func decodeTearOutTargetEvent(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativeTearOutTargetEvent? {
  guard let json, let data = String(cString: json).data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativeTearOutTargetEvent.self, from: data)
}

private func decodeOmniboxShowRequest(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativeOmniboxShowRequest? {
  guard let json, let data = String(cString: json).data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativeOmniboxShowRequest.self, from: data)
}

private func decodeOmniboxUpdateRequest(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativeOmniboxUpdateRequest? {
  guard let json, let data = String(cString: json).data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativeOmniboxUpdateRequest.self, from: data)
}

private func decodeBookmarkPopoverRequest(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativeBookmarkPopoverRequest? {
  guard let json, let data = String(cString: json).data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativeBookmarkPopoverRequest.self, from: data)
}

private func decodeSiteMenuRequest(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativeSiteMenuRequest? {
  guard let json, let data = String(cString: json).data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativeSiteMenuRequest.self, from: data)
}

private func decodePermissionPopoverRequest(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativePermissionPopoverRequest? {
  guard let json, let data = String(cString: json).data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativePermissionPopoverRequest.self, from: data)
}

private func decodeFindInPageRequest(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativeFindInPageRequest? {
  guard let json, let data = String(cString: json).data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativeFindInPageRequest.self, from: data)
}

private func decodeFindInPageUpdate(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativeFindInPageUpdate? {
  guard let json, let data = String(cString: json).data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativeFindInPageUpdate.self, from: data)
}

private func decodeDownloadsSnapshot(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativeDownloadsSnapshot? {
  guard let json, let data = String(cString: json).data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativeDownloadsSnapshot.self, from: data)
}

private func decodePasswordSavePromptRequest(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativePasswordSavePromptRequest? {
  guard let json, let data = String(cString: json).data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativePasswordSavePromptRequest.self, from: data)
}

private func decodeChooserDialogRequest(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativeChooserDialogRequest? {
  guard let json, let data = String(cString: json).data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativeChooserDialogRequest.self, from: data)
}

private func decodeAddProjectDialogRequest(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativeAddProjectDialogRequest? {
  guard let json, let data = String(cString: json).data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativeAddProjectDialogRequest.self, from: data)
}

private func decodeTabHoverCardRequest(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativeTabHoverCardRequest? {
  guard let json, let data = String(cString: json).data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativeTabHoverCardRequest.self, from: data)
}

private func decodeTabHoverCardUpdate(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativeTabHoverCardUpdate? {
  guard let json, let data = String(cString: json).data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativeTabHoverCardUpdate.self, from: data)
}

private func decodeProfileMenuRequest(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativeProfileMenuRequest? {
  guard let json, let data = String(cString: json).data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativeProfileMenuRequest.self, from: data)
}

private func decodeTabSearchRequest(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativeTabSearchRequest? {
  guard let json, let data = String(cString: json).data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativeTabSearchRequest.self, from: data)
}

private func decodeContextMenuRequest(
  _ json: UnsafePointer<CChar>?
) -> RadiusNativeContextMenuRequest? {
  guard let json, let data = String(cString: json).data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(RadiusNativeContextMenuRequest.self, from: data)
}

private func copyNativePayload<T: Encodable>(_ payload: T) -> UnsafeMutablePointer<CChar>? {
  guard let data = try? JSONEncoder().encode(payload),
    let json = String(data: data, encoding: .utf8)
  else { return nil }
  return strdup(json)
}

private func emitNativePayload<T: Encodable>(
  _ payload: T,
  callback: RadiusNativeOmniboxCallback,
  context: UnsafeMutableRawPointer?
) {
  guard let data = try? JSONEncoder().encode(payload),
    let json = String(data: data, encoding: .utf8)
  else { return }
  json.withCString { callback($0, context) }
}

private func emitNativeString(
  _ value: String,
  callback: RadiusNativeOmniboxCallback,
  context: UnsafeMutableRawPointer?
) {
  value.withCString { callback($0, context) }
}

@_cdecl("RadiusNativeTabsCreate")
public func radiusNativeTabsCreate(
  _ sourceViewPointer: UnsafeMutableRawPointer?,
  _ stateJSON: UnsafePointer<CChar>?,
  _ callback: RadiusNativeTabsIntentCallback?,
  _ callbackContext: UnsafeMutableRawPointer?,
  _ geometryCallback: RadiusNativeTabsGeometryCallback?,
  _ geometryCallbackContext: UnsafeMutableRawPointer?
) -> UnsafeMutableRawPointer? {
  radiusNativeTabsCreateWithModelOwner(sourceViewPointer, sourceViewPointer,
    stateJSON, callback, callbackContext, geometryCallback, geometryCallbackContext)
}

@_cdecl("RadiusNativeTabsCreateWithModelOwner")
public func radiusNativeTabsCreateWithModelOwner(
  _ sourceViewPointer: UnsafeMutableRawPointer?,
  _ modelSourceViewPointer: UnsafeMutableRawPointer?,
  _ stateJSON: UnsafePointer<CChar>?,
  _ callback: RadiusNativeTabsIntentCallback?,
  _ callbackContext: UnsafeMutableRawPointer?,
  _ geometryCallback: RadiusNativeTabsGeometryCallback?,
  _ geometryCallbackContext: UnsafeMutableRawPointer?
) -> UnsafeMutableRawPointer? {
  guard let sourceViewPointer,
    let modelSourceViewPointer,
    let state = decodeState(stateJSON),
    let callback,
    let geometryCallback
  else {
    return nil
  }
  return onMain {
    let sourceView = Unmanaged<NSView>.fromOpaque(sourceViewPointer).takeUnretainedValue()
    let modelSourceView = Unmanaged<NSView>.fromOpaque(modelSourceViewPointer).takeUnretainedValue()
    let controller = RadiusNativeBrowserShellController(
      sourceView: sourceView,
      modelSourceView: modelSourceView,
      state: state,
      intentHandler: { payload in
        guard JSONSerialization.isValidJSONObject(payload),
          let data = try? JSONSerialization.data(withJSONObject: payload),
          let json = String(data: data, encoding: .utf8)
        else {
          return
        }
        json.withCString { callback($0, callbackContext) }
      },
      geometryHandler: { geometry in
        guard let data = try? JSONEncoder().encode(geometry),
          let json = String(data: data, encoding: .utf8)
        else {
          return
        }
        json.withCString { geometryCallback($0, geometryCallbackContext) }
      },
      sidebarPreferenceStore: nativeSidebarPreferenceStore()
    )
    controller.onPanePreviewRequest = { operation, tabID in
      let payload: [String: Any] = ["action": "pane-drag-preview", "operationId": operation, "tabId": tabID]
      guard let data = try? JSONSerialization.data(withJSONObject: payload),
        let json = String(data: data, encoding: .utf8) else { return }
      json.withCString { callback($0, callbackContext) }
    }
    guard controller.attach() else { return nil }
    return Unmanaged.passRetained(controller).toOpaque()
  }
}

@_cdecl("RadiusNativeTabsUpdatePanePreview")
public func radiusNativeTabsUpdatePanePreview(_ pointer: UnsafeMutableRawPointer?,
  _ operation: UnsafePointer<CChar>?, _ dataURI: UnsafePointer<CChar>?) -> Bool {
  guard let pointer, let operation else { return false }
  let operationID = String(cString: operation)
  let image = dataURI.map { String(cString: $0) }
  return onMain {
    Unmanaged<RadiusNativeBrowserShellController>.fromOpaque(pointer).takeUnretainedValue()
      .updatePanePreview(operation: operationID, dataURI: image)
  }
}

@_cdecl("RadiusNativeTabsSetPaneColorCaptureAllowed")
public func radiusNativeTabsSetPaneColorCaptureAllowed(_ pointer: UnsafeMutableRawPointer?, _ allowed: Bool) -> Bool {
  guard let pointer else { return false }
  return onMain {
    Unmanaged<RadiusNativeBrowserShellController>.fromOpaque(pointer).takeUnretainedValue()
      .setPaneColorCaptureAllowed(allowed)
  }
}

@_cdecl("RadiusNativeTabsUpdateV2")
public func radiusNativeTabsUpdate(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ stateJSON: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer, let stateJSON,
    let data = String(cString: stateJSON).data(using: .utf8) else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.update(wireData: data)
  }
}

@_cdecl("RadiusNativeTabsUpdateAppUpdate")
public func radiusNativeTabsUpdateAppUpdate(
  _ controllerPointer: UnsafeMutableRawPointer?, _ presentationJSON: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer, let presentationJSON,
    let data = String(cString: presentationJSON).data(using: .utf8),
    let presentation = try? JSONDecoder().decode(RadiusNativeAppUpdatePresentation.self, from: data)
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>.fromOpaque(controllerPointer).takeUnretainedValue()
    controller.updateAppUpdate(presentation)
    return true
  }
}

@_cdecl("RadiusNativeTabsUpdateTearOutTarget")
public func radiusNativeTabsUpdateTearOutTarget(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ eventJSON: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer,
    let event = decodeTearOutTargetEvent(eventJSON)
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.updateTearOutTarget(event)
  }
}

@_cdecl("RadiusNativeTabsCopyTearOutSource")
public func radiusNativeTabsCopyTearOutSource(
  _ controllerPointer: UnsafeMutableRawPointer?, _ operationID: UnsafePointer<CChar>?,
  _ tabID: Int64, _ action: UnsafePointer<CChar>?, _ returnFromRectJSON: UnsafePointer<CChar>?
) -> UnsafeMutablePointer<CChar>? {
  guard let controllerPointer, let operationID, let action, let tabID = Int(exactly: tabID) else { return nil }
  let operation = String(cString: operationID), phase = String(cString: action)
  var returnFromRect: CGRect?
  if let json = returnFromRectJSON, let data = String(cString: json).data(using: .utf8),
    let value = try? JSONSerialization.jsonObject(with: data) as? [String: Double],
    let x = value["x"], let y = value["y"], let width = value["width"], let height = value["height"],
    [x, y, width, height].allSatisfy(\.isFinite), width > 0, height > 0 {
    returnFromRect = CGRect(x: x, y: y, width: width, height: height)
  }

  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>.fromOpaque(controllerPointer).takeUnretainedValue()
    guard let value = controller.tearOutSource(operationID: operation, tabID: tabID, action: phase, returnFromRect: returnFromRect),
      let data = try? JSONSerialization.data(withJSONObject: value),
      let json = String(data: data, encoding: .utf8) else { return nil }
    return strdup(json)
  }
}

@_cdecl("RadiusNativeTabsOpenTabSearch")
public func radiusNativeTabsOpenTabSearch(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ allowCollapsedSidebarReveal: Bool
) -> Bool {
  guard let controllerPointer else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.openTabSearchFromShortcut(
      allowCollapsedSidebarReveal: allowCollapsedSidebarReveal
    )
  }
}

@_cdecl("RadiusNativeTabsRequestSidebarToggle")
public func radiusNativeTabsRequestSidebarToggle(
  _ controllerPointer: UnsafeMutableRawPointer?
) -> Bool {
  guard let controllerPointer else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.requestSidebarToggleFromShortcut()
  }
}

@_cdecl("RadiusNativeTabsTransitionSpace")
public func radiusNativeTabsTransitionSpace(
  _ sourcePointer: UnsafeMutableRawPointer?,
  _ targetPointer: UnsafeMutableRawPointer?,
  _ direction: Int32
) -> Bool {
  guard let sourcePointer, let targetPointer else { return false }
  return onMain {
    let source = Unmanaged<RadiusNativeBrowserShellController>.fromOpaque(sourcePointer).takeUnretainedValue()
    let target = Unmanaged<RadiusNativeBrowserShellController>.fromOpaque(targetPointer).takeUnretainedValue()
    return target.transitionSpace(from: source, direction: Int(direction))
  }
}

@_cdecl("RadiusNativeTabsFocusAgentControls")
public func radiusNativeTabsFocusAgentControls(_ pointer: UnsafeMutableRawPointer?, _ tabID: Int64) -> Bool {
  guard let pointer else { return false }
  return onMain {
    Unmanaged<RadiusNativeBrowserShellController>.fromOpaque(pointer).takeUnretainedValue()
      .focusAgentControls(tabID: Int(tabID))
  }
}

@_cdecl("RadiusNativeTabsRequestSplitMenu")
public func radiusNativeTabsRequestSplitMenu(
  _ controllerPointer: UnsafeMutableRawPointer?
) -> Bool {
  guard let controllerPointer else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.requestSplitMenuFromShortcut()
  }
}

@_cdecl("RadiusNativeTabsSetSpacePresented")
public func radiusNativeTabsSetSpacePresented(_ pointer: UnsafeMutableRawPointer?, _ presented: Bool) -> Bool {
  guard let pointer else { return false }
  return onMain {
    Unmanaged<RadiusNativeBrowserShellController>.fromOpaque(pointer).takeUnretainedValue()
      .setSpacePresented(presented)
  }
}

@_cdecl("RadiusNativeTabsEnableViewportPresentation")
public func radiusNativeTabsEnableViewportPresentation(_ pointer: UnsafeMutableRawPointer?, _ enabled: Bool) -> Bool {
  guard let pointer else { return false }
  return onMain {
    Unmanaged<RadiusNativeBrowserShellController>.fromOpaque(pointer).takeUnretainedValue()
      .setViewportPresentationEnabled(enabled)
  }
}

@_cdecl("RadiusNativeTabsAcknowledgeViewportPresentation")
public func radiusNativeTabsAcknowledgeViewportPresentation(
  _ pointer: UnsafeMutableRawPointer?, _ sequence: Int64, _ tabID: Int32
) -> Bool {
  guard let pointer, sequence >= 0, tabID > 0 else { return false }
  return onMain {
    Unmanaged<RadiusNativeBrowserShellController>.fromOpaque(pointer).takeUnretainedValue()
      .acknowledgeViewportPresentation(sequence: Int(sequence), tabID: Int(tabID))
  }
}

@_cdecl("RadiusNativeTabsRehost")
public func radiusNativeTabsRehost(_ pointer: UnsafeMutableRawPointer?, _ viewPointer: UnsafeMutableRawPointer?) -> Bool {
  guard let pointer, let viewPointer else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>.fromOpaque(pointer).takeUnretainedValue()
    let view = Unmanaged<NSView>.fromOpaque(viewPointer).takeUnretainedValue()
    return controller.rehost(to: view)
  }
}

@_cdecl("RadiusNativeTabsPresentSpace")
public func radiusNativeTabsPresentSpace(_ sourcePointer: UnsafeMutableRawPointer?,
  _ targetPointer: UnsafeMutableRawPointer?, _ direction: Int32) -> Bool {
  guard let sourcePointer, let targetPointer, direction == -1 || direction == 1 else { return false }
  return onMain {
    let source = Unmanaged<RadiusNativeBrowserShellController>.fromOpaque(sourcePointer).takeUnretainedValue()
    let target = Unmanaged<RadiusNativeBrowserShellController>.fromOpaque(targetPointer).takeUnretainedValue()
    return target.presentSpace(from: source, direction: Int(direction))
  }
}

@_cdecl("RadiusNativeTabsPerformTabDragForTest")
public func radiusNativeTabsPerformTabDragForTest(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ sourceTabId: Int64,
  _ targetTabId: Int64,
  _ targetPosition: UnsafePointer<CChar>?,
  _ durationMilliseconds: Double,
  _ sampleCount: Int32
) -> Bool {
  guard let controllerPointer, let targetPosition else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.debugPerformTabDrag(
      sourceTabId: Int(sourceTabId),
      targetTabId: Int(targetTabId),
      targetPosition: String(cString: targetPosition),
      durationMilliseconds: durationMilliseconds,
      sampleCount: Int(sampleCount)
    )
  }
}

@_cdecl("RadiusNativeTabsPerformTabKeyPressForTest")
public func radiusNativeTabsPerformTabKeyPressForTest(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ tabId: Int64,
  _ key: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer, let key else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.debugPerformTabKeyPress(
      tabId: Int(tabId),
      key: String(cString: key)
    )
  }
}

@_cdecl("RadiusNativeTabsPerformSplitResizeForTest")
public func radiusNativeTabsPerformSplitResizeForTest(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ splitId: UnsafePointer<CChar>?,
  _ beforeIndex: Int32,
  _ delta: Double
) -> Bool {
  guard let controllerPointer, let splitId else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.debugPerformSplitResize(
      splitId: String(cString: splitId),
      beforeIndex: Int(beforeIndex),
      delta: CGFloat(delta)
    )
  }
}

@_cdecl("RadiusNativeTabsPerformSplitPaneNavigationForTest")
public func radiusNativeTabsPerformSplitPaneNavigationForTest(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ tabId: Int64,
  _ action: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer, let action else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.debugPerformSplitPaneNavigation(
      tabId: Int(tabId),
      action: String(cString: action)
    )
  }
}

@_cdecl("RadiusNativeTabsPerformSplitPaneOmniboxActivationForTest")
public func radiusNativeTabsPerformSplitPaneOmniboxActivationForTest(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ tabId: Int64
) -> Bool {
  guard let controllerPointer else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.debugPerformSplitPaneOmniboxActivation(tabId: Int(tabId))
  }
}

@_cdecl("RadiusNativeTabsIsSplitPaneOmniboxActivationVisibleForTest")
public func radiusNativeTabsIsSplitPaneOmniboxActivationVisibleForTest(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ tabId: Int64
) -> Bool {
  guard let controllerPointer else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.debugSplitPaneOmniboxIsHidden(tabId: Int(tabId)) == false
  }
}

@_cdecl("RadiusNativeTabsPerformSplitPaneCloseSplitForTest")
public func radiusNativeTabsPerformSplitPaneCloseSplitForTest(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ tabId: Int64
) -> Bool {
  guard let controllerPointer else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.debugPerformSplitPaneCloseSplit(tabId: Int(tabId))
  }
}

@_cdecl("RadiusNativeTabsAcknowledgeCommand")
public func radiusNativeTabsAcknowledgeCommand(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ commandResultJSON: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer,
    let commandResult = decodeCommandResult(commandResultJSON)
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.acknowledge(commandResult: commandResult)
  }
}

@_cdecl("RadiusNativeTabsShowOmnibox")
public func radiusNativeTabsShowOmnibox(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ requestJSON: UnsafePointer<CChar>?,
  _ resolveCallback: RadiusNativeOmniboxCallback?,
  _ resolveContext: UnsafeMutableRawPointer?,
  _ inputCallback: RadiusNativeOmniboxCallback?,
  _ inputContext: UnsafeMutableRawPointer?
) -> Bool {
  guard let controllerPointer,
    let request = decodeOmniboxShowRequest(requestJSON),
    let resolveCallback,
    let inputCallback
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.showOmnibox(
      request: request,
      inputHandler: {
        emitNativePayload($0, callback: inputCallback, context: inputContext)
      },
      resolveHandler: {
        emitNativePayload($0, callback: resolveCallback, context: resolveContext)
      }
    )
  }
}

@_cdecl("RadiusNativeTabsUpdateOmnibox")
public func radiusNativeTabsUpdateOmnibox(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ updateJSON: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer,
    let update = decodeOmniboxUpdateRequest(updateJSON)
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.updateOmnibox(update)
  }
}

@_cdecl("RadiusNativeTabsHideOmnibox")
public func radiusNativeTabsHideOmnibox(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer, let promptId else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.hideOmnibox(promptId: String(cString: promptId))
  }
}

@_cdecl("RadiusNativeTabsCopyPerformanceTraceForTest")
public func radiusNativeTabsCopyPerformanceTraceForTest(
  _ controllerPointer: UnsafeMutableRawPointer?
) -> UnsafeMutablePointer<CChar>? {
  guard let controllerPointer else { return nil }
  let snapshot = onMain {
    Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer).takeUnretainedValue().performanceTrace.snapshot()
  }
  guard let data = try? JSONEncoder().encode(snapshot),
    let json = String(data: data, encoding: .utf8)
  else { return nil }
  return json.withCString { strdup($0) }
}

@_cdecl("RadiusNativeTabsCopyPinnedFaviconDiagnosticsForTest")
public func radiusNativeTabsCopyPinnedFaviconDiagnosticsForTest(
  _ controllerPointer: UnsafeMutableRawPointer?
) -> UnsafeMutablePointer<CChar>? {
  guard let controllerPointer else { return nil }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    guard let data = try? JSONEncoder().encode(controller.pinnedFaviconDiagnosticsForTest()),
      let json = String(data: data, encoding: .utf8)
    else { return nil }
    return json.withCString { strdup($0) }
  }
}

@_cdecl("RadiusNativeTabsCopyOmniboxDiagnosticsForTest")
public func radiusNativeTabsCopyOmniboxDiagnosticsForTest(
  _ controllerPointer: UnsafeMutableRawPointer?
) -> UnsafeMutablePointer<CChar>? {
  guard let controllerPointer else { return nil }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    guard let data = try? JSONEncoder().encode(controller.omniboxDiagnosticsForTest()),
      let json = String(data: data, encoding: .utf8)
    else { return nil }
    return json.withCString { strdup($0) }
  }
}

@_cdecl("RadiusNativeTabsReplaceOmniboxTextForTest")
public func radiusNativeTabsReplaceOmniboxTextForTest(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?,
  _ value: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer, let promptId, let value else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.replaceOmniboxTextForTest(
      promptId: String(cString: promptId),
      value: String(cString: value)
    )
  }
}

@_cdecl("RadiusNativeTabsShowBookmarkPopover")
public func radiusNativeTabsShowBookmarkPopover(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?,
  _ requestJSON: UnsafePointer<CChar>?,
  _ resolveCallback: RadiusNativeTabsIntentCallback?,
  _ resolveContext: UnsafeMutableRawPointer?
) -> Bool {
  guard let controllerPointer,
    let promptId,
    let request = decodeBookmarkPopoverRequest(requestJSON),
    let resolveCallback
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.showBookmarkPopover(
      promptId: String(cString: promptId),
      request: request
    ) {
      emitNativePayload($0, callback: resolveCallback, context: resolveContext)
    }
  }
}

@_cdecl("RadiusNativeTabsHideBookmarkPopover")
public func radiusNativeTabsHideBookmarkPopover(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer, let promptId else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.hideBookmarkPopover(promptId: String(cString: promptId))
  }
}

@_cdecl("RadiusNativeTabsShowSiteMenu")
public func radiusNativeTabsShowSiteMenu(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ requestJSON: UnsafePointer<CChar>?
) -> UnsafeMutablePointer<CChar>? {
  guard let controllerPointer,
    let request = decodeSiteMenuRequest(requestJSON)
  else { return nil }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    guard let response = controller.showSiteMenu(request: request) else { return nil }
    return copyNativePayload(response)
  }
}

@_cdecl("RadiusNativeTabsShowPermissionPopover")
public func radiusNativeTabsShowPermissionPopover(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?,
  _ requestJSON: UnsafePointer<CChar>?,
  _ resolveCallback: RadiusNativeTabsIntentCallback?,
  _ resolveContext: UnsafeMutableRawPointer?
) -> Bool {
  guard let controllerPointer,
    let promptId,
    let request = decodePermissionPopoverRequest(requestJSON),
    let resolveCallback
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.showPermissionPopover(
      promptId: String(cString: promptId),
      request: request
    ) {
      emitNativeString(
        $0.rawValue,
        callback: resolveCallback,
        context: resolveContext
      )
    }
  }
}

@_cdecl("RadiusNativeTabsHidePermissionPopover")
public func radiusNativeTabsHidePermissionPopover(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer, let promptId else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.hidePermissionPopover(promptId: String(cString: promptId))
  }
}

@_cdecl("RadiusNativeTabsShowFindInPage")
public func radiusNativeTabsShowFindInPage(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ sessionId: UnsafePointer<CChar>?,
  _ requestJSON: UnsafePointer<CChar>?,
  _ eventCallback: RadiusNativeTabsIntentCallback?,
  _ eventContext: UnsafeMutableRawPointer?
) -> Bool {
  guard let controllerPointer,
    let sessionId,
    let request = decodeFindInPageRequest(requestJSON),
    let eventCallback
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.showFindInPage(
      sessionId: String(cString: sessionId),
      request: request
    ) {
      emitNativePayload($0, callback: eventCallback, context: eventContext)
    }
  }
}

@_cdecl("RadiusNativeTabsUpdateFindInPage")
public func radiusNativeTabsUpdateFindInPage(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ sessionId: UnsafePointer<CChar>?,
  _ updateJSON: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer,
    let sessionId,
    let update = decodeFindInPageUpdate(updateJSON)
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.updateFindInPage(
      sessionId: String(cString: sessionId),
      update: update
    )
  }
}

@_cdecl("RadiusNativeTabsHideFindInPage")
public func radiusNativeTabsHideFindInPage(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ sessionId: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer, let sessionId else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.hideFindInPage(sessionId: String(cString: sessionId))
  }
}

@_cdecl("RadiusNativeTabsShowDownloadsPopover")
public func radiusNativeTabsShowDownloadsPopover(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ snapshotJSON: UnsafePointer<CChar>?,
  _ actionCallback: RadiusNativeTabsIntentCallback?,
  _ actionContext: UnsafeMutableRawPointer?
) -> Bool {
  guard let controllerPointer,
    let snapshot = decodeDownloadsSnapshot(snapshotJSON),
    let actionCallback
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.showDownloadsPopover(snapshot: snapshot) {
      emitNativePayload($0, callback: actionCallback, context: actionContext)
    }
  }
}

@_cdecl("RadiusNativeTabsUpdateDownloadsPopover")
public func radiusNativeTabsUpdateDownloadsPopover(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ snapshotJSON: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer,
    let snapshot = decodeDownloadsSnapshot(snapshotJSON)
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.updateDownloadsPopover(snapshot: snapshot)
  }
}

@_cdecl("RadiusNativeTabsHideDownloadsPopover")
public func radiusNativeTabsHideDownloadsPopover(
  _ controllerPointer: UnsafeMutableRawPointer?
) -> Bool {
  guard let controllerPointer else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.hideDownloadsPopover()
  }
}

@_cdecl("RadiusNativeTabsIsDownloadsPopoverVisible")
public func radiusNativeTabsIsDownloadsPopoverVisible(
  _ controllerPointer: UnsafeMutableRawPointer?
) -> Bool {
  guard let controllerPointer else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.isDownloadsPopoverVisible
  }
}

@_cdecl("RadiusNativeTabsShowPasswordSavePrompt")
public func radiusNativeTabsShowPasswordSavePrompt(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?,
  _ requestJSON: UnsafePointer<CChar>?,
  _ resolveCallback: RadiusNativeTabsIntentCallback?,
  _ resolveContext: UnsafeMutableRawPointer?
) -> Bool {
  guard let controllerPointer,
    let promptId,
    let request = decodePasswordSavePromptRequest(requestJSON),
    let resolveCallback
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.showPasswordSavePrompt(
      promptId: String(cString: promptId),
      request: request
    ) { decision in
      decision.rawValue.withCString { value in
        resolveCallback(value, resolveContext)
      }
    }
  }
}

@_cdecl("RadiusNativeTabsHidePasswordSavePrompt")
public func radiusNativeTabsHidePasswordSavePrompt(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer, let promptId else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.hidePasswordSavePrompt(promptId: String(cString: promptId))
  }
}

@_cdecl("RadiusNativeTabsShowChooserDialog")
public func radiusNativeTabsShowChooserDialog(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?,
  _ requestJSON: UnsafePointer<CChar>?,
  _ resolveCallback: RadiusNativeTabsIntentCallback?,
  _ resolveContext: UnsafeMutableRawPointer?
) -> Bool {
  guard let controllerPointer,
    let promptId,
    let request = decodeChooserDialogRequest(requestJSON),
    let resolveCallback
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.showChooserDialog(
      promptId: String(cString: promptId),
      request: request
    ) { response in
      emitNativePayload(response, callback: resolveCallback, context: resolveContext)
    }
  }
}

@_cdecl("RadiusNativeTabsUpdateChooserDialog")
public func radiusNativeTabsUpdateChooserDialog(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?,
  _ requestJSON: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer,
    let promptId,
    let request = decodeChooserDialogRequest(requestJSON)
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.updateChooserDialog(
      promptId: String(cString: promptId),
      request: request
    )
  }
}

@_cdecl("RadiusNativeTabsHideChooserDialog")
public func radiusNativeTabsHideChooserDialog(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer, let promptId else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.hideChooserDialog(promptId: String(cString: promptId))
  }
}

@_cdecl("RadiusNativeTabsShowAddProjectDialog")
public func radiusNativeTabsShowAddProjectDialog(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?,
  _ requestJSON: UnsafePointer<CChar>?,
  _ eventCallback: RadiusNativeTabsIntentCallback?,
  _ eventContext: UnsafeMutableRawPointer?
) -> Bool {
  guard let controllerPointer,
    let promptId,
    let request = decodeAddProjectDialogRequest(requestJSON),
    let eventCallback
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.showAddProjectDialog(
      promptId: String(cString: promptId),
      request: request
    ) { event in
      emitNativePayload(event, callback: eventCallback, context: eventContext)
    }
  }
}

@_cdecl("RadiusNativeTabsUpdateAddProjectDialog")
public func radiusNativeTabsUpdateAddProjectDialog(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?,
  _ requestJSON: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer,
    let promptId,
    let request = decodeAddProjectDialogRequest(requestJSON)
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.updateAddProjectDialog(
      promptId: String(cString: promptId),
      request: request
    )
  }
}

@_cdecl("RadiusNativeTabsHideAddProjectDialog")
public func radiusNativeTabsHideAddProjectDialog(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer, let promptId else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.hideAddProjectDialog(promptId: String(cString: promptId))
  }
}

@_cdecl("RadiusNativeTabsShowHoverCard")
public func radiusNativeTabsShowHoverCard(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?,
  _ requestJSON: UnsafePointer<CChar>?,
  _ eventCallback: RadiusNativeTabHoverCardCallback?,
  _ eventContext: UnsafeMutableRawPointer?
) -> Bool {
  guard let controllerPointer,
    let promptId,
    let request = decodeTabHoverCardRequest(requestJSON),
    let eventCallback
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.showTabHoverCard(
      promptId: String(cString: promptId),
      request: request
    ) {
      emitNativePayload($0, callback: eventCallback, context: eventContext)
    }
  }
}

@_cdecl("RadiusNativeTabsShowProfileMenu")
public func radiusNativeTabsShowProfileMenu(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ requestJSON: UnsafePointer<CChar>?
) -> UnsafeMutablePointer<CChar>? {
  guard let controllerPointer,
    let request = decodeProfileMenuRequest(requestJSON)
  else { return nil }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    guard let response = controller.showProfileMenu(request: request) else { return nil }
    return copyNativePayload(response)
  }
}

@_cdecl("RadiusNativeTabsShowTabSearch")
public func radiusNativeTabsShowTabSearch(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?,
  _ requestJSON: UnsafePointer<CChar>?,
  _ resolveCallback: RadiusNativeTabsIntentCallback?,
  _ resolveContext: UnsafeMutableRawPointer?,
  _ previewCallback: RadiusNativeTabsIntentCallback?,
  _ previewContext: UnsafeMutableRawPointer?
) -> Bool {
  guard let controllerPointer,
    let promptId,
    let request = decodeTabSearchRequest(requestJSON),
    let resolveCallback,
    let previewCallback
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.showTabSearchMenu(
      promptId: String(cString: promptId),
      request: request,
      previewHandler: {
        emitNativePayload($0, callback: previewCallback, context: previewContext)
      },
      resolveHandler: {
        emitNativePayload($0, callback: resolveCallback, context: resolveContext)
      }
    )
  }
}

@_cdecl("RadiusNativeTabsShowContextMenu")
public func radiusNativeTabsShowContextMenu(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ requestJSON: UnsafePointer<CChar>?
) -> UnsafeMutablePointer<CChar>? {
  guard let controllerPointer,
    let request = decodeContextMenuRequest(requestJSON)
  else { return nil }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    guard let response = controller.showContextMenu(request: request) else { return nil }
    return copyNativePayload(response)
  }
}

@_cdecl("RadiusNativeTabsHideTabSearch")
public func radiusNativeTabsHideTabSearch(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer, let promptId else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.hideTabSearchMenu(promptId: String(cString: promptId))
  }
}

@_cdecl("RadiusNativeTabsUpdateHoverCard")
public func radiusNativeTabsUpdateHoverCard(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?,
  _ updateJSON: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer,
    let promptId,
    let update = decodeTabHoverCardUpdate(updateJSON)
  else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.updateTabHoverCard(
      promptId: String(cString: promptId),
      update: update
    )
  }
}

@_cdecl("RadiusNativeTabsHideHoverCard")
public func radiusNativeTabsHideHoverCard(
  _ controllerPointer: UnsafeMutableRawPointer?,
  _ promptId: UnsafePointer<CChar>?
) -> Bool {
  guard let controllerPointer, let promptId else { return false }
  return onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeUnretainedValue()
    return controller.hideTabHoverCard(promptId: String(cString: promptId))
  }
}

@_cdecl("RadiusNativeTabsDestroy")
public func radiusNativeTabsDestroy(_ controllerPointer: UnsafeMutableRawPointer?) {
  guard let controllerPointer else { return }
  onMain {
    let controller = Unmanaged<RadiusNativeBrowserShellController>
      .fromOpaque(controllerPointer)
      .takeRetainedValue()
    controller.detach()
  }
}
