import type { NativeBrowserShellAnchorRect } from '@shared/native-shell/contracts'
import { sitePatternFromOrigin } from './site-permission-pattern'
import {
  PERMISSION_POPOVER_KINDS,
  type PermissionPopoverDecision,
  type PermissionPopoverKind,
  type PermissionPopoverRequest,
  type PermissionPromptBrowserSurface,
} from '@shared/permissions/contracts'
import {
  recordBenchmarkDuration,
  recordBenchmarkEvent,
} from '@renderer/features/tabs/lib/benchmark-diagnostics'

type PermissionDecision = 'grant' | 'deny' | 'ask-again-later'

interface PermissionPromptResponse {
  decision: PermissionDecision
  persist?: boolean
}

export interface RendererPermissionPromptRequest {
  id: string
  kind: string
  origin: string
  framePath?: string[]
  payload: unknown
  defaultAction?: 'accept' | 'deny' | 'dismiss'
  timeoutMs?: number
  respond?: (response: unknown) => Promise<void>
}

/**
 * The browser engine giving up on a prompt it was not answered for: after its
 * own time limit (25 seconds), on navigation, or when the page's renderer or
 * view went away. It has settled the page by then (a timeout denies).
 */
export interface RendererPermissionPromptCancel {
  id: string
  kind?: string
  reason?: string
}

interface PermissionPayload {
  permissionKind?: string
  requestingOrigin?: string
  embeddingOrigin?: string
  requestedAt?: number
  browserSurface?: unknown
}

export interface PendingPermissionPrompt {
  id: string
  /** Catalog kind without the `permission-` prefix. Drives icon + copy. */
  kind: PermissionPopoverKind
  /** Display hostname rendered in the popover label. */
  host: string
  /** Origin used for per-site permission persistence. */
  requestingOrigin: string
  /** Hostable browser chrome descriptor emitted by contentview. */
  browserSurface?: PermissionPromptBrowserSurface
}

interface RendererPermissionPromptEventTarget {
  addEventListener?: (
    type: string,
    listener: (event: RendererPermissionPromptRequest) => void,
  ) => void
  removeEventListener?: (
    type: string,
    listener: (event: RendererPermissionPromptRequest) => void,
  ) => void
}

export type RendererPermissionPromptTarget = RendererPermissionPromptEventTarget & {
  readonly id?: number
  readonly isDestroyed?: boolean
  readonly url?: string
  contentSettings?: {
    get: (type: string, url: string) => Promise<string>
    set: (type: string, pattern: string, value: string) => Promise<void>
  }
  prompts?: RendererPermissionPromptEventTarget & {
    onRequest?: (
      handler: (event: RendererPermissionPromptRequest) => void,
    ) => () => void
    respond?: (id: string, response?: unknown) => Promise<void>
  }
}

export interface RendererPermissionPromptPresentationHost {
  hide: () => Promise<void> | void
  now: () => number
  show: (request: PermissionPopoverRequest) => Promise<PermissionPopoverDecision>
}

const SUPPORTED_KINDS: ReadonlySet<PermissionPopoverKind> = new Set(
  PERMISSION_POPOVER_KINDS,
)

const LOG_PREFIX = '[browser-shell:permissions]'
const SITE_PERMISSION_STORAGE_KEY = 'browser-shell:site-permission-decisions:v1'

const DEFAULT_PERMISSION_PROMPT_SURFACE = {
  type: 'permission-prompt',
  anchorHint: 'permission-chip',
  defaultWidth: 320,
  defaultHeight: 180,
  minWidth: 260,
  minHeight: 120,
  maxWidth: 440,
  maxHeight: 320,
  focusMode: 'popover',
  closeOnBlur: true,
  closeOnEscape: true,
} satisfies Omit<PermissionPromptBrowserSurface, 'permissionKind'>

