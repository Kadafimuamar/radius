import { parseAppearanceSnapshot } from '@shared/appearance/contracts'

export type InternalPageTheme = 'light' | 'dark'

const INTERNAL_PAGE_APPEARANCE_STORAGE_KEY = 'radius:internal-page:appearance:v1'

type InternalPageStoredAppearance = {
  theme?: InternalPageTheme
  colorHex?: string
  offTheRecord?: boolean
  revision?: number
}

let latestAppearanceRevision = -1
let latestInternalPageTheme: InternalPageTheme | null = null
let latestRequestedTheme: InternalPageTheme | null = null
let privateBrowsing = false

export function resolveInternalPageTheme(
  requestedTheme: InternalPageTheme,
  offTheRecord: boolean,
): InternalPageTheme {
  return offTheRecord ? 'dark' : requestedTheme
}

function readStoredAppearance(): InternalPageStoredAppearance {
  if (typeof window === 'undefined') return {}
  try {
    const value = window.localStorage.getItem(INTERNAL_PAGE_APPEARANCE_STORAGE_KEY)
    if (!value) return {}
    const parsed = JSON.parse(value) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as InternalPageStoredAppearance
      : {}
  } catch {
    return {}
  }
}

export function persistInternalPageAppearance(patch: InternalPageStoredAppearance): void {
  if (typeof window === 'undefined') return
  const next: InternalPageStoredAppearance = {
    ...readStoredAppearance(),
    ...patch,
  }
  try {
    window.localStorage.setItem(INTERNAL_PAGE_APPEARANCE_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Storage may be unavailable in constrained extension contexts.
  }
}

export function applyInternalPageTheme(theme: InternalPageTheme, persist = true): void {
  document.documentElement.dataset.theme = theme
  document.documentElement.classList.toggle('dark', theme === 'dark')
  if (persist) persistInternalPageAppearance({ theme })
}

export function applyInternalPageAppearance(value: unknown): boolean {
  const snapshot = parseAppearanceSnapshot(value)
  const effectiveTheme = snapshot
    ? resolveInternalPageTheme(snapshot.resolvedTheme, privateBrowsing)
    : null
  if (
    !snapshot
    || snapshot.revision < latestAppearanceRevision
    || (
      snapshot.revision === latestAppearanceRevision
      && effectiveTheme === latestInternalPageTheme
    )
  ) return false
  latestAppearanceRevision = snapshot.revision
  latestRequestedTheme = snapshot.resolvedTheme
  latestInternalPageTheme = effectiveTheme
  const root = document.documentElement
  root.dataset.themeSwitching = 'true'
  root.dataset.appearanceRevision = String(snapshot.revision)
  applyInternalPageTheme(effectiveTheme)
  persistInternalPageAppearance({ revision: snapshot.revision })
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (root.dataset.appearanceRevision === String(snapshot.revision)) {
        delete root.dataset.themeSwitching
      }
    })
  })
  return true
}

export function applyInternalPagePrivateState(offTheRecord: boolean, persist = true): void {
  privateBrowsing = offTheRecord
  document.documentElement.dataset.privateBrowsing = offTheRecord ? 'true' : 'false'
  if (persist) persistInternalPageAppearance({ offTheRecord })
  const effectiveTheme = latestRequestedTheme
    ? resolveInternalPageTheme(latestRequestedTheme, offTheRecord)
    : offTheRecord
      ? 'dark'
      : null
  if (effectiveTheme && effectiveTheme !== latestInternalPageTheme) {
    latestInternalPageTheme = effectiveTheme
    applyInternalPageTheme(effectiveTheme, persist)
  }
}

export function registerInternalPageThemeBootstrap(): void {
  if (typeof window === 'undefined') return
  window.contentViewPage?.onMessage('theme:changed', (payload) => {
    applyInternalPageAppearance(payload)
  })
  window.contentViewPage?.onMessage('profiles:updated', (payload) => {
    const offTheRecord = (payload as { offTheRecord?: unknown } | null)?.offTheRecord === true
    applyInternalPagePrivateState(offTheRecord)
  })
}
