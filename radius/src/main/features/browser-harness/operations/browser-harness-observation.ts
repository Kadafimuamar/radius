import type { WebContents } from 'electron'

import type { RadiusAgentHostBrowserHarnessContext } from '@shared/agent-runtime/agent-host-contracts'

import {
  getBrowserPageSession,
  type BrowserHelperControl,
  type BrowserHelperRect,
} from '../page-session/index.ts'
import { hasOtherBrowserTabController } from '../agent-tabs/native-agent-tab-ownership.ts'
import { getBrowserHarnessRendererTabIdentity } from '../session/renderer-tab-identity.ts'

export type BrowserHarnessRect = BrowserHelperRect

export type BrowserHarnessTabIdentity = {
  id: number
  webContentsId: number
  targetId: string
  browserTabId: string | null
  url: string
  title: string
  favicon?: string
}

/**
 * Re-export of the in-page helper's control shape. The harness uses the same
 * structure on both sides of the wire so they stay in lockstep.
 */
export type BrowserHarnessControl = BrowserHelperControl

export type BrowserHarnessAxSnapshot = {
  text: string
  truncated: boolean
  nodeCount: number
  refCount: number
}

export type BrowserHarnessObservation = {
  observedAt: string
  tab: BrowserHarnessTabIdentity
  url: string
  title: string
  viewport: {
    width: number
    height: number
    deviceScaleFactor: number
    scrollX: number
    scrollY: number
  } | null
  screenshot?: {
    width: number
    height: number
    mimeType?: string
    dataBytes?: number
    deviceScaleFactor?: number
  }
  /**
   * Model-facing accessibility tree (Playwright aria-snapshot style) with
   * `[ref=eN]` handles. This is what the model reads; the flat control list,
   * text blob, and visibleDom below stay available to workbench code and logs.
   */
  ax: BrowserHarnessAxSnapshot | null
  activeElement: Record<string, unknown> | null
  focusedElement: Record<string, unknown> | null
  headings: Array<Record<string, unknown>>
  controls: BrowserHarnessControl[]
  dialogs: Array<Record<string, unknown>>
  popovers: Array<Record<string, unknown>>
  toasts: Array<Record<string, unknown>>
  text: string
  dom: Record<string, unknown>
  visibleDom: Record<string, unknown>
}

export type BrowserHarnessTargetSnapshot = BrowserHarnessTabIdentity & {
  destroyed: boolean
}

export type BrowserHarnessTargetDelta = {
  opened: BrowserHarnessTargetSnapshot[]
  closed: BrowserHarnessTargetSnapshot[]
  changed: BrowserHarnessTargetSnapshot[]
}

export type BrowserHarnessActionDelta = {
  stateChanged: boolean
  noVisibleChange: boolean
  summary: string
  changes: string[]
  urlChanged: boolean
  titleChanged: boolean
  focusChanged: boolean
  activeElementChanged: boolean
  controlsChanged: boolean
  dialogsChanged: boolean
  popoversChanged: boolean
  toastsChanged: boolean
  targetDelta: BrowserHarnessTargetDelta
  before: {
    url: string
    title: string
    focus: string
    activeElement: string
  }
  after: {
    url: string
    title: string
    focus: string
    activeElement: string
  }
}

type BrowserHarnessObservationOptions = {
  maxTextChars?: number
  /**
   * Render the accessibility tree without making it the baseline of the
   * agent's next `tab.ax.get()` diff. Set by observers that are not the agent
   * (the eval runner's evidence captures).
   */
  preserveAxBaseline?: boolean
  /** Character budget for the accessibility tree (default 16k ≈ 4k tokens). */
  axMaxChars?: number
  screenshot?: BrowserHarnessObservation['screenshot']
}

const DEFAULT_AX_LIMIT = 16_000

const DEFAULT_TEXT_LIMIT = 4_000

function cleanText(value: unknown, limit = 160): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit)
}

