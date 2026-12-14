import type { BrowserWindowEvent, BrowserWindowModel } from '@inspector/browser-runtime'

export interface WindowFaviconPort {
  read(): BrowserWindowModel
  /** Session delivery revision, not the native model/layout revision. */
  observationRevision?(): number
  observe(changed: (event?: BrowserWindowEvent) => void): () => void
  observeImage(changed: (tabId: number) => void): () => void
  image(tabId: number): Promise<{ pageUrl: string; dataUrl: string }>
  changed(): void
}

function readonlyImages(source: Map<number, string>): ReadonlyMap<number, string> {
  const view: ReadonlyMap<number, string> = {
    get size() { return source.size },
    get: key => source.get(key), has: key => source.has(key),
    entries: () => source.entries(), keys: () => source.keys(), values: () => source.values(),
    [Symbol.iterator]: () => source[Symbol.iterator](),
    forEach: (callback, thisArg) => source.forEach((value, key) => callback.call(thisArg, value, key, view)),
  }
  return Object.freeze(view)
}

/** Window-scoped presentation cache of Chromium pixels, never a network fetch.
 * Entries are fenced by navigation and request identity; a closed/transferred
 * tab cannot populate this window after its async lookup completes. */
export class WindowFaviconService {
  private readonly imageCache = new Map<number, string>()
  readonly images = readonlyImages(this.imageCache)
  private imageRevision = 0
  get revision(): number { return this.imageRevision }
  private readonly entries = new Map<number, { url: string; loading: boolean; materialized: boolean; request: object }>()
  private readonly off: Array<() => void> = []
  private disposed = false
  private model: BrowserWindowModel | undefined
  private observationRevision: number | undefined
  constructor(private readonly port: WindowFaviconPort) {}

  start(): void {
    if (this.disposed || this.off.length) return
    this.off.push(this.port.observe(event => this.sync(event)))
    this.off.push(this.port.observeImage(tabId => {
      const entry = this.entries.get(tabId)
      if (entry) this.load(tabId, entry)
    }))
    this.sync()
  }

  private sync(event?: BrowserWindowEvent): void {
    if (this.disposed) return
    const model = this.port.read(), revision = this.port.observationRevision?.()
    if (Object.isFrozen(model) && model === this.model) {
      this.observationRevision = revision
      return
    }
    const change = event?.type === 'change' ? event.change : undefined
    const sparse = Object.isFrozen(model) && this.model?.ids === model.ids
      && change?.tabOrderUnchanged === true && change.revision === revision
      && change.previousRevision === this.observationRevision
      && !change.ids && !change.removed.length
      && change.upserted.every(tab => this.entries.has(tab.id))
    let changed = false
    if (!sparse) {
      const ids = new Set(model.ids)
      for (const id of this.entries.keys()) {
        if (ids.has(id)) continue
        this.entries.delete(id)
        changed = this.imageCache.delete(id) || changed
      }
    }
    for (const tab of sparse && change ? change.upserted : model.states) {
      const old = this.entries.get(tab.id), url = tab.url ?? '', loading = Boolean(tab.loading)
      const materialized = tab.materialized !== false
      if (old?.url === url && old.loading === loading && old.materialized === materialized) continue
      const entry = { url, loading, materialized, request: {} }
      this.entries.set(tab.id, entry)
      if (old?.url !== url) changed = this.imageCache.delete(tab.id) || changed
      // The native cached-image API never materializes a lazy page. A restored
      // tab still needs its cached pixels when it arrives in another Space;
      // waiting for materialization leaves that Space's sidebar without an icon.
      // Product/internal icons remain synchronous, with no network fallback.
      if (/^https?:\/\//i.test(url)) this.load(tab.id, entry)
    }
    this.model = model
    this.observationRevision = revision
    if (changed) { this.imageRevision++; this.port.changed() }
  }

  private load(tabId: number, entry: { url: string; loading: boolean; request: object }): void {
    const request = entry.request = {}
    void Promise.resolve().then(() => this.port.image(tabId)).then(image => {
      if (this.disposed || this.entries.get(tabId) !== entry || entry.request !== request
        || image.pageUrl !== entry.url || !image.dataUrl.startsWith('data:image/png;base64,')
        || image.dataUrl.length > 192 * 1024 || this.images.get(tabId) === image.dataUrl) return
      const current = this.port.read()
      // The immutable model most recently consumed by sync already fenced this
      // entry. A changed model or mutable injected port still needs a fresh
      // ownership/navigation check before an asynchronous image can publish.
      if ((current !== this.model || !Object.isFrozen(current))
        && current.states.find(tab => tab.id === tabId)?.url !== entry.url) return
      this.imageCache.set(tabId, image.dataUrl)
      this.imageRevision++
      this.port.changed()
    }).catch(() => { /* Missing/destroyed native image; the next image event retries. */ })
  }

  dispose(): void {
    this.disposed = true
    for (const off of this.off.splice(0)) off()
    this.entries.clear()
    if (this.imageCache.size) { this.imageCache.clear(); this.imageRevision++ }
    this.model = undefined
    this.observationRevision = undefined
  }
}
