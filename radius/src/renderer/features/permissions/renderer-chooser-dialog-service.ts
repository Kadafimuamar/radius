import type { BrowserShellBrowserSurface } from '@shared/browser-surfaces/contracts'
import type {
  BrowserShellChooserCertificate,
  BrowserShellChooserDevice,
  BrowserShellChooserDialogRequest,
  BrowserShellChooserDialogResponse,
  BrowserShellChooserKind,
} from '@shared/choosers/contracts'

export interface RendererChooserPromptRequest {
  id: string
  kind: string
  origin: string
  framePath?: string[]
  payload: unknown
  defaultAction?: 'accept' | 'deny' | 'dismiss'
  timeoutMs?: number
  respond?: (response: unknown) => Promise<void>
}

export interface RendererChooserPromptUpdate {
  id: string
  kind: string
  payload: unknown
}

export interface RendererChooserPromptCancel {
  id: string
  kind?: string
  reason?: string
}

interface RendererChooserPromptEventTarget {
  addEventListener?: (type: string, listener: (event: unknown) => void) => void
  removeEventListener?: (type: string, listener: (event: unknown) => void) => void
}

export type RendererChooserDialogTarget = RendererChooserPromptEventTarget & {
  readonly id?: number
  readonly isDestroyed?: boolean
  readonly url?: string
  prompts?: RendererChooserPromptEventTarget & {
    onRequest?: (handler: (event: RendererChooserPromptRequest) => void) => () => void
  }
}

export interface RendererChooserDialogHost {
  available: () => boolean
  hide: (promptId: string) => Promise<void> | void
  show: (
    request: BrowserShellChooserDialogRequest,
  ) => Promise<BrowserShellChooserDialogResponse>
  update: (
    promptId: string,
    request: BrowserShellChooserDialogRequest,
  ) => Promise<void> | void
}

interface ChooserTargetBinding {
  id: number
  target: RendererChooserDialogTarget
  unsubscribe: () => void
}

interface ChooserSession {
  key: string
  promptId: string
  targetId: number
  prompt: RendererChooserPromptRequest
  request: BrowserShellChooserDialogRequest
  cancelled: boolean
}

const PROMPT_TO_CHOOSER_KIND: Record<string, BrowserShellChooserKind> = {
  'chooser-bluetooth': 'bluetooth-device',
  'chooser-usb': 'usb-device',
  'chooser-serial': 'serial-port',
  'chooser-hid': 'hid-device',
  'chooser-client-certificate': 'client-certificate',
}

const CHOOSER_BROWSER_SURFACE_TYPES = new Set([
  'bluetooth-device-chooser',
  'client-certificate-chooser',
  'hid-device-chooser',
  'serial-port-chooser',
  'usb-device-chooser',
])

const BROWSER_SURFACE_FOCUS_MODES = new Set([
  'dialog',
  'panel',
  'popover',
  'side-panel',
])

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function browserSurfaceFromPayload(
  payload: Record<string, unknown>,
): BrowserShellBrowserSurface | undefined {
  const surface = asRecord(payload.browserSurface)
  const type = stringValue(surface.type)
  if (!CHOOSER_BROWSER_SURFACE_TYPES.has(type)) return undefined

  const browserSurface: BrowserShellBrowserSurface = {
    type: type as BrowserShellBrowserSurface['type'],
  }
  const url = stringValue(surface.url)
  const permissionKind = stringValue(surface.permissionKind)
  const anchorHint = stringValue(surface.anchorHint)
  const focusMode = stringValue(surface.focusMode)
  const ownerTabId = numberValue(surface.ownerTabId)
  const ownerWindowId = numberValue(surface.ownerWindowId)
  const defaultWidth = numberValue(surface.defaultWidth)
  const defaultHeight = numberValue(surface.defaultHeight)
  const minWidth = numberValue(surface.minWidth)
  const minHeight = numberValue(surface.minHeight)
  const maxWidth = numberValue(surface.maxWidth)
  const maxHeight = numberValue(surface.maxHeight)

  if (url) browserSurface.url = url
  if (permissionKind) browserSurface.permissionKind = permissionKind
  if (anchorHint === 'chooser-chip') browserSurface.anchorHint = anchorHint
  if (BROWSER_SURFACE_FOCUS_MODES.has(focusMode)) {
    browserSurface.focusMode = focusMode as BrowserShellBrowserSurface['focusMode']
  }
  if (ownerTabId !== undefined) browserSurface.ownerTabId = ownerTabId
  if (ownerWindowId !== undefined) browserSurface.ownerWindowId = ownerWindowId
  if (defaultWidth !== undefined) browserSurface.defaultWidth = defaultWidth
  if (defaultHeight !== undefined) browserSurface.defaultHeight = defaultHeight
  if (minWidth !== undefined) browserSurface.minWidth = minWidth
  if (minHeight !== undefined) browserSurface.minHeight = minHeight
  if (maxWidth !== undefined) browserSurface.maxWidth = maxWidth
  if (maxHeight !== undefined) browserSurface.maxHeight = maxHeight
  if (typeof surface.closeOnBlur === 'boolean') {
    browserSurface.closeOnBlur = surface.closeOnBlur
  }
  if (typeof surface.closeOnEscape === 'boolean') {
    browserSurface.closeOnEscape = surface.closeOnEscape
  }
  return browserSurface
}

