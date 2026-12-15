import type { NativeBrowserShellTabsSource } from '@renderer/features/native-shell/native-browser-shell-tabs-source'
import type { OpenUrlInTabRequest } from '@shared/tabs/open-url-in-tab'

type PendingOpenUrlSource = Pick<NativeBrowserShellTabsSource, 'getSnapshot' | 'subscribe'>

export interface RendererPendingOpenUrlHost {
  available: () => boolean
  subscribe: (listener: (request: OpenUrlInTabRequest) => void) => () => void
  reportError?: (error: unknown) => void
}

interface PendingOpenUrlBinding {
  owner: object
  source: PendingOpenUrlSource
  unsubscribeSource: (() => void) | null
  unsubscribeHost: (() => void) | null
  installing: boolean
}

/** Owns main-to-renderer open-tab queuing independently of React readiness. */
export class RendererPendingOpenUrlService {
  private binding: PendingOpenUrlBinding | null = null
  private generation = 0
  private pending: OpenUrlInTabRequest[] = []
  private pendingOffset = 0
  private flushing = false
  private inFlight = 0

  constructor(
    private readonly host: RendererPendingOpenUrlHost = {
      available: () => typeof window !== 'undefined'
        && typeof window.browserShell?.onOpenUrlInTab === 'function',
      subscribe: (listener) => window.browserShell.onOpenUrlInTab(listener),
    },
  ) {}

  bind(owner: object, source: PendingOpenUrlSource): void {
    if (this.binding?.owner === owner && this.binding.source === source
      && (this.binding.installing || this.binding.unsubscribeHost)) {
      this.flush()
      return
    }
    const generation = ++this.generation
    this.stop()
    if (generation !== this.generation) return
    const binding: PendingOpenUrlBinding = {
      owner, source, unsubscribeSource: null, unsubscribeHost: null, installing: true,
    }
    this.binding = binding
    try {
      if (!this.host.available() || this.binding !== binding) return
      const unsubscribeSource = source.subscribe(() => {
        if (this.binding === binding) this.flush()
      })
      if (this.binding !== binding) { unsubscribeSource(); return }
      binding.unsubscribeSource = unsubscribeSource
      const unsubscribeHost = this.host.subscribe(request => {
        if (this.binding !== binding || !request?.url) return
        this.pending.push(request)
        this.flush()
      })
      if (this.binding !== binding) { unsubscribeHost(); return }
      binding.unsubscribeHost = unsubscribeHost
      binding.installing = false
      this.flush()
    } catch (error) {
      // A subscription may synchronously deliver its current pending intents.
      // Do not leave an installed source behind if later installation fails.
      if (this.binding === binding) {
        try { this.stop() } catch { /* Preserve the original installation error. */ }
      }
      throw error
    } finally {
      binding.installing = false
    }
  }

  release(owner: object): boolean {
    if (this.binding?.owner !== owner) return false
    this.generation++
    this.stop()
    return true
  }

  /** Product checkpoint admission must also stop producers before inspecting
   * this state. Releasing subscriptions does not cancel already-issued tabs. */
  getPendingActivity(): { queued: number; inFlight: number; dispatching: boolean } {
    return {
      queued: this.pending.length - this.pendingOffset,
      inFlight: this.inFlight,
      dispatching: this.flushing || this.binding?.installing === true,
    }
  }

  private readonly flush = (): void => {
    // Almost every tab notification has no pending intent. Avoid reading or
    // projecting the native source at all on this common path.
    if (this.flushing || this.pendingOffset === this.pending.length) return
    this.flushing = true
    try {
      while (this.pendingOffset < this.pending.length) {
        const binding = this.binding
        if (!binding || binding.installing) break
        const snapshot = binding.source.getSnapshot()
        if (this.binding !== binding) continue
        if (!snapshot.ready) break
        // Consume only this attempted command. A synchronous failure must not
        // drop the remaining tail or replay a possibly accepted native command.
        const request = this.pending[this.pendingOffset++]
        this.inFlight++
        let result: ReturnType<typeof snapshot.addTab>
        try { result = snapshot.addTab(request.url, request.active !== false) }
        catch (error) { this.inFlight--; throw error }
        void Promise.resolve(result).then(
          () => { this.inFlight-- },
          error => {
            this.inFlight--
            try {
              if (this.host.reportError) this.host.reportError(error)
              else console.error('[pending-open-url] Tab command failed', error)
            } catch { /* A diagnostics failure must not strand activity. */ }
          },
        )
      }
    } finally {
      if (this.pendingOffset) this.pending = this.pending.slice(this.pendingOffset)
      this.pendingOffset = 0
      this.flushing = false
    }
  }

  private stop(): void {
    const binding = this.binding
    this.binding = null
    if (!binding) return
    const cleanup = [binding.unsubscribeSource, binding.unsubscribeHost]
    binding.unsubscribeSource = null
    binding.unsubscribeHost = null
    let failed = false, failure: unknown
    for (const release of cleanup) {
      try { release?.() } catch (error) {
        if (!failed) { failed = true; failure = error }
      }
    }
    // The preload already handed these intents to this renderer. Rebinding
    // its tab runtime is not cancellation; keep them until a ready owner can
    // accept them. Renderer destruction naturally releases the whole service.
    if (failed) throw failure
  }
}

export const rendererPendingOpenUrlService = new RendererPendingOpenUrlService()