function normalizeUrlForTabMatch(value: unknown): string {
  if (typeof value !== 'string' || !value) return ''
  try {
    const parsed = new URL(value)
    parsed.hash = ''
    return parsed.href
  } catch {
    return value
  }
}

/** The live WebContents URL, parsed once and matched against every context tab. */
type TabMatchUrl = {
  raw: string
  /** {@link normalizeUrlForTabMatch} of `raw`. */
  normalized: string
  /** Null when `raw` does not parse. */
  origin: string | null
}

function parseTabMatchUrl(raw: string): TabMatchUrl {
  try {
    const parsed = new URL(raw)
    const origin = parsed.origin
    parsed.hash = ''
    return { raw, normalized: parsed.href, origin }
  } catch {
    return { raw, normalized: raw, origin: null }
  }
}

function tabUrlMatches(left: unknown, right: TabMatchUrl): boolean {
  const normalizedLeft = normalizeUrlForTabMatch(left)
  return Boolean(normalizedLeft && right.normalized && normalizedLeft === right.normalized)
}

function tabOriginMatches(left: unknown, right: TabMatchUrl): boolean {
  if (typeof left !== 'string') return false
  if (right.origin === null) return left === right.raw
  try {
    return new URL(left).origin === right.origin
  } catch {
    return left === right.raw
  }
}