function devicesFromPayload(payload: Record<string, unknown>): BrowserShellChooserDevice[] {
  const rawDevices = Array.isArray(payload.devices) ? payload.devices : []
  return rawDevices
    .map((entry): BrowserShellChooserDevice | null => {
      const device = asRecord(entry)
      const deviceId = stringValue(device.deviceId)
      const name = stringValue(device.name) || stringValue(device.deviceName)
      if (!deviceId && !name) return null
      const metadata = asRecord(device.metadata)
      return {
        deviceId,
        name,
        ...(numberValue(device.vendorId) !== undefined
          ? { vendorId: numberValue(device.vendorId) }
          : {}),
        ...(numberValue(device.productId) !== undefined
          ? { productId: numberValue(device.productId) }
          : {}),
        ...(stringValue(device.serialNumber)
          ? { serialNumber: stringValue(device.serialNumber) }
          : {}),
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      }
    })
    .filter((device): device is BrowserShellChooserDevice => device !== null)
}

function certificatesFromPayload(
  payload: Record<string, unknown>,
): BrowserShellChooserCertificate[] {
  const rawCertificates = Array.isArray(payload.certificates) ? payload.certificates : []
  return rawCertificates
    .map((entry): BrowserShellChooserCertificate | null => {
      const certificate = asRecord(entry)
      const certIndex = numberValue(certificate.certIndex)
      if (certIndex === undefined) return null
      return {
        certIndex,
        subject: stringValue(certificate.subject),
        issuer: stringValue(certificate.issuer),
        validNotBefore: stringValue(certificate.validNotBefore),
        validNotAfter: stringValue(certificate.validNotAfter),
        serialNumber: stringValue(certificate.serialNumber),
        fingerprintSha256: stringValue(certificate.fingerprintSha256),
      }
    })
    .filter((certificate): certificate is BrowserShellChooserCertificate => certificate !== null)
}

export function chooserRequestFromPrompt(
  prompt: RendererChooserPromptRequest,
): BrowserShellChooserDialogRequest | null {
  const kind = PROMPT_TO_CHOOSER_KIND[String(prompt.kind || '')]
  if (!kind) return null
  const payload = asRecord(prompt.payload)
  const common = {
    promptId: String(prompt.id || ''),
    kind,
    origin: stringValue(payload.origin) || String(prompt.origin || ''),
    browserSurface: browserSurfaceFromPayload(payload),
  }
  if (kind === 'client-certificate') {
    return {
      ...common,
      certificates: certificatesFromPayload(payload),
      host: stringValue(payload.host),
      port: numberValue(payload.port),
    }
  }
  return {
    ...common,
    devices: devicesFromPayload(payload),
  }
}

export function chooserRequestFromUpdate(
  previous: BrowserShellChooserDialogRequest,
  update: RendererChooserPromptUpdate,
): BrowserShellChooserDialogRequest {
  const payload = asRecord(update.payload)
  if (previous.kind === 'client-certificate') return previous
  return {
    ...previous,
    browserSurface: browserSurfaceFromPayload(payload) ?? previous.browserSurface,
    devices: devicesFromPayload(payload),
  }
}

function eventDetail<T>(event: Event | T): T {
  const maybeCustomEvent = event as CustomEvent<T>
  return (maybeCustomEvent.detail ?? event) as T
}

