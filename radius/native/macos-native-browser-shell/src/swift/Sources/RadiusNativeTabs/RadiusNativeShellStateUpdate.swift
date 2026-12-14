import Foundation

/// A wire update is either a complete recovery snapshot or a revision-fenced
/// delta. Retained fields are reused without JSON encoding/decoding.
struct RadiusNativeShellStateUpdate: Decodable {
  let state: RadiusNativeBrowserShellState

  private static let previousKey = CodingUserInfoKey(rawValue: "radius.previousShellState")!
  private struct Key: CodingKey {
    let stringValue: String
    var intValue: Int? { nil }
    init(_ value: String) { stringValue = value }
    init?(stringValue: String) { self.init(stringValue) }
    init?(intValue: Int) { return nil }
  }
  private struct Row: Decodable {
    let index: Int
    let tab: RadiusNativeTab
  }
  enum Invalid: Error { case envelope, revision, fields, rows }

  static func decode(_ data: Data, previous: RadiusNativeBrowserShellState) throws -> RadiusNativeBrowserShellState {
    let decoder = JSONDecoder()
    decoder.userInfo[previousKey] = previous
    return try decoder.decode(Self.self, from: data).state
  }

  init(from decoder: Decoder) throws {
    let envelope = try decoder.container(keyedBy: Key.self)
    guard envelope.contains(Key("updateType")) else {
      state = try RadiusNativeBrowserShellState(from: decoder)
      return
    }
    guard try envelope.decode(String.self, forKey: Key("updateType")) == "tab-delta-v1",
      let previous = decoder.userInfo[Self.previousKey] as? RadiusNativeBrowserShellState,
      try envelope.decode(Int.self, forKey: Key("protocolVersion")) == previous.protocolVersion,
      previous.protocolVersion == RadiusNativeShellProtocol.version,
      try envelope.decode(String.self, forKey: Key("shellId")) == previous.shellId,
      Set(envelope.allKeys.map(\.stringValue)).isSubset(of: [
        "updateType", "protocolVersion", "shellId", "previousRevision", "fields", "order", "tabs",
      ])
    else { throw Invalid.envelope }
    guard try envelope.decode(Int.self, forKey: Key("previousRevision")) == previous.revision
    else { throw Invalid.revision }
    let fields = try envelope.nestedContainer(keyedBy: Key.self, forKey: Key("fields"))
    let defaults = RadiusNativeBrowserShellState(shellId: previous.shellId)
    var consumed = Set<String>()
    func field<T: Decodable>(_ name: String, _ path: KeyPath<RadiusNativeBrowserShellState, T>) throws -> T {
      consumed.insert(name)
      guard fields.contains(Key(name)) else { return previous[keyPath: path] }
      return try fields.decodeIfPresent(T.self, forKey: Key(name)) ?? defaults[keyPath: path]
    }
    let revision = try fields.decode(Int.self, forKey: Key("revision"))
    consumed.insert("revision")
    let nativeRevision = try field("nativeRevision", \.nativeRevision)
    let nativeLayoutRevision = try field("nativeLayoutRevision", \.nativeLayoutRevision)
    guard revision > previous.revision, nativeRevision >= previous.nativeRevision,
      nativeLayoutRevision >= previous.nativeLayoutRevision else { throw Invalid.revision }

    let rows = try envelope.decode([Row].self, forKey: Key("tabs"))
    let order = try envelope.decodeIfPresent([Int].self, forKey: Key("order"))
    var indexes = Set<Int>()
    for row in rows {
      guard row.index >= 0, row.index < (order?.count ?? previous.tabs.count),
        indexes.insert(row.index).inserted,
        row.tab.tabId == (order?[row.index] ?? previous.tabs[row.index].tabId)
      else { throw Invalid.rows }
    }
    let tabs: [RadiusNativeTab]
    if let order {
      guard Set(order).count == order.count else { throw Invalid.rows }
      var retained = [Int: RadiusNativeTab]()
      for tab in previous.tabs {
        guard retained.updateValue(tab, forKey: tab.tabId) == nil else { throw Invalid.rows }
      }
      let changed = Dictionary(uniqueKeysWithValues: rows.map { ($0.index, $0.tab) })
      tabs = try order.enumerated().map { index, id in
        guard let tab = changed[index] ?? retained[id] else { throw Invalid.rows }
        return tab
      }
    } else {
      var updated = previous.tabs
      for row in rows { updated[row.index] = row.tab }
      tabs = updated
    }
    let next = try RadiusNativeBrowserShellState(
      protocolVersion: previous.protocolVersion,
      revision: revision,
      nativeRevision: nativeRevision,
      nativeLayoutRevision: nativeLayoutRevision,
      shellId: previous.shellId,
      profileName: field("profileName", \.profileName),
      spaces: fields.contains(Key("spaces"))
        ? RadiusNativeSpace.normalized(field("spaces", \.spaces)) : previous.spaces,
      spaceSwipeHaptics: field("spaceSwipeHaptics", \.spaceSwipeHaptics),
      stackSplitTabFavicons: field("stackSplitTabFavicons", \.stackSplitTabFavicons),
      spaceCreation: field("spaceCreation", \.spaceCreation),
      spaceLook: field("spaceLook", \.spaceLook),
      accentColor: field("accentColor", \.accentColor),
      dark: field("dark", \.dark),
      privateWindow: field("privateWindow", \.privateWindow),
      pagePopup: field("pagePopup", \.pagePopup),
      chatTextColor: field("chatTextColor", \.chatTextColor),
      sidebarCollapsed: field("sidebarCollapsed", \.sidebarCollapsed),
      activeTabId: field("activeTabId", \.activeTabId),
      sidebarWidth: field("sidebarWidth", \.sidebarWidth),
      sidebarMinimumWidth: field("sidebarMinimumWidth", \.sidebarMinimumWidth),
      contentFullscreen: field("contentFullscreen", \.contentFullscreen),
      contentFullscreenWebContentsId: field("contentFullscreenWebContentsId", \.contentFullscreenWebContentsId),
      browserContentHidden: field("browserContentHidden", \.browserContentHidden),
      singlePaneLayout: field("singlePaneLayout", \.singlePaneLayout),
      splitPaneToolbars: field("splitPaneToolbars", \.splitPaneToolbars),
      addressBarPresentation: field("addressBarPresentation", \.addressBarPresentation),
      nativeSplitControlEnabled: field("nativeSplitControlEnabled", \.nativeSplitControlEnabled),
      projectsCollapsed: field("projectsCollapsed", \.projectsCollapsed),
      downloadsPresentation: field("downloadsPresentation", \.downloadsPresentation),
      updatePresentation: field("updatePresentation", \.updatePresentation),
      bookmarkBar: field("bookmarkBar", \.bookmarkBar),
      tabs: tabs,
      tabGroups: field("tabGroups", \.tabGroups),
      tabSections: field("tabSections", \.tabSections),
      splitLayout: field("splitLayout", \.splitLayout)
    )
    guard Set(fields.allKeys.map(\.stringValue)).isSubset(of: consumed)
    else { throw Invalid.fields }
    state = next
  }
}
