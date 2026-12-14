import type {
  BrowserWindowCommand, BrowserWindowEvent, BrowserWindowModel, BrowserWindowSnapshot,
} from './contracts'
import { WindowCapabilities, type CapabilityRegistration } from './capabilities'

/** The injected driver calls Electron/Chromium; it never implements a tab model. */
export interface BrowserWindowDriver {
  capabilities?: readonly CapabilityRegistration[]
  authorize?(command: BrowserWindowCommand): boolean
  /** Preserve an application's permission epoch across lazy service loading. */
  captureAuthorization?(command: BrowserWindowCommand): () => boolean
  read(): BrowserWindowModel
  observe(changed: () => void, closed: () => void): () => void
  execute(command: BrowserWindowCommand): Promise<unknown>
}

function same(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index++) {
      if (!same(left[index], right[index])) return false
    }
    return true
  }
  if (Array.isArray(right)) return false
  if (left instanceof Date || right instanceof Date) {
    return left instanceof Date && right instanceof Date && Object.is(left.getTime(), right.getTime())
  }
  const leftProto = Object.getPrototypeOf(left)
  const rightProto = Object.getPrototypeOf(right)
  if ((leftProto !== Object.prototype && leftProto !== null) || (rightProto !== Object.prototype && rightProto !== null)) {
    return JSON.stringify(left) === JSON.stringify(right)
  }
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const leftKeys = Object.keys(leftRecord)
  let definedLeft = 0
  for (let index = 0; index < leftKeys.length; index++) {
    const key = leftKeys[index]
    const value = leftRecord[key]
    if (value === undefined) continue
    definedLeft++
    if (!Object.prototype.hasOwnProperty.call(rightRecord, key)) return false
    if (!same(value, rightRecord[key])) return false
  }
  const rightKeys = Object.keys(rightRecord)
  let definedRight = 0
  for (let index = 0; index < rightKeys.length; index++) {
    if (rightRecord[rightKeys[index]] !== undefined) definedRight++
  }
  return definedLeft === definedRight
}
function immutable<T>(value: T): T {
  // Inputs here are freshly structured-cloned models or envelopes containing
  // our already-deep-frozen snapshots/descriptors. Do not walk them again.
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) immutable(child)
    Object.freeze(value)
  }
  return value
}

/** Electron window lifetime, not renderer document or adapter lifetime. */
export class BrowserWindowSession {
  readonly capabilities: WindowCapabilities
  private status: 'new' | 'running' | 'disposed' = 'new'
  private snapshot: BrowserWindowSnapshot | null = null
  private release: (() => void) | null = null
  private readonly listeners = new Set<(event: BrowserWindowEvent) => void>()
  private readonly queue: Array<() => void> = []
  private delivering = false
  private refreshing = false
  private refreshAgain = false

  constructor(private readonly driver: BrowserWindowDriver,
    private readonly onError: (error: unknown) => void = console.error,
    private readonly sessionId?: string) {
    this.capabilities = new WindowCapabilities(driver.capabilities)
  }

  start(): void {
    if (this.status === 'disposed') throw Error('Window session is disposed')
    if (this.status === 'running') return
    this.status = 'running'
    try {
      // Register before reading. Both calls execute on Electron's main loop;
      // no renderer handshake can interleave a lost initial native mutation.
      const release = this.driver.observe(this.refresh, () => this.dispose())
      if (this.status !== 'running') { release(); throw Error('Window closed during startup') }
      this.release = release
      this.refresh()
    } catch (error) { this.dispose(); throw error }
  }

  getSnapshot = (): BrowserWindowSnapshot => {
    if (this.status !== 'running' || !this.snapshot) throw Error('Window session is not running')
    return this.snapshot
  }

  /** Trusted presentation coordinators can flush queued native observations
   * before opening a revision-fenced surface. Ordinary tab commands use their
   * targeted native primitives and do not serialize the window through here. */
  synchronize(): BrowserWindowSnapshot {
    this.getSnapshot()
    this.refresh()
    return this.getSnapshot()
  }

