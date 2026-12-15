import { traceClose, traceCloseWait } from '../../../windows/close-diagnostic-events'
import { BrowserSurfaceRegistry, type BrowserSurface } from './browser-surface-registry'
import type { SpacePresentationPreparation } from './profile-spaces-controller'
/** Presentation identity only. Tab/session ownership stays in Electron. */
export interface StableSpaceWindow {
  id: number
  isDestroyed(): boolean
  setBrowserWindowPresentationHost(host: StableSpaceWindow | null): boolean
  presentBrowserViewportSource(source: StableSpaceWindow): boolean
  prepareBrowserWindowPresentation(source: StableSpaceWindow): Promise<boolean>
  cancelBrowserWindowPresentationPreparation(): void
}

export interface StableSpaceLifecycle<W> {
  cancelSwitches(window: W): void
  ready(window: W): Promise<void>
  requestClose(window: W): Promise<boolean>
  hide(window: W): void
  show(window: W): void
  selected(window: W, persist: boolean): void
  rehost(window: W): void
  reportError(error: unknown): void
}

export class StableProfileSpacePresentation<W extends StableSpaceWindow> {
  private readonly removingMembers = new Set<number>()
  private readonly allowedCloses = new Set<number>()
  private readonly closeCancellations = new Map<BrowserSurface<W>, () => void>()
  private readonly deactivationListeners = new Map<W, Set<() => void>>()
  private readonly recoveries = new Map<BrowserSurface<W>, { target: W; cancel(): void }>()
  private readonly chromeRecovery = new WeakSet<W>()

  constructor(private readonly chrome: {
    present(source: W, target: W): boolean
    focus(target: W): void
  }, private readonly lifecycle?: StableSpaceLifecycle<W>,
  private readonly surfaces = new BrowserSurfaceRegistry<W>()) {}

  host(window: W): W { return this.surfaces.get(window.id)?.host ?? window }
  active(window: W): W { return this.surfaces.get(window.id)?.active ?? window }
  members(window: W): W[] { return [...(this.surfaces.get(window.id)?.members ?? [window])] }
  isNeutralHost(window: W): boolean {
    return this.isNeutralHostId(window.id)
  }
  isNeutralHostId(id: number): boolean {
    const surface = this.surfaces.get(id)
    return Boolean(surface?.neutral && surface.host.id === id)
  }

