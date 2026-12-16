import AppKit
import QuartzCore

/// Shared by live card paint, controls and retained drag chrome. Page color
/// never changes window appearance, focus accents or private-mode indicators.
struct RadiusNativePaneHeaderAppearance: Equatable {
  /// Internal UI owns its chrome appearance. Sampling a chat's scrolling message
  /// bubbles makes its header change color even though the page has not changed.
  static func supportsPageColor(url: String) -> Bool {
    guard let scheme = URL(string: url)?.scheme?.lowercased() else { return false }
    return ["http", "https", "file"].contains(scheme)
  }

  let argb: UInt32
  var background: NSColor {
    NSColor(srgbRed: Double((argb >> 16) & 255) / 255,
      green: Double((argb >> 8) & 255) / 255, blue: Double(argb & 255) / 255, alpha: 1)
  }
  var luminance: Double {
    func linear(_ byte: UInt32) -> Double {
      let c = Double(byte) / 255
      return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
    }
    return 0.2126 * linear((argb >> 16) & 255) + 0.7152 * linear((argb >> 8) & 255)
      + 0.0722 * linear(argb & 255)
  }
  // Choose the higher contrast, independently of app dark mode.
  var dark: Bool { (1.05 / (luminance + 0.05)) > ((luminance + 0.05) / 0.05) }
  var foreground: NSColor { dark ? .white : .black }
}

enum RadiusNativePaneHeaderMotion {
  static func fill(_ layer: CAShapeLayer, color: CGColor, animated: Bool) {
    guard layer.fillColor != color else { return }
    let previous = (layer.presentation() as? CAShapeLayer)?.fillColor ?? layer.fillColor
    layer.removeAnimation(forKey: "pane-header-color")
    CATransaction.begin(); CATransaction.setDisableActions(true)
    layer.fillColor = color
    CATransaction.commit()
    if animated, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion, let previous {
      let animation = CABasicAnimation(keyPath: "fillColor")
      animation.fromValue = previous; animation.toValue = color
      animation.duration = RadiusNativeMotionConfiguration.interactionDurationMilliseconds / 1_000
      layer.add(animation, forKey: "pane-header-color")
    }
  }
}
