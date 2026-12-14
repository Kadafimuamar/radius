import Foundation
import XCTest

@testable import RadiusNativeTabs

final class RadiusNativeShellStateUpdateTests: XCTestCase {
  private func fixture() throws -> [String: Any] {
    let url = try XCTUnwrap(Bundle.module.url(
      forResource: "native-shell-protocol-state.generated", withExtension: "json", subdirectory: "Fixtures"))
    return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
  }

  private func full(_ object: [String: Any]) throws -> RadiusNativeBrowserShellState {
    try JSONDecoder().decode(RadiusNativeBrowserShellState.self, from: JSONSerialization.data(withJSONObject: object))
  }

  private func envelope(_ previous: RadiusNativeBrowserShellState, fields: [String: Any],
    rows: [[String: Any]] = [], order: [Int]? = nil) -> [String: Any] {
    var result: [String: Any] = [
      "updateType": "tab-delta-v1", "protocolVersion": previous.protocolVersion,
      "shellId": previous.shellId, "previousRevision": previous.revision,
      "fields": fields, "tabs": rows,
    ]
    if let order { result["order"] = order }
    return result
  }

  private func apply(_ update: [String: Any], to previous: RadiusNativeBrowserShellState) throws -> RadiusNativeBrowserShellState {
    try RadiusNativeShellStateUpdate.decode(JSONSerialization.data(withJSONObject: update), previous: previous)
  }

  func testEveryFixtureFieldHasFullSnapshotParity() throws {
    let object = try fixture()
    let previous = RadiusNativeBrowserShellState(shellId: try XCTUnwrap(object["shellId"] as? String))
    var fields = object
    for key in ["tabs", "shellId", "protocolVersion"] { fields.removeValue(forKey: key) }
    let tabs = try XCTUnwrap(object["tabs"] as? [[String: Any]])
    let rows = tabs.enumerated().map { ["index": $0.offset, "tab": $0.element] as [String: Any] }
    let order = try tabs.map { try XCTUnwrap($0["tabId"] as? Int) }
    XCTAssertEqual(try apply(envelope(previous, fields: fields, rows: rows, order: order), to: previous),
      try full(object))
  }

  func testSelectionAndMetadataReuseUnchangedValues() throws {
    var object = try fixture()
    let previous = try full(object)
    var tabs = try XCTUnwrap(object["tabs"] as? [[String: Any]])
    tabs[0]["title"] = "Changed without retransmitting background rows"
    object["tabs"] = tabs
    object["revision"] = previous.revision + 1
    object["activeTabId"] = NSNull()
    let update = envelope(previous, fields: ["revision": previous.revision + 1, "activeTabId": NSNull()],
      rows: [["index": 0, "tab": tabs[0]]])
    XCTAssertEqual(try apply(update, to: previous), try full(object))
  }

  func testReorderInsertRemoveAndEmptyOrder() throws {
    let object = try fixture()
    let previous = try full(object)
    var added = try XCTUnwrap((object["tabs"] as? [[String: Any]])?.first)
    added["tabId"] = 99999
    let last = try XCTUnwrap(previous.tabs.last)
    let update = envelope(previous, fields: ["revision": previous.revision + 1],
      rows: [["index": 1, "tab": added]], order: [last.tabId, 99999])
    let next = try apply(update, to: previous)
    XCTAssertEqual(next.tabs.map(\.tabId), [last.tabId, 99999])
    XCTAssertEqual(next.tabs[0], last)
    XCTAssertEqual(try apply(envelope(next, fields: ["revision": next.revision + 1], order: []), to: next).tabs, [])
  }

  func testNullResetMatchesRemovingEachOptionalFullField() throws {
    let original = try fixture()
    let previous = try full(original)
    for field in ["chatTextColor", "spaceLook", "privateWindow", "pagePopup", "spaces",
      "spaceSwipeHaptics", "stackSplitTabFavicons", "spaceCreation"] {
      var object = original
      object.removeValue(forKey: field)
      object["revision"] = previous.revision + 1
      let update = envelope(previous, fields: ["revision": previous.revision + 1, field: NSNull()])
      XCTAssertEqual(try apply(update, to: previous), try full(object), field)
    }
  }

  func testBadCursorsAndRowsRejectWithoutChangingBase() throws {
    let object = try fixture()
    let previous = try full(object)
    let row = try XCTUnwrap((object["tabs"] as? [[String: Any]])?.first)
    let valid = envelope(previous, fields: ["revision": previous.revision + 1])
    var cases: [[String: Any]] = []
    for (key, value) in [("previousRevision", previous.revision - 1 as Any),
      ("previousRevision", previous.revision + 1 as Any), ("shellId", "foreign" as Any),
      ("protocolVersion", 999 as Any), ("updateType", "unknown" as Any)] {
      var invalid = valid; invalid[key] = value; cases.append(invalid)
    }
    cases.append(envelope(previous, fields: ["revision": previous.revision]))
    cases.append(envelope(previous, fields: ["revision": previous.revision + 1, "unknown": true]))
    cases.append(envelope(previous, fields: ["revision": previous.revision + 1, "nativeRevision": -1]))
    cases.append(envelope(previous, fields: ["revision": previous.revision + 1],
      rows: [["index": -1, "tab": row]]))
    cases.append(envelope(previous, fields: ["revision": previous.revision + 1],
      rows: [["index": 0, "tab": row], ["index": 0, "tab": row]]))
    cases.append(envelope(previous, fields: ["revision": previous.revision + 1],
      rows: [["index": previous.tabs.count, "tab": row]]))
    cases.append(envelope(previous, fields: ["revision": previous.revision + 1], order: [99999]))
    cases.append(envelope(previous, fields: ["revision": previous.revision + 1],
      order: [previous.tabs[0].tabId, previous.tabs[0].tabId]))
    for invalid in cases { XCTAssertThrowsError(try apply(invalid, to: previous)) }
    XCTAssertEqual(previous, try full(object))
    XCTAssertEqual(try apply(object, to: previous), previous, "Full snapshot recovery remains supported")
  }
}
