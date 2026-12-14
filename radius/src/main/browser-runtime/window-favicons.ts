import type { BrowserWindowModel } from '@inspector/browser-runtime'

export interface WindowFaviconPort {
  read(): BrowserWindowModel
  observe(changed: () => void): () => void
  observeImage(changed: (tabId: number) => void): () => void
  image(tabId: number): Promise<{ pageUrl: string; dataUrl: string }>
  changed(): void
}

/** Window-scoped presentation cache of Chromium pixels, never a network fetch.
 * Entries are fenced by navigation and request identity; a closed/transferred
 * tab cannot populate this window after its async lookup completes. */
export class WindowFaviconService {
  readonly images = new Map<number, string>()
  private readonly entries = new Map<number, { url: string; loading: boolean; materialized: boolean; request: object }>()
  private readonly off: Array<() => void> = []
  private disposed = false
  constructor(private readonly port: WindowFaviconPort) {}

  start(): void {
    if (this.disposed || this.off.length) return
    this.off.push(this.port.observe(() => this.sync()))
    this.off.push(this.port.observeImage(tabId => {
      const entry = this.entries.get(tabId)
      if (entry) this.load(tabId, entry)
    }))
    this.sync()
  }

  private sync(): void {
    if (this.disposed) return
    const model = this.port.read(), ids = new Set(model.ids)
    let changed = false
    for (const id of this.entries.keys()) {
      if (ids.has(id)) continue
      this.entries.delete(id)
      changed = this.images.delete(id) || changed
    }
    for (const tab of model.states) {
      const old = this.entries.get(tab.id), url = tab.url ?? '', loading = Boolean(tab.loading)
      const materialized = tab.materialized !== false
      if (old?.url === url && old.loading === loading && old.materialized === materialized) continue
      const entry = { url, loading, materialized, request: {} }
      this.entries.set(tab.id, entry)
      if (old?.url !== url) changed = this.images.delete(tab.id) || changed
      // The native cached-image API never materializes a lazy page. A restored
      // tab still needs its cached pixels when it arrives in another Space;
      // waiting for materialization leaves that Space's sidebar without an icon.
      // Product/internal icons remain synchronous, with no network fallback.
      if (/^https?:\/\//i.test(url)) this.load(tab.id, entry)
    }
    if (changed) this.port.changed()
  }

  private load(tabId: number, entry: { url: string; loading: boolean; request: object }): void {
    const request = entry.request = {}
    void Promise.resolve().then(() => this.port.image(tabId)).then(image => {
      if (this.disposed || this.entries.get(tabId) !== entry || entry.request !== request
        || this.port.read().states.find(tab => tab.id === tabId)?.url !== entry.url
        || image.pageUrl !== entry.url || !image.dataUrl.startsWith('data:image/png;base64,')
        || image.dataUrl.length > 192 * 1024 || this.images.get(tabId) === image.dataUrl) return
      this.images.set(tabId, image.dataUrl)
      this.port.changed()
    }).catch(() => { /* Missing/destroyed native image; the next image event retries. */ })
  }

  dispose(): void {
    this.disposed = true
    for (const off of this.off.splice(0)) off()
    this.entries.clear()
    this.images.clear()
  }
}
