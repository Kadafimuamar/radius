export interface PictureInPictureReturnRequest {
  isCurrent(): boolean
  observeInvalidation?(changed: () => void): () => void
  reveal(signal: AbortSignal, isCurrent: () => boolean): Promise<void>
}

export interface PictureInPictureReturnPort {
  id: number
  isDestroyed(): boolean
  capture(): PictureInPictureReturnRequest | null
  report(error: unknown): void
}

/** Only an explicit native PiP return action may reveal a background Space.
 * Neither ordinary page focus nor PiP close/automatic exit enters this path.
 * Resolve ownership at the click, because transfers retain the contents id. */
export class PictureInPictureReturnHandler {
  private pending: AbortController | null = null
  private disposed = false

  constructor(private readonly port: PictureInPictureReturnPort) {}

  handle(details: unknown): void {
    if (this.disposed || this.port.isDestroyed() || !details || typeof details !== 'object') return
    const value = details as Record<string, unknown>
    if ((value.type !== 'document' && value.type !== 'video') || value.role !== 'back-to-tab'
      || value.webContentsId !== this.port.id) return
    this.pending?.abort()
    const controller = this.pending = new AbortController()
    let request: PictureInPictureReturnRequest | null
    try { request = this.port.capture() }
    catch (error) { this.pending = null; this.port.report(error); return }
    if (!request) { this.pending = null; return }
    const current = () => !this.disposed && !controller.signal.aborted
      && !this.port.isDestroyed() && request.isCurrent()
    let stopObserving = () => {}
    const invalidated = () => {
      try { if (!current()) controller.abort() }
      catch (error) { controller.abort(); this.port.report(error) }
    }
    try { stopObserving = request.observeInvalidation?.(invalidated) ?? stopObserving }
    catch (error) { controller.abort(); this.pending = null; this.port.report(error); return }
    controller.signal.addEventListener('abort', () => stopObserving(), { once: true })
    void Promise.resolve().then(async () => {
      if (current()) await request.reveal(controller.signal, current)
    }).catch(error => {
      if (!controller.signal.aborted && !this.disposed && !this.port.isDestroyed()) this.port.report(error)
    }).finally(() => {
      stopObserving()
      if (this.pending === controller) this.pending = null
    })
  }

  dispose(): void {
    this.disposed = true
    this.pending?.abort()
    this.pending = null
  }
}
