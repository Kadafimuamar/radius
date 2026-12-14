import { installPageWindowDrag } from './page-window-drag'
import { installYouTubePipAdSkip } from './youtube-pip-ad-skip'
import { PAGE_WINDOW_DRAG_CHANNEL } from '../shared/window/contracts'

declare const hostBridge: {
  send: (channel: string, payload?: unknown) => void
  activateElement?: (element: HTMLElement) => boolean
}

installPageWindowDrag(window, point => hostBridge.send(PAGE_WINDOW_DRAG_CHANNEL, point))
const activateElement = hostBridge.activateElement
installYouTubePipAdSkip(window, typeof activateElement === 'function'
  ? element => activateElement.call(hostBridge, element)
  : undefined)

function normalizeKey(key: string): string | null {
  if (!key || key === 'Dead' || key === 'Unidentified') return null
  if (/^F\d{1,2}$/i.test(key)) return key.toUpperCase()
  switch (key) {
    case 'Escape':
      return 'Esc'
    case 'ArrowUp':
      return 'Up'
    case 'ArrowDown':
      return 'Down'
    case 'ArrowLeft':
      return 'Left'
    case 'ArrowRight':
      return 'Right'
    case ' ':
      return 'Space'
    case '+':
      return 'Plus'
    default:
      return key.length === 1 ? key.toUpperCase() : key
  }
}

function isShortcutShaped(event: KeyboardEvent, key: string): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey) return true
  if (/^F\d{1,2}$/.test(key)) return true
  return ['Esc', 'Up', 'Down', 'Left', 'Right', 'Home', 'End', 'PageUp', 'PageDown'].includes(key)
}

function acceleratorFromEvent(event: KeyboardEvent): string | null {
  if (event.isComposing) return null
  const key = normalizeKey(event.key)
  if (!key || !isShortcutShaped(event, key)) return null
  const parts: string[] = []
  if (event.ctrlKey) parts.push('Control')
  if (event.altKey) parts.push('Alt')
  if (event.shiftKey) parts.push('Shift')
  if (event.metaKey) parts.push('Command')
  parts.push(key)
  return parts.join('+')
}

function isBrowserOwnedInternalPage(): boolean {
  return location.protocol === 'chrome:' ||
    location.protocol === 'devtools:'
}

document.addEventListener('keydown', (event) => {
  // Radius pages are hosted in ContentViews and still need the host's
  // website-first fallback path (for example, Cmd+F opening Radius Find).
  // Keep Chromium and DevTools pages isolated from application shortcuts.
  if (isBrowserOwnedInternalPage()) return
  // A page can dispatch a synthetic KeyboardEvent (e.g. Cmd+W) without a user
  // gesture. Harness input arrives through CDP and stays trusted.
  if (!event.isTrusted) return
  const accelerator = acceleratorFromEvent(event)
  if (!accelerator) return
  window.setTimeout(() => {
    hostBridge.send('browser-shell:keybinding-event', {
      accelerator,
      defaultPrevented: event.defaultPrevented,
    })
  }, 0)
}, true)
