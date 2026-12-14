import type { BrowserWindowCommand, BrowserWindowModel } from '@shared/browser-runtime/window-session'
import { resolvePinnedTabCloseShortcutTarget } from '@shared/tabs/pinned-tab-close-shortcut'

interface NativeCloseShortcutWindow {
  getActiveBrowserTabId(): number | null
  getBrowserTab(id: number): { id: number; pinned: boolean } | null
}

/** Radius's pinned-tab shortcut policy, with native ownership and selection.
 * Ordinary close needs one tab, not a delayed projection or an all-tab scan. */
export function resolveNativeCloseShortcut(window: NativeCloseShortcutWindow,
  synchronize: () => BrowserWindowModel): BrowserWindowCommand | null {
  const id = window.getActiveBrowserTabId()
  if (id === null) return null
  if (!Number.isSafeInteger(id) || id <= 0 || id > 0x7fff_ffff) throw Error('Invalid native active tab identity')
  const tab = window.getBrowserTab(id)
  if (!tab) return null
  if (tab.id !== id || typeof tab.pinned !== 'boolean') throw Error('Invalid native close shortcut context')
  if (!tab.pinned) return { type: 'close', tabId: id }
  // Only the pinned product policy needs order and split membership. Flush
  // queued observations, and fail closed if reentrant work changed the owner.
  const model = synchronize()
  if (model.activeTabId !== id) return null
  const active = model.states.find(tab => tab.id === id)
  if (!active || !model.ids.includes(id)) return null
  if (typeof active.pinned !== 'boolean') throw Error('Invalid native pinned shortcut context')
  const pinned = new Set(model.states.filter(tab => tab.pinned).map(tab => tab.id))
  const target = resolvePinnedTabCloseShortcutTarget({ tabId: id, pinned: active.pinned },
    model.ids.map(tabId => ({ tabId, pinned: pinned.has(tabId) })), model.layout)
  return target === null ? null : target === undefined ? { type: 'close', tabId: id }
    : { type: 'select', target: { kind: 'tab', tabId: target }, expectedRevision: model.revision }
}