  /** A presentation-only window is never a profile/session member. Establish
   * this before the initial runtime loads or native chrome attaches. */
  createSurface(host: W, initial: W): void {
    if (host === initial || host.isDestroyed() || initial.isDestroyed()
      || this.surfaces.has(host.id) || this.surfaces.has(initial.id)) {
      throw new Error('Invalid presentation host or initial Space.')
    }
    if (!initial.setBrowserWindowPresentationHost(host)) throw new Error('Unable to attach the initial Space.')
    if (!host.presentBrowserViewportSource(initial)) {
      initial.setBrowserWindowPresentationHost(null)
      throw new Error('Unable to present the initial Space.')
    }
    const surface: BrowserSurface<W> = { id: host.id, host, active: initial, members: new Set([initial]),
      closing: null, neutral: true, revision: 0 }
    this.surfaces.set(host.id, surface)
    this.surfaces.set(initial.id, surface)
  }
  /** One-shot presentation invalidation, never a transfer of profile authority. */
  onDeactivated(window: W, listener: () => void): () => void {
    const listeners = this.deactivationListeners.get(window) ?? new Set<() => void>()
    this.deactivationListeners.set(window, listeners)
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0 && this.deactivationListeners.get(window) === listeners) {
        this.deactivationListeners.delete(window)
      }
    }
  }

  private notifyDeactivated(window: W): void {
    const listeners = this.deactivationListeners.get(window)
    this.deactivationListeners.delete(window)
    for (const listener of [...(listeners ?? [])]) {
      try { listener() }
      catch (error) { console.warn('[spaces] Deactivation listener failed', error) }
    }
  }
  isClosing(window: W): boolean { return Boolean(this.surfaces.get(window.id)?.closing) }
  isUncoordinatedBackingClose(window: W): boolean {
    const surface = this.surfaces.get(window.id)
    return Boolean(surface && surface.host !== window && !this.allowedCloses.has(window.id))
  }

  /** What a window is while its contents are leased to another window, or
   * null for a physical surface (a host, or a window with no surface). */
  backing(window: W): { host: W; active: boolean; closing: boolean; msSincePresented: number | null } | null {
    const surface = this.surfaces.get(window.id)
    if (!surface || surface.host === window) return null
    return { host: surface.host, active: surface.active === window, closing: Boolean(surface.closing),
      msSincePresented: surface.presentedAt === undefined ? null : Math.max(0, Date.now() - surface.presentedAt) }
  }

  /** A backing NSWindow has no user-facing content while its lease is held.
   * Dismiss an accidental reveal without retiring its tabs or changing Space. */
  dismissBackingWindow(window: W): void {
    const surface = this.surfaces.get(window.id)
    if (!surface || surface.host === window || !this.lifecycle) return
    this.lifecycle.hide(window)
    if (!surface.host.isDestroyed()) this.lifecycle.show(surface.host)
  }

  focusActive(window: W): void {
    const surface = this.surfaces.get(window.id)
    if (!surface || surface.closing || surface.host.isDestroyed()) return
    if (surface.active.isDestroyed()) { this.recoverActive(surface); return }
    if (this.chromeRecovery.has(surface.active)) {
      const target = surface.active
      try {
        this.lifecycle?.rehost(target)
        this.chromeRecovery.delete(target)
      } catch (error) { this.lifecycle?.reportError(error); return }
      if (surface.active !== target || target.isDestroyed() || surface.host.isDestroyed() || surface.closing) return
    }
    this.chrome.focus(surface.active)
  }

  private cancelRecovery(surface: BrowserSurface<W>): void {
    this.recoveries.get(surface)?.cancel()
  }

  /** A destroyed source cannot be used for an ordinary switch or rollback.
   * Keep its collection intact while the fork prepares a surviving document.
   * Never publish the replacement as active merely to make readiness work. */
  private recoverActive(surface: BrowserSurface<W>): void {
    const lifecycle = this.lifecycle
    if (!lifecycle || !surface.neutral || surface.closing || surface.host.isDestroyed()
      || !surface.active.isDestroyed() || this.recoveries.has(surface)) return
    const target = [...surface.members].find(member => !member.isDestroyed())
    if (!target) return
    const source = surface.active, revision = surface.revision, host = surface.host
    let nativePreparation = false, settleCancellation!: (value: false) => void
    const cancelled = new Promise<false>(resolve => { settleCancellation = resolve })
    const recovery = { target, cancel: () => {
      // Old continuations must never cancel a newer request on the same host.
      if (this.recoveries.get(surface) !== recovery) return
      this.recoveries.delete(surface)
      settleCancellation(false)
      if (nativePreparation && !host.isDestroyed()) host.cancelBrowserWindowPresentationPreparation()
    } }
    this.recoveries.set(surface, recovery)
    const current = () => this.recoveries.get(surface) === recovery
      && this.surfaces.get(host.id) === surface && this.surfaces.get(target.id) === surface
      && surface.active === source && surface.revision === revision && !surface.closing
      && !host.isDestroyed() && !target.isDestroyed()
    // Teardown and controller.forget run synchronously before this work starts.
    void Promise.resolve().then(async () => {
      if (!current()) return
      for (const member of surface.members) lifecycle.cancelSwitches(member)
      const ready = await Promise.race([lifecycle.ready(target).then(() => true), cancelled])
      if (!ready || !current()) return
      nativePreparation = true
      const prepared = await Promise.race([host.prepareBrowserWindowPresentation(target), cancelled])
      if (!current()) return
      if (!prepared) throw new Error('Could not prepare the surviving Space.')
      if (!host.presentBrowserViewportSource(target)) throw new Error('Could not present the surviving Space.')
      if (!current()) return
      this.surfaces.select(surface, target)
      surface.presentedAt = Date.now()
      // There is no live source to roll back to. Once native selection commits,
      // identity and persistence must reflect it even if optional chrome fails.
      this.chromeRecovery.add(target)
      let chromeFailed = false, chromeError: unknown
      try { lifecycle.rehost(target); this.chromeRecovery.delete(target) }
      catch (error) { chromeFailed = true; chromeError = error }
      if (surface.active !== target || target.isDestroyed() || host.isDestroyed() || surface.closing) return
      lifecycle.selected(target, true)
      if (chromeFailed) throw chromeError
      if (surface.active === target && !target.isDestroyed() && !host.isDestroyed()
        && !this.chromeRecovery.has(target)) this.chrome.focus(target)
    }).catch(error => {
      if (this.recoveries.get(surface) === recovery) lifecycle.reportError(error)
    }).finally(recovery.cancel).catch(error => {
      console.warn('[spaces] Recovery error reporting failed', error)
    })
  }
  interceptClose(window: W): boolean {
    const surface = this.surfaces.get(window.id)
    return Boolean(surface && surface.host === window && (surface.neutral || surface.members.size > 1)
      && !this.allowedCloses.has(window.id))
  }

  /** Called before a cold runtime loads or attaches native chrome. */
  attach(source: W, target: W): void {
    if (source.isDestroyed() || target.isDestroyed()) throw new Error('Space was closed.')
    const surface = this.surfaces.ensure(source)
    if (surface.closing) throw new Error('The browser surface is closing.')
    if (surface.host.isDestroyed()) throw new Error('The Space host was closed.')
    const existing = this.surfaces.get(target.id)
    if (existing) {
      if (existing !== surface) throw new Error('A Space cannot move between browser surfaces.')
      return
    }
    if (!target.setBrowserWindowPresentationHost(surface.host)) {
      throw new Error('Electron could not retain the complete Space in this window.')
    }
    this.surfaces.attach(source, target)
  }

  present(source: W, target: W): void {
    if (this.isClosing(source)) throw new Error('The browser surface is closing.')
    const surface = this.surfaces.get(source.id)
    if (surface?.active === source && !source.isDestroyed()) this.cancelRecovery(surface)
    this.commitPresentation(source, target)
  }

  /** The fork owns restoration, frame fences and resource protection. Product
   * selection/chrome/focus remain unchanged until the synchronous commit. */
  prepare(source: W, target: W): SpacePresentationPreparation {
    if (this.isClosing(source)) throw new Error('The browser surface is closing.')
    const surface = this.surfaces.get(source.id)
    if (surface?.active === source && !source.isDestroyed()) this.cancelRecovery(surface)
    return this.preparePresentation(source, target)
  }

  private preparePresentation(source: W, target: W): SpacePresentationPreparation {
    const surface = this.surfaces.get(source.id)
    if (!surface || this.surfaces.get(target.id) !== surface || surface.active !== source
      || surface.host.isDestroyed() || source.isDestroyed() || target.isDestroyed()) {
      throw new Error('The Space presentation is no longer available.')
    }
    const host = surface.host
    if (typeof host.prepareBrowserWindowPresentation !== 'function'
      || typeof host.cancelBrowserWindowPresentationPreparation !== 'function') {
      throw new Error('Same-window Spaces require the Electron window preparation API.')
    }
    return {
      ready: host.prepareBrowserWindowPresentation(target),
      cancel: () => { if (!host.isDestroyed()) host.cancelBrowserWindowPresentationPreparation() },
    }
  }

  private async prepareAndCommit(source: W, target: W): Promise<void> {
    const preparation = this.preparePresentation(source, target)
    try {
      if (!await preparation.ready) throw new Error('Electron cancelled the Space preparation.')
      this.commitPresentation(source, target)
    } finally { preparation.cancel() }
  }

  private commitPresentation(source: W, target: W): void {
    const surface = this.surfaces.get(source.id)
    if (!surface || this.surfaces.get(target.id) !== surface || surface.active !== source
      || surface.host.isDestroyed() || source.isDestroyed() || target.isDestroyed()) {
      throw new Error('The Space presentation is no longer available.')
    }
    if (source === target) return
    if (!surface.host.presentBrowserViewportSource(target)) throw new Error('Electron rejected the Space presentation.')
    try {
      if (!this.chrome.present(source, target)) throw new Error('Native chrome rejected the Space presentation.')
    } catch (error) {
      if (!surface.host.presentBrowserViewportSource(source)) {
        throw new Error('Unable to restore the previous Space presentation.', { cause: error })
      }
      throw error
    }
    this.surfaces.select(surface, target)
    surface.presentedAt = Date.now()
    // Both engine and chrome committed. Failed/rolled-back switches above must
    // not cancel source-owned prompts.
    this.notifyDeactivated(source)
    // Focus is post-commit. Failure must not roll back only half of the UI.
    try { this.chrome.focus(target) }
    catch (error) { console.warn('[spaces] Unable to focus the committed Space', error) }
  }

  /** Reveal the existing Space for confirmation without selecting the owner. */
  presentClosePrompt(window: W): ((accepted: boolean) => void) | null {
    const surface = this.surfaces.get(window.id)
    if (!surface?.closing || !this.allowedCloses.has(window.id) || !this.lifecycle) return null
    const closing = surface.closing
    this.lifecycle.show(surface.host)
    return accepted => {
      if (accepted && surface.closing === closing && !surface.host.isDestroyed()) this.lifecycle?.hide(surface.host)
    }
  }

  cancelClosePasses(): void {
    for (const cancel of [...this.closeCancellations.values()]) cancel()
  }

  /** Close ordinary runtimes first, host last. Never bypass native unload
   * cancellation. Already accepted closes remain closed if a later one vetoes. */
  close(window: W): Promise<boolean> {
    const surface = this.surfaces.get(window.id)
    if (!surface || !this.lifecycle) return Promise.reject(new Error('No retained browser surface.'))
    if (surface.closing) return surface.closing
    this.cancelRecovery(surface)
    const lifecycle = this.lifecycle
    let settleCancellation: (accepted: boolean) => void = () => {}
    const cancellation = new Promise<boolean>(resolve => { settleCancellation = resolve })
    const restore = () => {
      if (!surface.host.isDestroyed() && surface.active.isDestroyed()) {
        this.recoverActive(surface)
      }
      if (!surface.host.isDestroyed() && !surface.active.isDestroyed()) {
        lifecycle.selected(surface.active, true)
        lifecycle.show(surface.host)
      }
    }
    const cancel = () => {
      if (surface.closing !== pending) return
      traceClose('surface', { windowId: surface.host.id, stage: 'cancelled', pending: false })
      surface.closing = null
      for (const member of surface.members) this.allowedCloses.delete(member.id)
      this.allowedCloses.delete(surface.host.id)
      settleCancellation(false)
      try { restore() }
      catch (error) { console.warn('[spaces] Unable to restore cancelled close presentation', error) }
    }
    const current = () => surface.closing === pending
    const work = Promise.resolve().then(async () => {
      if (!current()) return false
      for (const member of surface.neutral ? surface.members : [surface.host]) lifecycle.cancelSwitches(member)
      lifecycle.hide(surface.host)
      const order = [...surface.members].filter(member => member !== surface.host && member !== surface.active)
      if (surface.active !== surface.host) order.push(surface.active)
      order.push(surface.host)
      for (const member of order) {
        if (!current()) return false
        if (member.isDestroyed()) continue
        if (surface.host.isDestroyed()) return false
        if (!surface.neutral || member !== surface.host) await traceCloseWait('surface-ready', member.id, () => lifecycle.ready(member))
        if (!current()) return false
        if (member.isDestroyed()) continue
        if (surface.host.isDestroyed()) return false
        this.allowedCloses.add(member.id)
        try {
          if (!await traceCloseWait('surface-close', member.id, () => lifecycle.requestClose(member))) return false
          if (!current()) return false
        } finally { if (current()) this.allowedCloses.delete(member.id) }
      }
      return true
    })
    const pending = Promise.race([work, cancellation]).finally(() => {
      if (this.closeCancellations.get(surface) === cancel) this.closeCancellations.delete(surface)
      if (!current()) return
      surface.closing = null
      // Successful teardown never changes the restore choice. A veto or
      // failure must leave the surviving window visible and usable.
      restore()
    })
    surface.closing = pending
    this.closeCancellations.set(surface, cancel)
    return pending
  }

  /** Delete one Space runtime, preserving the retained surface and native unload vetoes. */
  closeMember(window: W, prepareHost?: (host: W) => void): Promise<boolean> {
    const surface = this.surfaces.get(window.id)
    const lifecycle = this.lifecycle
    if (!lifecycle) return Promise.reject(new Error('Space lifecycle unavailable.'))
    if (!surface) return lifecycle.requestClose(window)
    if (surface.closing) return Promise.reject(new Error('The browser surface is closing.'))
    this.cancelRecovery(surface)
    const pending = Promise.resolve().then(async () => {
      for (const member of surface.neutral ? surface.members : [surface.host]) lifecycle.cancelSwitches(member)
      await traceCloseWait('member-ready', window.id, () => lifecycle.ready(window))
      const previous = surface.active
      if (surface.neutral && previous === window) {
        const next = [...surface.members].find(member => member !== window && !member.isDestroyed())
        if (!next) throw new Error('Close the browser surface to close its last Space.')
        await traceCloseWait('replacement-ready', next.id, () => lifecycle.ready(next))
        await traceCloseWait('replacement-presentation', next.id, () => this.prepareAndCommit(previous, next))
      }
      this.removingMembers.add(window.id)
      this.allowedCloses.add(window.id)
      try {
        const accepted = await traceCloseWait('member-close', window.id, () => lifecycle.requestClose(window))
        if (!accepted && surface.neutral && previous === window && !window.isDestroyed()) {
          await this.prepareAndCommit(surface.active, window)
        }
        return accepted
      }
      finally {
        this.allowedCloses.delete(window.id)
        this.removingMembers.delete(window.id)
      }
    }).finally(() => {
      if (surface.closing === pending) surface.closing = null
      if (!surface.host.isDestroyed() && surface.active.isDestroyed()) this.recoverActive(surface)
      if (!surface.host.isDestroyed() && !surface.active.isDestroyed()) {
        if (!surface.neutral) prepareHost?.(surface.host)
        lifecycle.selected(surface.active, true)
        // Retiring an inactive runtime must not resize, activate, hide/show,
        // or otherwise disturb the independent native host.
        if (!surface.neutral) lifecycle.show(surface.host)
      }
    })
    surface.closing = pending
    return pending
  }

  forget(window: W): void { this.closed(window.id) }

  /** Called synchronously at window teardown, before registry cleanup. Native
   * leases have already returned renderers home; repair app chrome and maps. */
  closed(windowId: number): { hostClosed: boolean; active: W | null; closing: boolean; preserveSurface?: boolean } | null {
    for (const window of [...this.deactivationListeners.keys()]) {
      if (window.id === windowId) this.notifyDeactivated(window)
    }
    const surface = this.surfaces.get(windowId)
    if (!surface) return null
    if (surface.host.id === windowId || surface.active.id === windowId
      || this.recoveries.get(surface)?.target.id === windowId) this.cancelRecovery(surface)
    const closing = Boolean(surface.closing)
    this.surfaces.delete(windowId)
    for (const member of surface.members) if (member.id === windowId) surface.members.delete(member)
    const hostClosed = surface.host.id === windowId
    if (surface.neutral && !hostClosed) {
      if (surface.active.id !== windowId && !surface.active.isDestroyed()) {
        // closeMember selects the survivor before native unload. Publish that
        // selection with the synchronous teardown notification as well: the
        // collection controller still names the retiring runtime until its
        // finally callback runs, and would otherwise discard its warm peers.
        const active = this.removingMembers.has(windowId) && !surface.active.isDestroyed()
          ? surface.active : null
        return { hostClosed: false, active, closing }
      }
      const next = [...surface.members].find(member => !member.isDestroyed())
      if (!next || surface.host.isDestroyed()) {
        if (!next && !closing && !surface.host.isDestroyed()) {
          void this.close(surface.host).catch(error => this.lifecycle?.reportError(error))
        }
        return { hostClosed: false, active: null, closing }
      }
      this.recoverActive(surface)
      return { hostClosed: false, active: null, closing, preserveSurface: true }
    }
    if (hostClosed && this.removingMembers.has(windowId) && surface.members.size) {
      const survivors = [...surface.members].filter(member => !member.isDestroyed())
      const replacement = survivors.includes(surface.active) ? surface.active : survivors[0]
      if (replacement) {
        try {
          // Electron returned the leases home at teardown. Acquire the new
          // engine host first, then publish its identity before any chrome
          // callback resolves profileSpaceHost(). The old host is destroyed.
          for (const member of survivors) {
            if (member !== replacement && !member.setBrowserWindowPresentationHost(replacement)) {
              throw new Error('Could not retain surviving Spaces in the replacement window.')
            }
          }
          surface.host = replacement
          surface.revision++
          this.surfaces.select(surface, replacement)
          for (const member of survivors) this.lifecycle?.rehost(member)
          return { hostClosed: false, active: replacement, closing }
        } catch (error) {
          // Keep every survivor recoverable if native lease acquisition fails.
          for (const member of survivors) this.surfaces.delete(member.id)
          for (const member of survivors) {
            member.setBrowserWindowPresentationHost(null)
          }
          for (const member of survivors) {
            this.lifecycle?.rehost(member)
            this.lifecycle?.show(member)
          }
          this.lifecycle?.reportError(error)
          return { hostClosed: true, active: null, closing }
        }
      }
    }
    if (hostClosed) {
      for (const member of surface.members) this.surfaces.delete(member.id)
      for (const member of surface.members) {
        if (member.isDestroyed()) continue
        try { this.lifecycle?.rehost(member) }
        catch (error) { this.lifecycle?.reportError(error) }
      }
      return { hostClosed: true, active: null, closing }
    } else if (surface.active.id === windowId) {
      this.surfaces.select(surface, surface.host)
      if (!surface.host.isDestroyed()) {
        try { this.lifecycle?.rehost(surface.host) }
        catch (error) { this.lifecycle?.reportError(error) }
      }
      return { hostClosed: false, active: surface.host, closing }
    }
    return { hostClosed: false, active: null, closing }
  }
}
