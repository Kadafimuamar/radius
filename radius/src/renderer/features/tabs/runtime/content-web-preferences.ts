export const RADIUS_CONTENT_WEB_PREFERENCES = 'plugins=yes'

// Pre-paint background for every content tab: the fork plumbs
// `backgroundColor` from the webPreferences feature string into each new
// render frame, so the instant between native attachment and first paint shows
// the pane background instead of Chromium's default white.
export const RADIUS_CONTENT_PANE_BACKGROUND_LIGHT = '#FCFCFB'
export const RADIUS_CONTENT_PANE_BACKGROUND_DARK = '#0F0F0F'

function isCssHexColor(value: string): boolean {
  return /^#[\da-f]{3}(?:[\da-f]{3})?$/i.test(value)
}

export function radiusContentPaneBackgroundColor(): string {
  try {
    const root = document.documentElement
    const paneBg = window.getComputedStyle(root).getPropertyValue('--pane-bg-solid').trim()
    if (isCssHexColor(paneBg)) return paneBg
    const dark = root.dataset.theme === 'dark' || root.classList.contains('dark')
    return dark ? RADIUS_CONTENT_PANE_BACKGROUND_DARK : RADIUS_CONTENT_PANE_BACKGROUND_LIGHT
  } catch {
    return RADIUS_CONTENT_PANE_BACKGROUND_LIGHT
  }
}

/** Theme-correct content feature string resolved at surface creation time. */
export function radiusContentWebPreferences(): string {
  return `${RADIUS_CONTENT_WEB_PREFERENCES},backgroundColor=${radiusContentPaneBackgroundColor()}`
}