export function chooserPromptResponse(
  request: BrowserShellChooserDialogRequest,
  response: BrowserShellChooserDialogResponse,
): unknown {
  if (request.kind === 'client-certificate') {
    return {
      certIndex: response.action === 'select-certificate' ? response.certIndex : null,
    }
  }
  return {
    deviceId: response.action === 'select-device' ? response.deviceId : null,
  }
}

function createWindowRendererChooserDialogHost(): RendererChooserDialogHost {
  return {
    available: () => typeof window.browserShell?.showChooserDialog === 'function',
    hide: (promptId) => window.browserShell?.hideChooserDialog?.(promptId),
    show: (request) => {
      const showChooserDialog = window.browserShell?.showChooserDialog
      return typeof showChooserDialog === 'function'
        ? showChooserDialog(request)
        : Promise.resolve({ action: 'cancel' })
    },
    update: (promptId, request) => (
      window.browserShell?.updateChooserDialog?.(promptId, request)
    ),
  }
}

/**
 * Window-lifetime chooser coordinator for native-hosted Chromium panes.
 *
 * Electron remains authoritative for prompt identity and completion. This
 * service only owns renderer observation, one serialized presentation queue,
 * target replacement, and cancellation. It intentionally has no React or DOM
 * geometry dependency.
 */
export class RendererChooserDialogService {
  private started = false
  private desiredTargets: RendererChooserDialogTarget[] = []
  private readonly targetBindings = new Map<RendererChooserDialogTarget, ChooserTargetBinding>()
  private readonly sessions = new Map<string, ChooserSession>()
  private readonly queue: string[] = []
  private activeKey: string | null = null
  private nextTargetId = 1

  constructor(
    private readonly host: RendererChooserDialogHost = createWindowRendererChooserDialogHost(),
  ) {}

  start(): void {
    if (this.started) return
    this.started = true
    this.reconcileTargets()
  }

  stop(): void {
    if (!this.started && this.targetBindings.size === 0 && this.sessions.size === 0) return
    this.started = false
    for (const binding of this.targetBindings.values()) binding.unsubscribe()
    this.targetBindings.clear()
    this.desiredTargets = []

    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    this.queue.length = 0
    this.activeKey = null
    for (const session of sessions) {
      session.cancelled = true
      void this.host.hide(session.promptId)
      void session.prompt.respond?.(
        chooserPromptResponse(session.request, { action: 'cancel' }),
      )
    }
  }

  updateTargets(targets: readonly (RendererChooserDialogTarget | null | undefined)[]): void {
    const seen = new Set<RendererChooserDialogTarget>()
    this.desiredTargets = targets.filter((target): target is RendererChooserDialogTarget => {
      if (!target || target.isDestroyed || seen.has(target)) return false
      seen.add(target)
      return true
    })
    if (this.started) this.reconcileTargets()
  }

  private reconcileTargets(): void {
    const desired = new Set(this.desiredTargets)
    for (const [target, binding] of this.targetBindings) {
      if (desired.has(target)) continue
      binding.unsubscribe()
      this.targetBindings.delete(target)
      this.cancelTargetSessions(binding.id, true)
    }
    for (const target of this.desiredTargets) {
      if (this.targetBindings.has(target)) continue
      const binding = this.subscribeTarget(target)
      if (binding) this.targetBindings.set(target, binding)
    }
  }

  private subscribeTarget(target: RendererChooserDialogTarget): ChooserTargetBinding | null {
    const targetId = this.nextTargetId++
    const promptTarget = target.prompts
    const namespaceTarget = promptTarget?.addEventListener && promptTarget.removeEventListener
      ? promptTarget
      : null
    const requestTarget = namespaceTarget ?? target
    const updateTarget = namespaceTarget ?? target
    const unsubscribers: Array<() => void> = []

    const handleRequest = (event: unknown): void => {
      this.handleRequest(targetId, event)
    }
    const handleUpdate = (event: unknown): void => {
      this.handleUpdate(targetId, event)
    }
    const handleCancel = (event: unknown): void => {
      this.handleCancel(targetId, event)
    }

    if (requestTarget.addEventListener && requestTarget.removeEventListener) {
      const requestEvent = namespaceTarget ? 'request' : 'prompt-request'
      requestTarget.addEventListener(requestEvent, handleRequest)
      unsubscribers.push(() => requestTarget.removeEventListener?.(requestEvent, handleRequest))
    } else if (typeof promptTarget?.onRequest === 'function') {
      unsubscribers.push(promptTarget.onRequest(handleRequest))
    } else {
      return null
    }

    if (updateTarget.addEventListener && updateTarget.removeEventListener) {
      const updateEvent = namespaceTarget ? 'update' : 'prompt-update'
      const cancelEvent = namespaceTarget ? 'cancel' : 'prompt-cancelled'
      updateTarget.addEventListener(updateEvent, handleUpdate)
      updateTarget.addEventListener(cancelEvent, handleCancel)
      unsubscribers.push(
        () => updateTarget.removeEventListener?.(updateEvent, handleUpdate),
        () => updateTarget.removeEventListener?.(cancelEvent, handleCancel),
      )
    }

    return {
      id: targetId,
      target,
      unsubscribe: () => {
        for (const unsubscribe of unsubscribers.splice(0)) unsubscribe()
      },
    }
  }