const CONTENT_SETTING_TYPES: Partial<Record<PermissionPopoverKind, string>> = {
  geolocation: 'geolocation',
  notifications: 'notifications',
  camera: 'media-stream-camera',
  microphone: 'media-stream-mic',
  'midi-sysex': 'midi-sysex',
  'clipboard-read': 'clipboard-read-write',
  'persistent-storage': 'persistent-storage',
  'background-sync': 'background-sync',
  'background-fetch': 'background-fetch',
  'idle-detection': 'idle-detection',
  'wake-lock-screen': 'wake-lock-screen',
  'storage-access': 'storage-access',
  'window-management': 'window-management',
  'local-fonts': 'local-fonts',
  'automatic-fullscreen': 'automatic-fullscreen',
  'keyboard-lock': 'keyboard-lock',
  sensors: 'sensors',
}

type StoredSitePermissionDecision = {
  decision: PermissionDecision
  persist: boolean
  updatedAt: number
}

type StoredSitePermissionMap = Record<string, StoredSitePermissionDecision>

function createWindowRendererPermissionPromptPresentationHost(): RendererPermissionPromptPresentationHost {
  return {
    hide: () => window.browserShell.hidePermissionPopover(),
    now: () => window.performance.now(),
    show: (request) => window.browserShell.showPermissionPopover(request),
  }
}

function hostFromOrigin(origin: string): string {
  if (!origin) return ''
  try {
    return new URL(origin).host
  } catch {
    return origin
  }
}

function normalizedOrigin(value: string): string {
  if (!value) return ''
  try {
    return new URL(value).origin
  } catch {
    return ''
  }
}

function storageKeyFor(origin: string, kind: PermissionPopoverKind): string {
  return `${origin} ${kind}`
}

function readStoredPermissionMap(): StoredSitePermissionMap {
  if (typeof window === 'undefined') return {}
  try {
    const value = window.localStorage.getItem(SITE_PERMISSION_STORAGE_KEY)
    if (!value) return {}
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object'
      ? parsed as StoredSitePermissionMap
      : {}
  } catch {
    return {}
  }
}

function writeStoredPermission(
  origin: string,
  kind: PermissionPopoverKind,
  decision: StoredSitePermissionDecision,
): void {
  if (typeof window === 'undefined' || !origin) return
  try {
    const next = readStoredPermissionMap()
    next[storageKeyFor(origin, kind)] = decision
    window.localStorage.setItem(SITE_PERMISSION_STORAGE_KEY, JSON.stringify(next))
  } catch (error) {
    console.warn(`${LOG_PREFIX} failed to persist site permission`, error)
  }
}

function readStoredPermission(
  origin: string,
  kind: PermissionPopoverKind,
): StoredSitePermissionDecision | null {
  if (!origin) return null
  return readStoredPermissionMap()[storageKeyFor(origin, kind)] ?? null
}

async function readContentSettingDecision(
  target: RendererPermissionPromptTarget | null,
  origin: string,
  kind: PermissionPopoverKind,
): Promise<PermissionPromptResponse | null> {
  const type = CONTENT_SETTING_TYPES[kind]
  if (!type || !origin || !target?.contentSettings) return null
  try {
    const value = await target.contentSettings.get(type, origin)
    if (value === 'allow') return { decision: 'grant', persist: true }
    if (value === 'block') return { decision: 'deny', persist: true }
    return null
  } catch {
    return null
  }
}

async function readSitePermissionDecision(
  target: RendererPermissionPromptTarget | null,
  origin: string,
  kind: PermissionPopoverKind,
): Promise<PermissionPromptResponse | null> {
  const contentSettingDecision = await readContentSettingDecision(target, origin, kind)
  if (contentSettingDecision) return contentSettingDecision
  const stored = readStoredPermission(origin, kind)
  return stored ? { decision: stored.decision, persist: stored.persist } : null
}

async function storeSitePermissionDecision(
  target: RendererPermissionPromptTarget | null,
  origin: string,
  kind: PermissionPopoverKind,
  response: PermissionPromptResponse,
): Promise<void> {
  if (!origin) return
  if (response.decision === 'grant') {
    const type = CONTENT_SETTING_TYPES[kind]
    if (type && target?.contentSettings) {
      try {
        await target.contentSettings.set(type, sitePatternFromOrigin(origin), 'allow')
      } catch (error) {
        console.warn(`${LOG_PREFIX} content setting persist failed`, error)
      }
    }
    writeStoredPermission(origin, kind, {
      decision: 'grant',
      persist: true,
      updatedAt: Date.now(),
    })
    return
  }
  if (response.decision === 'ask-again-later') {
    writeStoredPermission(origin, kind, {
      decision: 'ask-again-later',
      persist: false,
      updatedAt: Date.now(),
    })
  }
}