function parseWebContentsId(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

type ForkIdentityWebContents = WebContents & {
  browserTabId?: number
  getBrowserIdentity?: () => { browserTabId?: number }
}

function nativeBrowserTabIdForWebContents(wc: WebContents): number | null {
  const typed = wc as ForkIdentityWebContents
  const direct = parseWebContentsId(typed.browserTabId)
  if (direct !== null) return direct
  try {
    return parseWebContentsId(typed.getBrowserIdentity?.().browserTabId)
  } catch {
    return null
  }
}

function contextTabMatchesWebContents(
  tab: NonNullable<RadiusAgentHostBrowserHarnessContext['currentBrowserTab']>,
  wc: WebContents,
  url: TabMatchUrl,
  nativeBrowserTabId: number | null,
): boolean {
  const contextBrowserTabId = parseWebContentsId(tab.browserTabId ?? tab.tabId)
  if (nativeBrowserTabId !== null && contextBrowserTabId !== null) {
    return nativeBrowserTabId === contextBrowserTabId
  }
  // One id per tab on the fork: a context tab's browserTabId is the same
  // number as the live WebContents id. Origin still has to agree so a stale
  // context can never claim an unrelated page.
  const browserTabId = parseWebContentsId(tab.browserTabId)
  if (browserTabId !== null) {
    return browserTabId === wc.id && tabOriginMatches(tab.url, url)
  }
  const legacyRendererId = parseWebContentsId(tab.tabId)
  if (legacyRendererId !== null) return legacyRendererId === wc.id && tabOriginMatches(tab.url, url)
  return tabUrlMatches(tab.url, url)
}

export function normalizeBrowserHarnessTab(
  context: RadiusAgentHostBrowserHarnessContext | undefined,
  wc: WebContents,
): BrowserHarnessTabIdentity {
  const url = wc.getURL()
  const matchUrl = parseTabMatchUrl(url)
  const rendererTabIdentity = getBrowserHarnessRendererTabIdentity(wc)
  const nativeBrowserTabId = parseWebContentsId(rendererTabIdentity?.browserTabId)
    ?? nativeBrowserTabIdForWebContents(wc)
  const currentTab = context?.currentBrowserTab
  const openTabs = context?.openBrowserTabs ?? []
  const currentMatches = currentTab && contextTabMatchesWebContents(
    currentTab,
    wc,
    matchUrl,
    nativeBrowserTabId,
  )
  const matchingOpenTab = openTabs.find((tab) => (
    contextTabMatchesWebContents(tab, wc, matchUrl, nativeBrowserTabId)
  ))
  const identityBrowserTabId = context?.identity?.browserTabId
  const identityWebContentsId = parseWebContentsId(identityBrowserTabId)
  const browserTabId = nativeBrowserTabId !== null
    ? String(nativeBrowserTabId)
    : currentMatches && currentTab
    ? String(currentTab.browserTabId ?? currentTab.tabId)
    : matchingOpenTab
      ? String(matchingOpenTab.browserTabId ?? matchingOpenTab.tabId)
      : nativeBrowserTabId !== null
        ? String(nativeBrowserTabId)
      : identityWebContentsId === wc.id && identityBrowserTabId !== undefined
        ? String(identityBrowserTabId)
        : null

  const faviconSource = currentMatches ? currentTab : matchingOpenTab
  const contextFavicon = tabOriginMatches(faviconSource?.url, matchUrl) ? faviconSource?.favicon : undefined
  // The turn context can predate restored-tab identity reconciliation. Once a
  // renderer claim binds this exact WebContents, its snapshot favicon is the
  // authoritative fallback even if the context still carries the old native
  // browser-tab id.
  const favicon = contextFavicon ?? rendererTabIdentity?.favicon
  return {
    id: wc.id,
    webContentsId: wc.id,
    targetId: `wc:${wc.id}`,
    browserTabId,
    url,
    title: wc.getTitle(),
    ...(favicon ? { favicon } : {}),
  }
}

export async function getBrowserHarnessViewportInfo(wc: WebContents): Promise<{
  width: number
  height: number
  deviceScaleFactor: number
  scrollX: number
  scrollY: number
}> {
  try {
    const info = await getBrowserPageSession(wc).getViewport()
    return {
      width: Number.isFinite(info?.width) ? Number(info?.width) : 0,
      height: Number.isFinite(info?.height) ? Number(info?.height) : 0,
      deviceScaleFactor: Number.isFinite(info?.deviceScaleFactor) ? Number(info?.deviceScaleFactor) : 1,
      scrollX: Number.isFinite(info?.scrollX) ? Number(info?.scrollX) : 0,
      scrollY: Number.isFinite(info?.scrollY) ? Number(info?.scrollY) : 0,
    }
  } catch {
    return { width: 0, height: 0, deviceScaleFactor: 1, scrollX: 0, scrollY: 0 }
  }
}

export async function buildBrowserHarnessObservation(
  wc: WebContents,
  context: RadiusAgentHostBrowserHarnessContext | undefined,
  options: BrowserHarnessObservationOptions = {},
): Promise<BrowserHarnessObservation> {
  const tab = normalizeBrowserHarnessTab(context, wc)
  const maxTextChars = Math.max(0, Math.min(options.maxTextChars ?? DEFAULT_TEXT_LIMIT, 20_000))
  const axMaxChars = Math.max(500, Math.min(options.axMaxChars ?? DEFAULT_AX_LIMIT, 60_000))
  const pageState = await getBrowserPageSession(wc).observe(maxTextChars, axMaxChars, {
    preserveAxBaseline: options.preserveAxBaseline === true || hasOtherBrowserTabController(wc, context?.controlLease),
  })
    .catch(async (error) => {
      return {
        error: error instanceof Error ? error.message : String(error),
        url: tab.url,
        title: tab.title,
        text: '',
        viewport: null,
        activeElement: null,
        headings: [],
        controls: [],
        links: [],
        buttons: [],
        inputs: [],
        selects: [],
        dialogs: [],
        popovers: [],
        toasts: [],
      }
    }) as Record<string, unknown>

  const viewport = pageState.viewport && typeof pageState.viewport === 'object'
    ? pageState.viewport as BrowserHarnessObservation['viewport']
    : null
  const headings = Array.isArray(pageState.headings) ? pageState.headings as Array<Record<string, unknown>> : []
  const controls = Array.isArray(pageState.controls) ? pageState.controls as BrowserHarnessControl[] : []
  const dialogs = Array.isArray(pageState.dialogs) ? pageState.dialogs as Array<Record<string, unknown>> : []
  const popovers = Array.isArray(pageState.popovers) ? pageState.popovers as Array<Record<string, unknown>> : []
  const toasts = Array.isArray(pageState.toasts) ? pageState.toasts as Array<Record<string, unknown>> : []
  const text = typeof pageState.text === 'string' ? pageState.text : ''
  const activeElement = pageState.activeElement && typeof pageState.activeElement === 'object'
    ? pageState.activeElement as Record<string, unknown>
    : null
  const axRecord = pageState.ax && typeof pageState.ax === 'object' ? pageState.ax as Record<string, unknown> : null
  const ax: BrowserHarnessAxSnapshot | null = axRecord && typeof axRecord.text === 'string'
    ? {
        text: axRecord.text,
        truncated: axRecord.truncated === true,
        nodeCount: Number(axRecord.nodeCount) || 0,
        refCount: Number(axRecord.refCount) || 0,
      }
    : null
  const dom = {
    url: typeof pageState.url === 'string' ? pageState.url : tab.url,
    title: typeof pageState.title === 'string' ? pageState.title : tab.title,
    text,
    links: Array.isArray(pageState.links) ? pageState.links : [],
    inputs: Array.isArray(pageState.inputs) ? pageState.inputs : [],
    buttons: Array.isArray(pageState.buttons) ? pageState.buttons : [],
    controls: controls.slice(0, 80),
    headings: headings.slice(0, 24),
    dialogs,
    popovers,
    toasts,
  }
  const visibleDom = {
    url: typeof pageState.url === 'string' ? pageState.url : tab.url,
    title: typeof pageState.title === 'string' ? pageState.title : tab.title,
    viewport,
    text,
    links: Array.isArray(pageState.links) ? pageState.links : [],
    buttons: Array.isArray(pageState.buttons) ? pageState.buttons : [],
    inputs: Array.isArray(pageState.inputs) ? pageState.inputs : [],
    selects: Array.isArray(pageState.selects) ? pageState.selects : [],
    controls,
    headings,
    dialogs,
    popovers,
    toasts,
    activeElement,
    focusedElement: activeElement,
  }

  return {
    observedAt: new Date().toISOString(),
    tab,
    url: typeof pageState.url === 'string' ? pageState.url : tab.url,
    title: typeof pageState.title === 'string' ? pageState.title : tab.title,
    viewport,
    ...(options.screenshot ? { screenshot: options.screenshot } : {}),
    ax,
    activeElement,
    focusedElement: activeElement,
    headings,
    controls,
    dialogs,
    popovers,
    toasts,
    text,
    dom,
    visibleDom,
  }
}

export function snapshotBrowserHarnessTargets(
  candidates: WebContents[],
  context: RadiusAgentHostBrowserHarnessContext | undefined,
): BrowserHarnessTargetSnapshot[] {
  return candidates.map((wc) => {
    try {
      const destroyed = wc.isDestroyed()
      const identity = destroyed
        ? {
            id: wc.id,
            webContentsId: wc.id,
            targetId: `wc:${wc.id}`,
            browserTabId: null,
            url: '',
            title: '',
          }
        : normalizeBrowserHarnessTab(context, wc)
      return {
        ...identity,
        destroyed,
      }
    } catch {
      return {
        id: wc.id,
        webContentsId: wc.id,
        targetId: `wc:${wc.id}`,
        browserTabId: null,
        url: '',
        title: '',
        destroyed: true,
      }
    }
  })
}

export function diffBrowserHarnessTargets(
  before: BrowserHarnessTargetSnapshot[],
  after: BrowserHarnessTargetSnapshot[],
): BrowserHarnessTargetDelta {
  const beforeById = new Map(before.map((target) => [target.webContentsId, target]))
  const afterById = new Map(after.map((target) => [target.webContentsId, target]))
  return {
    opened: after.filter((target) => !beforeById.has(target.webContentsId)),
    closed: before.filter((target) => !afterById.has(target.webContentsId)),
    changed: after.filter((target) => {
      const previous = beforeById.get(target.webContentsId)
      return Boolean(previous && (previous.url !== target.url || previous.title !== target.title || previous.destroyed !== target.destroyed))
    }),
  }
}

function signatureForElement(value: Record<string, unknown> | null): string {
  if (!value) return ''
  return [
    cleanText(value.node_id),
    cleanText(value.role),
    cleanText(value.tag),
    cleanText(value.name),
    cleanText(value.text),
  ].filter(Boolean).join('|')
}

function signatureForList(values: Array<Record<string, unknown>>, fields: string[]): string {
  return values
    .map((value) => fields.map((field) => cleanText(value[field])).join('|'))
    .join('\n')
}

function signatureForControls(values: BrowserHarnessControl[]): string {
  return values
    .map((control) => [
      control.node_id,
      control.role,
      control.name,
      control.text,
      String(control.expanded),
      String(control.selected),
      String(control.checked),
      String(control.disabled),
    ].map((value) => cleanText(value)).join('|'))
    .join('\n')
}

export function summarizeBrowserHarnessActionDelta(
  before: BrowserHarnessObservation,
  after: BrowserHarnessObservation,
  targetDelta: BrowserHarnessTargetDelta,
): BrowserHarnessActionDelta {
  const beforeFocus = signatureForElement(before.focusedElement)
  const afterFocus = signatureForElement(after.focusedElement)
  const beforeActive = signatureForElement(before.activeElement)
  const afterActive = signatureForElement(after.activeElement)
  const urlChanged = before.url !== after.url
  const titleChanged = before.title !== after.title
  const focusChanged = beforeFocus !== afterFocus
  const activeElementChanged = beforeActive !== afterActive
  const controlsChanged = signatureForControls(before.controls) !== signatureForControls(after.controls)
  const dialogsChanged = signatureForList(before.dialogs, ['role', 'name', 'text', 'node_id', 'id', 'kind', 'message']) !== signatureForList(after.dialogs, ['role', 'name', 'text', 'node_id', 'id', 'kind', 'message'])
  const popoversChanged = signatureForList(before.popovers, ['role', 'name', 'text', 'node_id']) !== signatureForList(after.popovers, ['role', 'name', 'text', 'node_id'])
  const toastsChanged = signatureForList(before.toasts, ['role', 'name', 'text', 'node_id']) !== signatureForList(after.toasts, ['role', 'name', 'text', 'node_id'])
  const targetChanged = targetDelta.opened.length > 0 || targetDelta.closed.length > 0 || targetDelta.changed.length > 0
  const changes = [
    urlChanged ? 'URL changed' : '',
    titleChanged ? 'title changed' : '',
    focusChanged || activeElementChanged ? 'focus changed' : '',
    controlsChanged ? 'visible controls changed' : '',
    dialogsChanged ? 'dialogs changed' : '',
    popoversChanged ? 'popovers changed' : '',
    toastsChanged ? 'toasts changed' : '',
    targetDelta.opened.length > 0 ? `${targetDelta.opened.length} target opened` : '',
    targetDelta.closed.length > 0 ? `${targetDelta.closed.length} target closed` : '',
  ].filter(Boolean)
  const stateChanged = changes.length > 0 || targetChanged
  return {
    stateChanged,
    noVisibleChange: !stateChanged,
    summary: stateChanged ? changes.join('; ') : 'no visible state change detected',
    changes,
    urlChanged,
    titleChanged,
    focusChanged,
    activeElementChanged,
    controlsChanged,
    dialogsChanged,
    popoversChanged,
    toastsChanged,
    targetDelta,
    before: {
      url: before.url,
      title: before.title,
      focus: beforeFocus,
      activeElement: beforeActive,
    },
    after: {
      url: after.url,
      title: after.title,
      focus: afterFocus,
      activeElement: afterActive,
    },
  }
}
