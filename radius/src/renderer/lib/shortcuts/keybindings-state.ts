import {
  formatShortcutById,
  normalizeAcceleratorForCompare,
  type BrowserKeybindingsSnapshot,
  type BrowserShortcutId,
  type BrowserShortcutSnapshotEntry,
} from '@shared/shortcuts/contracts'

export const WEBSITE_KEYBINDING_EVENT = 'browser-shell:website-keybinding'

export type WebsiteKeybindingEventDetail = {
  accelerator: string
  defaultPrevented: boolean
}

let snapshot: BrowserKeybindingsSnapshot | null = null
let subscriptionStarted = false
let unsubscribeMain: (() => void) | null = null
const listeners = new Set<() => void>()
let revision = 0

function emit(): void {
  for (const listener of listeners) listener()
}

function isKeybindingsSnapshot(value: unknown): value is BrowserKeybindingsSnapshot {
  if (!value || typeof value !== 'object') return false
  const candidate = value as BrowserKeybindingsSnapshot
  const nullableString = (field: unknown) => field === null || typeof field === 'string'
  return candidate.version === 1
    && typeof candidate.platform === 'string'
    && Array.isArray(candidate.commands)
    && candidate.commands.every(command => command && typeof command === 'object'
      && typeof command.id === 'string'
      && nullableString(command.accelerator)
      && nullableString(command.display)
      && nullableString(command.normalizedAccelerator)
      && Array.isArray(command.normalizedAlternateAccelerators)
      && command.normalizedAlternateAccelerators.every(value => typeof value === 'string'))
}

function setSnapshot(next: unknown): void {
  // A failed Corona subscription can deliver an error envelope instead of
  // state. Preserve defaults/the last valid overrides, and do not fence a
  // pending valid initial read with an invalid notification.
  if (!isKeybindingsSnapshot(next)) return
  revision += 1
  snapshot = next
  emit()
}

export function ensureKeybindingsSubscription(): void {
  if (subscriptionStarted || typeof window === 'undefined') return
  const api = window.browserShell
  if (
    !api
    || typeof api.getKeybindingsSnapshot !== 'function'
    || typeof api.onKeybindingsUpdated !== 'function'
  ) {
    return
  }
  subscriptionStarted = true
  unsubscribeMain = api.onKeybindingsUpdated(setSnapshot)
  const initialRevision = revision
  void api.getKeybindingsSnapshot()
    .then(next => { if (revision === initialRevision) setSnapshot(next) })
    .catch(() => {})
}

export function subscribeKeybindings(listener: () => void): () => void {
  ensureKeybindingsSubscription()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && unsubscribeMain) {
      unsubscribeMain()
      unsubscribeMain = null
      subscriptionStarted = false
    }
  }
}

export function getKeybindingsSnapshot(): BrowserKeybindingsSnapshot | null {
  ensureKeybindingsSubscription()
  return snapshot
}

export function getShortcutDisplay(id: BrowserShortcutId): string | null {
  const entry = snapshot?.commands.find((command) => command.id === id)
  if (entry) return entry.display
  return formatShortcutById(id)
}

export function getShortcutEntry(id: BrowserShortcutId): BrowserShortcutSnapshotEntry | null {
  return snapshot?.commands.find((command) => command.id === id) ?? null
}

export function findWebsiteShortcutEntry(
  accelerator: string,
  defaultPrevented = false,
): BrowserShortcutSnapshotEntry | null {
  ensureKeybindingsSubscription()
  const normalized = normalizeAcceleratorForCompare(accelerator, snapshot?.platform)
  if (!normalized) return null
  const entry = snapshot?.commands.find((command) =>
    command.normalizedAccelerator === normalized ||
    command.normalizedAlternateAccelerators.includes(normalized)
  ) ?? null
  // macOS dispatches unhandled guest Command keys to the application menu,
  // including keys from child frames. Find's Edit-menu fallback is therefore
  // authoritative for website-first shortcuts. Running this preload fallback
  // too would advance Find Next twice. Preserve DOM arbitration for remapped
  // non-Command keys, alternate bindings and explicit conflict overrides.
  if (snapshot?.platform === 'darwin'
    && entry?.menu?.menuId === 'edit'
    && (entry.conflictPolicy === 'website-first'
      || (entry.conflictPolicy === 'prompt-after-website' && !defaultPrevented))
    && entry.normalizedAccelerator === normalized
    && normalized.split('+').includes('command')) return null
  return entry
}
