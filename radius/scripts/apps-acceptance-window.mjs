// Test-only presentation preparation; use native ownership, never window order.
export function acceptanceWindowBounds(display) {
  if (!display || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(display[key]))
    || display.width < 1360 || display.height < 920) throw new Error('Acceptance display is too small or invalid')
  return { x: display.x + 40, y: display.y + 40, width: 1280, height: 840 }
}

// Serialized into the owned main inspector. Keep this function self-contained.
export function showAcceptanceWindow(BrowserWindow, ownerId, bounds, display) {
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const validRect = value => value && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(value[key]))
    && value.width > 0 && value.height > 0 && Number.isFinite(value.x + value.width) && Number.isFinite(value.y + value.height)
  check(validRect(bounds) && validRect(display), 'Invalid acceptance bounds')
  check(bounds.x >= display.x && bounds.y >= display.y
    && bounds.x + bounds.width <= display.x + display.width
    && bounds.y + bounds.height <= display.y + display.height, 'Window would escape the leased display')
  const owner = BrowserWindow.fromId(ownerId)
  check(owner && !owner.isDestroyed(), 'Logical window unavailable')
  const presentation = owner.getBrowserViewportPresentation()
  check(presentation.ownerWindowId === ownerId && presentation.active === true
    && presentation.activeSourceWindowId === ownerId, 'Logical window is not the active presentation source')
  check(Number.isInteger(presentation.hostWindowId) && presentation.hostWindowId > 0, 'Invalid native presentation host')
  const host = BrowserWindow.fromId(presentation.hostWindowId)
  check(host && !host.isDestroyed(), 'Native presentation host unavailable')
  if (host !== owner) check(presentation.mainRendererHosted === true && presentation.mainRendererInHost === true,
    'Logical renderer is not attached to its native presentation host')
  check(BrowserWindow.getAllWindows().every(window => !window.isVisible()), 'A window was visible before containment verification')
  host.setFocusable(false)
  host.setBounds(bounds)
  const observed = host.getBounds()
  check(['x', 'y', 'width', 'height'].every(key => observed[key] === bounds[key]), 'Window bounds rejected')
  check(!host.isFocusable() && !host.isFocused(), 'Presentation host could take focus')
  host.showInactive()
  check(host.isVisible() && !host.isFocused(), 'Presentation host did not show without focus')
  check(BrowserWindow.getAllWindows().every(window => window === host || !window.isVisible()), 'An unexpected window became visible')
  return { ownerWindowId: ownerId, hostWindowId: host.id, ownerVisible: owner.isVisible(),
    bounds: observed, visible: host.isVisible(), focused: host.isFocused(), presentation }
}
