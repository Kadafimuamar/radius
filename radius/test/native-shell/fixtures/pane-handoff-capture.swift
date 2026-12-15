import AppKit
import ScreenCaptureKit
import CoreMedia
import CoreVideo
import Darwin

func timeFields(_ time: CMTime) -> [String: Any] {
  ["value": String(time.value), "timescale": time.timescale,
   "flags": time.flags.rawValue, "epoch": String(time.epoch)]
}

// Bracket the independent reads rather than inventing an exact continuous/
// absolute offset. A sleep or clock discontinuity must stay visible in raw data.
struct HostClockSample {
  let before: UInt64
  let continuous: UInt64
  let hostTime: CMTime
  let after: UInt64

  static func now() -> HostClockSample {
    let before = mach_absolute_time()
    let continuous = mach_continuous_time()
    let hostTime = CMClockGetTime(CMClockGetHostTimeClock())
    return HostClockSample(before: before, continuous: continuous, hostTime: hostTime, after: mach_absolute_time())
  }

  var fields: [String: Any] {
    ["absoluteBeforeMachTicks": String(before), "absoluteAfterMachTicks": String(after),
     "continuousMachTicks": String(continuous), "hostTime": timeFields(hostTime)]
  }
}

struct FrameTiming {
  let displayTicks: UInt64?
  let callbackTicks: UInt64
  let presentationTime: CMTime
  var callbackClock: HostClockSample? = nil
  var fixtureColorCounts: [Int] = [0, 0]

  static func fixtureColor(blue: UInt8, green: UInt8, red: UInt8) -> Int? {
    if red > 190 && green < 80 && blue < 80 { return 0 }
    if blue > 190 && green < 80 && red < 80 { return 1 }
    return nil
  }

  static func qualifies(_ frames: [FrameTiming]) -> Bool {
    guard !frames.isEmpty else { return false }
    var previous: UInt64 = 0
    for frame in frames {
      guard let displayed = frame.displayTicks, displayed > 0,
            displayed >= previous, displayed <= frame.callbackTicks else { return false }
      previous = displayed
    }
    return true
  }
}