  subscribe(listener: (event: BrowserWindowEvent) => void): () => void {
    const snapshot = this.getSnapshot()
    // Each subscription has independent lifetime even for an identical callback.
    const slot = (event: BrowserWindowEvent) => listener(event)
    this.listeners.add(slot)
    this.deliver(() => { if (this.listeners.has(slot)) slot({ type: 'snapshot', snapshot }) })
    return () => { this.listeners.delete(slot) }
  }

  async execute(command: BrowserWindowCommand): Promise<unknown> {
    this.getSnapshot()
    if (this.driver.authorize?.(command) === false) throw Error('Browser session is not authorized')
    const authorized = this.driver.captureAuthorization?.(command)
      ?? (() => this.driver.authorize?.(command) !== false)
    const result = command.type === 'capability'
      ? await this.capabilities.execute(command.capability, command.command, command.argument,
          () => this.status === 'running' && authorized())
      : await this.driver.execute(command)
    // Disposal is not cancellation of an operation that already reached native.
    if (this.status === 'running') this.refresh()
    return result
  }

  dispose(): void {
    if (this.status === 'disposed') return
    this.status = 'disposed'
    try { this.release?.() } catch (error) { this.reportError(error) }
    this.release = null
    this.listeners.clear()
    this.queue.length = 0
    try { this.capabilities.dispose() } catch (error) { this.reportError(error) }
  }

  private readonly refresh = (): void => {
    if (this.status !== 'running') return
    if (this.refreshing) { this.refreshAgain = true; return }
    this.refreshing = true
    try {
      do {
        this.refreshAgain = false
        const observed = this.driver.read()
        if (this.status !== 'running') return
        const previous = this.snapshot
        // Native observers can echo the state just read after a command. Compare
        // before allocating/freezing another whole window; revisions alone are
        // insufficient because page metadata may change independently.
        if (previous && same(previous.model, observed)) continue
        const oldStates = new Map(previous?.model.states.map(state => [state.id, state]))
        // Reuse only records from our own deeply frozen snapshot, after a full
        // value comparison. Native revisions do not cover all page metadata.
        // Cloning the changed records with the envelope preserves isolation
        // from the driver without copying every resident background tab.
        const retained = observed.states.map(state => {
          const old = oldStates.get(state.id)
          return old && same(old, state) ? old : null
        })
        const copied = structuredClone({ ...observed,
          states: observed.states.filter((_, index) => retained[index] === null) })
        const upserted = copied.states
        let changedIndex = 0
        const model = immutable({ ...copied,
          states: retained.map(state => state ?? upserted[changedIndex++]) })
        const snapshot = immutable({ sessionId: this.sessionId, capabilities: this.capabilities.descriptors,
          revision: (previous?.revision ?? 0) + 1, model })
        this.snapshot = snapshot
        if (!previous) continue
        const nextIds = new Set(model.ids)
        const event: BrowserWindowEvent = immutable({ type: 'change', change: {
          revision: snapshot.revision, previousRevision: previous.revision,
          nativeRevision: model.revision, layoutRevision: model.layoutRevision,
          activeTabId: model.activeTabId,
          upserted,
          removed: previous.model.ids.filter(id => !nextIds.has(id)),
          ...(!same(previous.model.ids, model.ids) ? { ids: model.ids } : {}),
          ...(!same(previous.model.groups, model.groups) ? { groups: model.groups } : {}),
          ...(!same(previous.model.layout, model.layout) ? { layout: model.layout } : {}),
        } })
        const targets = [...this.listeners]
        this.deliver(() => {
          for (const target of targets) if (this.listeners.has(target)) {
            try { target(event) } catch (error) { this.reportError(error) }
          }
        })
      } while (this.refreshAgain && this.status === 'running')
    } finally { this.refreshing = false }
  }

  private deliver(operation: () => void): void {
    this.queue.push(operation)
    if (this.delivering) return
    this.delivering = true
    try {
      while (this.queue.length && this.status === 'running') {
        try { this.queue.shift()?.() } catch (error) { this.reportError(error) }
      }
    } finally { this.delivering = false }
  }

  private reportError(error: unknown): void {
    // A diagnostic sink is not allowed to interrupt delivery or teardown.
    try { this.onError(error) } catch { /* The failing sink cannot report itself. */ }
  }
}
