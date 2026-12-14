import AppKit
import CoreGraphics
import Foundation

// Read-only inventory. Include online-but-not-NSScreen displays so a leaked
// virtual display cannot be mistaken for an uncontaminated login session.
var count: UInt32 = 0
guard CGGetOnlineDisplayList(0, nil, &count) == .success else { exit(1) }
var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
guard CGGetOnlineDisplayList(count, &ids, &count) == .success else { exit(1) }
let online = ids.prefix(Int(count)).map { id -> [String: Any] in
  let bounds = CGDisplayBounds(id)
  return ["displayID": id, "vendor": CGDisplayVendorNumber(id), "model": CGDisplayModelNumber(id),
    "main": CGDisplayIsMain(id) != 0, "x": bounds.origin.x, "y": bounds.origin.y,
    "width": bounds.width, "height": bounds.height]
}
let screens = NSScreen.screens.map { screen -> [String: Any] in
  let id = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as! NSNumber).uint32Value
  return ["displayID": id, "name": screen.localizedName, "isMain": CGDisplayIsMain(id) != 0,
    "frameX": screen.frame.origin.x, "frameY": screen.frame.origin.y,
    "frameWidth": screen.frame.width, "frameHeight": screen.frame.height,
    "currentRefreshHz": CGDisplayCopyDisplayMode(id)?.refreshRate ?? 0]
}
let data = try JSONSerialization.data(withJSONObject: ["online": online, "screens": screens], options: [.sortedKeys])
print(String(data: data, encoding: .utf8)!)
