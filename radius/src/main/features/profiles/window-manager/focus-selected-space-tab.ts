interface SpaceFocusWindow {
  readonly id: number
  // Supplied by the companion fork; not yet declared in the pinned package.
  focusActiveBrowserTabViewport?(options: { preserveWindowActivation: true }): boolean
}

export function focusSelectedSpaceTab(window: SpaceFocusWindow): void {
  if (typeof window.focusActiveBrowserTabViewport !== 'function') {
    throw Error('Space focus requires the native active pane focus API')
  }
  // The fork owns singular active-pane resolution, visibility and holder
  // validation. No application read/serialize/resolve round trip or retry.
  window.focusActiveBrowserTabViewport({ preserveWindowActivation: true })
}