  private sessionKey(targetId: number, promptId: string): string {
    return `${targetId}:${promptId}`
  }

  private handleRequest(targetId: number, event: unknown): void {
    const prompt = eventDetail<RendererChooserPromptRequest>(
      event as Event | RendererChooserPromptRequest,
    )
    const request = chooserRequestFromPrompt(prompt)
    if (!request) return
    const promptId = request.promptId || String(prompt.id || '')
    if (!promptId) {
      void prompt.respond?.(chooserPromptResponse(request, { action: 'cancel' }))
      return
    }

    if (!this.host.available()) {
      void prompt.respond?.(chooserPromptResponse(request, { action: 'cancel' }))
      return
    }

    const key = this.sessionKey(targetId, promptId)
    const existing = this.sessions.get(key)
    if (existing) this.cancelSession(existing, true)
    const session: ChooserSession = {
      key,
      promptId,
      targetId,
      prompt,
      request: { ...request, promptId },
      cancelled: false,
    }
    this.sessions.set(key, session)
    this.queue.push(key)
    this.presentNext()
  }

  private handleUpdate(targetId: number, event: unknown): void {
    const update = eventDetail<RendererChooserPromptUpdate>(
      event as Event | RendererChooserPromptUpdate,
    )
    const promptId = String(update.id || '')
    const session = this.sessions.get(this.sessionKey(targetId, promptId))
    if (!session || session.cancelled) return
    session.request = chooserRequestFromUpdate(session.request, update)
    if (this.activeKey === session.key) {
      void this.host.update(promptId, session.request)
    }
  }

  private handleCancel(targetId: number, event: unknown): void {
    const cancel = eventDetail<RendererChooserPromptCancel>(
      event as Event | RendererChooserPromptCancel,
    )
    const promptId = String(cancel.id || '')
    const session = this.sessions.get(this.sessionKey(targetId, promptId))
    if (!session) return
    this.cancelSession(session, false)
  }

  private cancelTargetSessions(targetId: number, respond: boolean): void {
    for (const session of [...this.sessions.values()]) {
      if (session.targetId === targetId) this.cancelSession(session, respond)
    }
  }

  private cancelSession(session: ChooserSession, respond: boolean): void {
    if (session.cancelled) return
    session.cancelled = true
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key)
    const queueIndex = this.queue.indexOf(session.key)
    if (queueIndex >= 0) this.queue.splice(queueIndex, 1)
    if (this.activeKey === session.key) {
      this.activeKey = null
      void this.host.hide(session.promptId)
    }
    if (respond) {
      void session.prompt.respond?.(
        chooserPromptResponse(session.request, { action: 'cancel' }),
      )
    }
    this.presentNext()
  }

  private presentNext(): void {
    if (!this.started || this.activeKey) return
    while (this.queue.length > 0) {
      const key = this.queue.shift()
      if (!key) continue
      const session = this.sessions.get(key)
      if (!session || session.cancelled) continue

      this.activeKey = key

      void this.host.show(session.request)
        .then((response) => {
          if (session.cancelled || !this.started) return
          return session.prompt.respond?.(chooserPromptResponse(session.request, response))
        })
        .catch(() => {
          if (session.cancelled || !this.started) return
          void session.prompt.respond?.(
            chooserPromptResponse(session.request, { action: 'cancel' }),
          )
        })
        .finally(() => {
          if (this.sessions.get(key) === session) this.sessions.delete(key)
          if (this.activeKey === key) this.activeKey = null
          this.presentNext()
        })
      return
    }
  }
}

export const rendererChooserDialogService = new RendererChooserDialogService()