// Test-only recorder: exact owned windows, fixed non-main lease, no cursor.
@available(macOS 15.0, *)
final class Recording: NSObject, SCRecordingOutputDelegate, SCStreamOutput, @unchecked Sendable {
  let lock = NSLock()
  var started = false, finished = false
  var error: Error?
  var times: [Double] = [], hashes = Set<UInt64>(), blackFrames = 0
  var frameTimings: [FrameTiming] = []
  func recordingOutputDidStartRecording(_ output: SCRecordingOutput) { lock.lock(); started = true; lock.unlock() }
  func recordingOutputDidFinishRecording(_ output: SCRecordingOutput) { lock.lock(); finished = true; lock.unlock() }
  func recordingOutput(_ output: SCRecordingOutput, didFailWithError error: Error) { lock.lock(); self.error = error; finished = true; lock.unlock() }
  func stream(_ stream: SCStream, didOutputSampleBuffer buffer: CMSampleBuffer, of type: SCStreamOutputType) {
    // Keep callback entry before the extra diagnostic reads. Moving it later
    // could hide a callback-future display timestamp behind recorder overhead.
    let callbackClock = HostClockSample.now()
    guard type == .screen, buffer.isValid, let pixels = buffer.imageBuffer else { return }
    guard let attachments = CMSampleBufferGetSampleAttachmentsArray(buffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
          let rawStatus = attachments.first?[.status] as? Int, SCFrameStatus(rawValue: rawStatus) == .complete else { return }
    // Apple's SCStream.h defines displayTime as WindowServer display time in
    // mach_absolute_time ticks. Never use callback arrival as presentation time.
    var timing = FrameTiming(displayTicks: attachments.first?[.displayTime] as? UInt64,
      callbackTicks: callbackClock.before, presentationTime: CMSampleBufferGetPresentationTimeStamp(buffer),
      callbackClock: callbackClock)
    CVPixelBufferLockBaseAddress(pixels, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(pixels, .readOnly) }
    guard let address = CVPixelBufferGetBaseAddress(pixels) else { return }
    let bytes = address.assumingMemoryBound(to: UInt8.self)
    let strideBytes = CVPixelBufferGetBytesPerRow(pixels), height = CVPixelBufferGetHeight(pixels), width = CVPixelBufferGetWidth(pixels)
    var hash: UInt64 = 14695981039346656037, bright = 0
    for y in stride(from: 0, to: height, by: 8) {
      for x in stride(from: 0, to: width, by: 8) {
        let i = y * strideBytes + x * 4
        for c in 0..<3 { hash = (hash ^ UInt64(bytes[i+c])) &* 1099511628211 }
        if max(bytes[i], max(bytes[i+1], bytes[i+2])) > 12 { bright += 1 }
        if let color = FrameTiming.fixtureColor(blue: bytes[i], green: bytes[i+1], red: bytes[i+2]) {
          timing.fixtureColorCounts[color] += 1
        }
      }
    }
    lock.lock(); times.append(ProcessInfo.processInfo.systemUptime); hashes.insert(hash)
    frameTimings.append(timing)
    if bright == 0 { blackFrames += 1 }
    lock.unlock()
  }
  func state() -> (Bool, Bool, Error?, [Double], Int, Int) { lock.lock(); defer { lock.unlock() }; return (started, finished, error, times, hashes.count, blackFrames) }
  func timingReport() -> [String: Any] {
    lock.lock(); let frames = frameTimings; lock.unlock()
    var timebase = mach_timebase_info_data_t()
    let status = mach_timebase_info(&timebase)
    return ["schemaVersion": 2, "clock": "mach_absolute_time", "source": "SCStreamFrameInfo.displayTime",
      "qualified": status == KERN_SUCCESS && timebase.denom > 0 && FrameTiming.qualifies(frames),
      "timebaseNumer": timebase.numer, "timebaseDenom": timebase.denom,
      "frames": frames.enumerated().map { index, frame -> [String: Any] in
        var result: [String: Any] = ["sampleIndex": index,
          "callbackMachTicks": String(frame.callbackTicks),
          "presentationTimeValue": String(frame.presentationTime.value),
          "presentationTimeScale": frame.presentationTime.timescale,
          "presentationTimeFlags": frame.presentationTime.flags.rawValue,
          "presentationTimeEpoch": String(frame.presentationTime.epoch),
          "presentationTimeValid": frame.presentationTime.isValid,
          "fixtureColorCounts": frame.fixtureColorCounts]
        result["displayMachTicks"] = frame.displayTicks.map { String($0) } ?? NSNull() as Any
        result["callbackClock"] = frame.callbackClock?.fields ?? NSNull() as Any
        return result
      },
      "scope": "Display-clock correlation only. A semantic target-frame match is still required; sparse deliveries are not frame cadence."]
  }
}

@main struct Capture {
  static func stopFailure(stopObserved: Bool) -> String? {
    stopObserved ? nil : "Capture timed out without a stop marker"
  }
  static func main() async throws {
    if CommandLine.arguments == [CommandLine.arguments[0], "--self-test-frame-serialization"] {
      guard #available(macOS 15.0, *) else { throw NSError(domain: "macOS 15 required", code: 9) }
      let recorder = Recording(), clock = HostClockSample.now()
      recorder.frameTimings = [FrameTiming(displayTicks: clock.before, callbackTicks: clock.before,
        presentationTime: CMClockMakeHostTimeFromSystemUnits(clock.before), callbackClock: clock)]
      let data = try JSONSerialization.data(withJSONObject: recorder.timingReport(), options: [.sortedKeys])
      FileHandle.standardOutput.write(data)
      FileHandle.standardOutput.write(Data("\n".utf8))
      return
    }
    let burstClockProbe = CommandLine.arguments == [CommandLine.arguments[0], "--probe-host-clocks", "burst"]
    if CommandLine.arguments == [CommandLine.arguments[0], "--probe-host-clocks"] || burstClockProbe {
      // No NSApplication, ScreenCaptureKit stream, display, permission prompt,
      // network or disk writes. This control cannot qualify WindowServer timing.
      var timebase = mach_timebase_info_data_t()
      guard mach_timebase_info(&timebase) == KERN_SUCCESS, timebase.numer > 0, timebase.denom > 0 else {
        throw NSError(domain: "Missing native timebase", code: 8)
      }
      var samples: [HostClockSample] = []
      let count = burstClockProbe ? 4096 : 256
      samples.reserveCapacity(count)
      for _ in 0..<count {
        samples.append(HostClockSample.now())
        if !burstClockProbe { usleep(1000) }
      }
      let report: [String: Any] = ["schemaVersion": 1, "clockDomain": "current-process/current-machine-boot",
        "processIdentifier": ProcessInfo.processInfo.processIdentifier,
        "timebaseNumer": timebase.numer, "timebaseDenom": timebase.denom,
        "samples": samples.map { $0.fields }, "presentationCalibration": false,
        "scope": "No-GUI local clock consistency control. Bracket widths measure these clock reads only, not full recorder overhead or input-to-frame latency."]
      let data = try JSONSerialization.data(withJSONObject: report, options: [.sortedKeys])
      FileHandle.standardOutput.write(data)
      FileHandle.standardOutput.write(Data("\n".utf8))
      return
    }
    if CommandLine.arguments == [CommandLine.arguments[0], "--self-test-frame-timing"] {
      precondition(FrameTiming.fixtureColor(blue: 30, green: 30, red: 230) == 0)
      precondition(FrameTiming.fixtureColor(blue: 230, green: 30, red: 30) == 1)
      precondition(FrameTiming.fixtureColor(blue: 255, green: 255, red: 255) == nil)
      precondition(FrameTiming.fixtureColor(blue: 0, green: 0, red: 0) == nil)
      precondition(FrameTiming.fixtureColor(blue: 128, green: 30, red: 128) == nil)
      let valid = FrameTiming(displayTicks: 10, callbackTicks: 20, presentationTime: .zero)
      precondition(!FrameTiming.qualifies([]))
      precondition(FrameTiming.qualifies([valid]))
      precondition(FrameTiming.qualifies([valid, valid]))
      precondition(!FrameTiming.qualifies([FrameTiming(displayTicks: nil, callbackTicks: 20, presentationTime: .zero)]))
      precondition(!FrameTiming.qualifies([FrameTiming(displayTicks: 0, callbackTicks: 20, presentationTime: .zero)]))
      precondition(!FrameTiming.qualifies([FrameTiming(displayTicks: 30, callbackTicks: 20, presentationTime: .zero)]))
      precondition(!FrameTiming.qualifies([valid, FrameTiming(displayTicks: 9, callbackTicks: 20, presentationTime: .zero)]))
      print("PASS: display timing rejects empty, missing, zero, future and reordered timestamps")
      return
    }
    if CommandLine.arguments == [CommandLine.arguments[0], "--self-test-timeout-policy"] {
      precondition(stopFailure(stopObserved: false) != nil)
      precondition(stopFailure(stopObserved: true) == nil)
      print("PASS: missing stop fails; observed stop permits completion")
      return
    }
    guard #available(macOS 15.0, *), CGPreflightScreenCaptureAccess(), CommandLine.arguments.count == 3 else {
      throw NSError(domain: "capture run-directory capture-directory; needs existing Screen Recording permission", code: 1)
    }
    let run = URL(fileURLWithPath: CommandLine.arguments[1]), output = URL(fileURLWithPath: CommandLine.arguments[2])
    let running = try JSONSerialization.jsonObject(with: Data(contentsOf: run.appendingPathComponent("running.json"))) as! [String: Any]
    guard let display = running["display"] as? [String: Any], let id = display["id"] as? UInt32, let pid = running["pid"] as? Int32,
          CGDisplayIsMain(id) == 0, (CGDisplayCopyDisplayMode(id)?.refreshRate ?? 0) >= 100 else { throw NSError(domain: "No leased non-main 100Hz display", code: 2) }
    let movieURL = output.appendingPathComponent("video/segment-000.mov")
    guard !FileManager.default.fileExists(atPath: movieURL.path) else { throw NSError(domain: "Refusing overwrite", code: 3) }
    try FileManager.default.createDirectory(at: movieURL.deletingLastPathComponent(), withIntermediateDirectories: true)
    var content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    guard let screen = content.displays.first(where: { $0.displayID == id }) else { throw NSError(domain: "Lease disappeared", code: 4) }
    let originalFrame = screen.frame, originalMain = CGMainDisplayID()
    var failures: [String] = [], seenWindowIDs = Set<UInt32>()
    func windows(_ content: SCShareableContent) -> [SCWindow] {
      if CGDisplayIsOnline(id) == 0 || CGDisplayIsMain(id) != 0 { failures.append("Lease offline or became main") }
      if CGMainDisplayID() != originalMain || content.displays.first(where: { $0.displayID == id })?.frame != originalFrame {
        failures.append("Display topology changed")
      }
      let owned = content.windows.filter { $0.owningApplication?.processID == pid && $0.frame.width >= 10 && $0.frame.height >= 10 }
      for window in owned {
        if !originalFrame.contains(window.frame) { failures.append("Owned window escaped lease: \(window.windowID)") }
        seenWindowIDs.insert(window.windowID)
      }
      if owned.isEmpty { failures.append("No exact owned visible window") }
      return owned
    }
    var included = windows(content)
    guard failures.isEmpty else { throw NSError(domain: failures.joined(separator: "; "), code: 5) }
    let config = SCStreamConfiguration()
    config.width = Int(screen.frame.width); config.height = Int(screen.frame.height)
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.minimumFrameInterval = CMTime(value: 1, timescale: 100); config.queueDepth = 8; config.showsCursor = false; config.capturesAudio = false
    let recording = Recording(), movie = SCRecordingOutputConfiguration()
    movie.outputURL = movieURL; movie.outputFileType = .mov; movie.videoCodecType = .h264
    let stream = SCStream(filter: SCContentFilter(display: screen, including: included), configuration: config, delegate: nil)
    try stream.addStreamOutput(recording, type: .screen, sampleHandlerQueue: .init(label: "t01-owned-window-capture"))
    try stream.addRecordingOutput(SCRecordingOutput(configuration: movie, delegate: recording))
    try await stream.startCapture()
    for _ in 0..<100 { if recording.state().0 && !recording.state().3.isEmpty { break }; try await Task.sleep(for: .milliseconds(20)) }
    guard recording.state().0 && !recording.state().3.isEmpty else { throw NSError(domain: "No complete frame", code: 6) }
    try Data("ready".utf8).write(to: output.appendingPathComponent("ready"), options: .withoutOverwriting)
    var stopObserved = false
    for _ in 0..<600 {
      if FileManager.default.fileExists(atPath: output.appendingPathComponent("stop").path) { stopObserved = true; break }
      try await Task.sleep(for: .milliseconds(100))
      content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
      let live = windows(content)
      if !failures.isEmpty { break }
      if Set(live.map { $0.windowID }) != Set(included.map { $0.windowID }) {
        included = live
        try await stream.updateContentFilter(SCContentFilter(display: screen, including: included))
      }
      if recording.state().5 > 0 { failures.append("Black complete frame"); break }
    }
    if let failure = stopFailure(stopObserved: stopObserved) { failures.append(failure) }
    try await stream.stopCapture()
    for _ in 0..<100 { if recording.state().1 { break }; try await Task.sleep(for: .milliseconds(20)) }
    let state = recording.state()
    if let error = state.2 { failures.append(String(describing: error)) }
    if !state.1 { failures.append("Recording did not finalize") }
    if state.3.isEmpty || state.4 == 0 { failures.append("No complete/unique frames") }
    if state.5 > 0 { failures.append("Black complete frame") }
    let report: [String: Any] = ["valid": failures.isEmpty, "failureReasons": Array(Set(failures)), "deliveredFrameCount": state.3.count,
      "visuallyUniqueFrameCount": state.4, "blackFrameCount": state.5, "displayID": id, "ownedPids": [pid], "ownedWindowIDs": Array(seenWindowIDs),
      "displayBounds": [originalFrame.origin.x, originalFrame.origin.y, originalFrame.width, originalFrame.height], "monotonicFrames": state.3,
      "monotonicFramesScope": "Callback delivery uptime, not display time; use frameTiming for display-clock correlation",
      "frameTiming": recording.timingReport(),
      "segments": [["path": "video/segment-000.mov", "frameCount": state.3.count]],
      "scope": "Exact owned SCWindow IDs only on fixed non-main 100Hz leased display; reject topology changes, escaped windows and black complete frames; no cursor/audio",
      "uniqueFrameMethod": "FNV RGB samples on 8px grid"]
    try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys]).write(to: output.appendingPathComponent("manifest.json"))
    if !failures.isEmpty { throw NSError(domain: failures.joined(separator: "; "), code: 7) }
  }
}