function responseFromPopover(decision: PermissionPopoverDecision): PermissionPromptResponse {
  if (decision === 'allow') return { decision: 'grant', persist: true }
  if (decision === 'not-now') return { decision: 'ask-again-later', persist: false }
  return { decision: 'deny' }
}

function promptResponseForKind(
  kind: PermissionPopoverKind,
  response: PermissionPromptResponse,
): unknown {
  return kind === 'protocol-handler'
    ? { accept: response.decision === 'grant' }
    : response
}

function extractKind(eventKind: string): PermissionPopoverKind | null {
  if (!eventKind.startsWith('permission-')) return null
  const kind = eventKind.slice('permission-'.length) as PermissionPopoverKind
  return SUPPORTED_KINDS.has(kind) ? kind : null
}

function numberFromUnknown(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function integerFromUnknown(value: unknown): number | undefined {
  const number = numberFromUnknown(value)
  return number === undefined ? undefined : Math.floor(number)
}

function finiteNumberOrDefault(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function dimensionOrDefault(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  return Math.max(
    minimum,
    Math.min(maximum, Math.round(finiteNumberOrDefault(value, fallback))),
  )
}

function normalizePermissionBrowserSurface(
  rawSurface: unknown,
  kind: PermissionPopoverKind,
): PermissionPromptBrowserSurface {
  const record = rawSurface && typeof rawSurface === 'object'
    ? rawSurface as Record<string, unknown>
    : {}
  const minWidth = dimensionOrDefault(
    record.minWidth,
    DEFAULT_PERMISSION_PROMPT_SURFACE.minWidth,
    DEFAULT_PERMISSION_PROMPT_SURFACE.minWidth,
    DEFAULT_PERMISSION_PROMPT_SURFACE.maxWidth,
  )
  const minHeight = dimensionOrDefault(
    record.minHeight,
    DEFAULT_PERMISSION_PROMPT_SURFACE.minHeight,
    DEFAULT_PERMISSION_PROMPT_SURFACE.minHeight,
    DEFAULT_PERMISSION_PROMPT_SURFACE.maxHeight,
  )
  const maxWidth = dimensionOrDefault(
    record.maxWidth,
    DEFAULT_PERMISSION_PROMPT_SURFACE.maxWidth,
    minWidth,
    DEFAULT_PERMISSION_PROMPT_SURFACE.maxWidth,
  )
  const maxHeight = dimensionOrDefault(
    record.maxHeight,
    DEFAULT_PERMISSION_PROMPT_SURFACE.maxHeight,
    minHeight,
    DEFAULT_PERMISSION_PROMPT_SURFACE.maxHeight,
  )
  const ownerTabId = integerFromUnknown(record.ownerTabId)
  const ownerWindowId = integerFromUnknown(record.ownerWindowId)

  return {
    type: 'permission-prompt',
    permissionKind: kind,
    ...(ownerTabId !== undefined ? { ownerTabId } : {}),
    ...(ownerWindowId !== undefined ? { ownerWindowId } : {}),
    anchorHint: 'permission-chip',
    defaultWidth: dimensionOrDefault(
      record.defaultWidth,
      DEFAULT_PERMISSION_PROMPT_SURFACE.defaultWidth,
      minWidth,
      maxWidth,
    ),
    defaultHeight: dimensionOrDefault(
      record.defaultHeight,
      DEFAULT_PERMISSION_PROMPT_SURFACE.defaultHeight,
      minHeight,
      maxHeight,
    ),
    minWidth,
    minHeight,
    maxWidth,
    maxHeight,
    focusMode: 'popover',
    closeOnBlur: record.closeOnBlur !== false,
    closeOnEscape: record.closeOnEscape !== false,
  }
}

/**
 * One Chromium permission-prompt stream with no React or DOM ownership.
 * Chromium owns prompt identity/completion; this class owns subscription,
 * transient presentation state, and translation to the native popover API.
 */
export class RendererPermissionPromptSession {
  private started = false
  private target: RendererPermissionPromptTarget | null = null
  private unsubscribeTarget: (() => void) | null = null
  private pending: PendingPermissionPrompt | null = null
  private readonly listeners = new Set<() => void>()
  private activeRespond: ((response: PermissionPromptResponse) => Promise<void>) | null = null
  private activeAnchor: NativeBrowserShellAnchorRect | null = null
  private activePromptInFlight = false
  private activePromptId: string | null = null
  private activePromptKind: PermissionPopoverKind | null = null
  private activePromptOrigin = ''
  private activePromptStartedAtMs: number | null = null
  private nativeSource: { tabId: number; cellId: string | null } | null = null
  private requestGeneration = 0

  constructor(
    private readonly host: RendererPermissionPromptPresentationHost =
      createWindowRendererPermissionPromptPresentationHost(),
  ) {}

  readonly getSnapshot = (): PendingPermissionPrompt | null => this.pending

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  updateTarget(target: RendererPermissionPromptTarget | null): boolean {
    const normalizedTarget = target?.isDestroyed ? null : target
    if (this.target === normalizedTarget) return false
    this.detachTarget(true)
    this.target = normalizedTarget
    if (this.started) this.attachTarget()
    return true
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.attachTarget()
  }

  stop(): void {
    if (!this.started && !this.unsubscribeTarget && !this.activeRespond && !this.pending) return
    this.started = false
    this.detachTarget(true)
  }

  readonly registerAnchor = (rect: NativeBrowserShellAnchorRect | null): void => {
    this.nativeSource = null
    this.activeAnchor = rect
    if (!rect && this.activePromptInFlight && this.activeRespond) {
      this.dismissActivePopover()
      this.finishPrompt({ decision: 'deny' }, this.activePromptId ?? undefined)
      return
    }
    if (rect) void this.maybeShowPopover()
  }

  readonly presentAtAnchor = async (
    promptId: string,
    anchorRect: NativeBrowserShellAnchorRect,
    source?: { tabId: number; cellId: string | null },
  ): Promise<boolean> => {
    if (this.pending?.id !== promptId || this.activePromptId !== promptId) return false
    this.nativeSource = source ?? null
    this.activeAnchor = anchorRect
    return this.maybeShowPopover()
  }

  readonly cancelPending = (): void => {
    if (!this.activeRespond) return
    this.dismissActivePopover()
    this.finishPrompt({ decision: 'deny' }, this.activePromptId ?? undefined)
  }

  private attachTarget(): void {
    const target = this.target
    if (!this.started || !target || this.unsubscribeTarget) return
    const prompts = target.prompts
    if (
      !prompts &&
      (typeof target.addEventListener !== 'function' ||
        typeof target.removeEventListener !== 'function')
    ) {
      console.warn(`${LOG_PREFIX} prompt API not available on target`)
      return
    }
    const handler = (event: RendererPermissionPromptRequest) => {
      this.handleRequest(target, prompts, event)
    }
    if (typeof prompts?.onRequest === 'function') {
      this.unsubscribeTarget = prompts.onRequest(handler)
    } else if (
      typeof prompts?.addEventListener === 'function' &&
      typeof prompts.removeEventListener === 'function'
    ) {
      prompts.addEventListener('request', handler)
      this.unsubscribeTarget = () => prompts.removeEventListener?.('request', handler)
    } else if (
      typeof target.addEventListener === 'function' &&
      typeof target.removeEventListener === 'function'
    ) {
      target.addEventListener('prompt-request', handler)
      this.unsubscribeTarget = () => target.removeEventListener?.('prompt-request', handler)
    }
    const unsubscribeRequests = this.unsubscribeTarget
    if (!unsubscribeRequests) return
    const cancelHandler = (event: RendererPermissionPromptCancel) => {
      this.handleCancel(event)
    }
    let unsubscribeCancels: (() => void) | null = null
    if (
      typeof prompts?.addEventListener === 'function' &&
      typeof prompts.removeEventListener === 'function'
    ) {
      prompts.addEventListener('cancel', cancelHandler)
      unsubscribeCancels = () => prompts.removeEventListener?.('cancel', cancelHandler)
    } else if (
      typeof target.addEventListener === 'function' &&
      typeof target.removeEventListener === 'function'
    ) {
      target.addEventListener('prompt-cancelled', cancelHandler)
      unsubscribeCancels = () => target.removeEventListener?.('prompt-cancelled', cancelHandler)
    }
    if (unsubscribeCancels) {
      const stopCancels = unsubscribeCancels
      this.unsubscribeTarget = () => {
        unsubscribeRequests()
        stopCancels()
      }
    }
  }

  /**
   * The engine cancelled the prompt on its own. The page already has its
   * answer and a reply now would be dropped, so nothing is sent back; what is
   * left is this prompt's popover. Before this was handled it stayed on screen
   * (six minutes in one eval run), and a click on it stored a site decision
   * for a request that was already over: "Not now" would then deny the site
   * silently from that point on.
   *
   * Hiding is per window, not per prompt, so this session hides only a
   * popover it opened itself: a cancel for another prompt, or for a prompt
   * whose popover never opened, must not take another pane's popover with it.
   */
  private handleCancel(event: RendererPermissionPromptCancel): void {
    if (!event?.id || event.id !== this.activePromptId) return
    if (this.activePromptInFlight) this.dismissActivePopover()
    // Makes the popover's own late result (a dismiss) inactive, so it stores
    // and answers nothing.
    this.clearActivePrompt()
  }

  private detachTarget(denyActive: boolean): void {
    this.unsubscribeTarget?.()
    this.unsubscribeTarget = null
    if (denyActive && this.activeRespond) {
      this.dismissActivePopover()
      this.finishPrompt({ decision: 'deny' }, this.activePromptId ?? undefined)
    } else {
      this.clearActivePrompt()
    }
    this.requestGeneration += 1
  }

  private handleRequest(
    target: RendererPermissionPromptTarget,
    prompts: RendererPermissionPromptTarget['prompts'],
    event: RendererPermissionPromptRequest,
  ): void {
    const observedAtMs = this.host.now()
    const rawKind = String(event?.kind || '')
    if (!rawKind.startsWith('permission-')) return
    const kind = extractKind(rawKind)
    if (!kind) return

    if (this.activeRespond) {
      this.dismissActivePopover()
      const previousRespond = this.activeRespond
      this.clearActivePrompt()
      void previousRespond({ decision: 'deny' }).catch(() => {})
    }

    const promptId = String(event.id || '')
    const generation = ++this.requestGeneration
    this.activePromptId = promptId
    this.activeRespond = (response) => {
      const promptResponse = promptResponseForKind(kind, response)
      if (typeof event.respond === 'function') return event.respond(promptResponse)
      if (typeof prompts?.respond === 'function') return prompts.respond(promptId, promptResponse)
      return Promise.resolve()
    }
    this.activePromptInFlight = false

    const payload = event.payload && typeof event.payload === 'object'
      ? event.payload as PermissionPayload
      : {}
    const requestingOrigin =
      normalizedOrigin(String(payload.requestingOrigin || '')) ||
      normalizedOrigin(String(event.origin || '')) ||
      normalizedOrigin(String(target.url || ''))
    const prompt: PendingPermissionPrompt = {
      id: promptId,
      kind,
      host:
        hostFromOrigin(String(payload.requestingOrigin || '')) ||
        hostFromOrigin(String(event.origin || '')) ||
        hostFromOrigin(String(target.url || '')),
      requestingOrigin,
      browserSurface: normalizePermissionBrowserSurface(payload.browserSurface, kind),
    }
    this.activePromptKind = kind
    this.activePromptOrigin = prompt.requestingOrigin
    this.activePromptStartedAtMs = observedAtMs
    recordBenchmarkEvent('permissionPrompt.requested', {
      defaultAction: event.defaultAction,
      kind,
      origin: prompt.requestingOrigin,
      promptId,
      timeoutMs: event.timeoutMs,
    })

    if (kind === 'display-capture') {
      this.finishPrompt({ decision: 'grant', persist: false }, promptId)
      return
    }

    void (async () => {
      const storedDecision = await readSitePermissionDecision(
        target,
        prompt.requestingOrigin,
        kind,
      )
      if (!this.isActive(target, promptId, generation)) return
      if (storedDecision) {
        this.finishPrompt(storedDecision, promptId)
        return
      }
      recordBenchmarkDuration('permissionPrompt.requestToPending', observedAtMs, {
        kind,
        origin: prompt.requestingOrigin,
        promptId,
      })
      this.setPending(prompt)
    })()
  }

  private async maybeShowPopover(): Promise<boolean> {
    if (this.activePromptInFlight) return false
    const pending = this.pending
    const anchor = this.activeAnchor
    const target = this.target
    if (!pending || !anchor || !target) return false

    const generation = this.requestGeneration
    this.activePromptInFlight = true
    if (this.activePromptStartedAtMs !== null) {
      recordBenchmarkDuration(
        'permissionPrompt.requestToPopover',
        this.activePromptStartedAtMs,
        {
          kind: pending.kind,
          origin: pending.requestingOrigin,
          promptId: pending.id,
        },
      )
    }
    const request: PermissionPopoverRequest = {
      sourceTabId: this.nativeSource?.tabId,
      sourceCellId: this.nativeSource?.cellId,
      sourcePromptId: pending.id,
      host: pending.host,
      kind: pending.kind,
      anchorRect: {
        x: Math.round(anchor.x),
        y: Math.round(anchor.y),
        width: Math.round(anchor.width),
        height: Math.round(anchor.height),
      },
      browserSurface: pending.browserSurface,
    }
    try {
      const decision = await this.host.show(request)
      if (!this.isActive(target, pending.id, generation)) return false
      const response = responseFromPopover(decision)
      if (pending.kind !== 'protocol-handler') {
        await storeSitePermissionDecision(
          target,
          pending.requestingOrigin,
          pending.kind,
          response,
        )
      }
      if (!this.isActive(target, pending.id, generation)) return false
      this.finishPrompt(response, pending.id)
      return true
    } catch (error) {
      console.error(`${LOG_PREFIX} popover failed`, error)
      if (!this.isActive(target, pending.id, generation)) return false
      this.finishPrompt({ decision: 'deny' }, pending.id)
      return false
    }
  }

  private isActive(
    target: RendererPermissionPromptTarget,
    promptId: string,
    generation: number,
  ): boolean {
    return this.started &&
      this.target === target &&
      this.requestGeneration === generation &&
      this.activePromptId === promptId
  }

  private dismissActivePopover(): void {
    void Promise.resolve(this.host.hide()).catch((error) => {
      console.warn(`${LOG_PREFIX} popover dismiss failed`, error)
    })
  }

  private finishPrompt(response: PermissionPromptResponse, promptId?: string): void {
    if (promptId && this.activePromptId !== promptId) return
    const respond = this.activeRespond
    if (this.activePromptStartedAtMs !== null) {
      recordBenchmarkDuration('permissionPrompt.resolved', this.activePromptStartedAtMs, {
        decision: response.decision,
        kind: this.activePromptKind,
        origin: this.activePromptOrigin,
        persist: response.persist === true,
        promptId: promptId ?? this.activePromptId,
      })
    }
    this.clearActivePrompt()
    if (respond) {
      void respond(response).catch((error) => {
        console.warn(`${LOG_PREFIX} respond failed`, error)
      })
    }
  }

  private clearActivePrompt(): void {
    this.activeRespond = null
    this.activeAnchor = null
    this.activePromptInFlight = false
    this.activePromptId = null
    this.activePromptKind = null
    this.activePromptOrigin = ''
    this.activePromptStartedAtMs = null
    this.nativeSource = null
    this.setPending(null)
  }

  private setPending(pending: PendingPermissionPrompt | null): void {
    if (this.pending === pending) return
    this.pending = pending
    for (const listener of this.listeners) listener()
    if (pending && this.activeAnchor) void this.maybeShowPopover()
  }
}
