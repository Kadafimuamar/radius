import { randomUUID } from 'node:crypto'
import { renameSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { writeJsonAtomic, writeUtf8File } from '@main/lib/encoding/safe-utf8'

type PreparedWrite = { commit(): void; discard(): Promise<void> }

async function prepareFile(path: string, contents: string): Promise<PreparedWrite> {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`)
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeUtf8File(temporary, contents)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  return {
    // The revision check and rename deliberately share one JS turn. Rare
    // synchronous profile edits must never be overwritten by an older async
    // write whose rename completes later. Bulk I/O stays off the UI thread.
    commit: () => renameSync(temporary, path),
    discard: () => rm(temporary, { force: true }),
  }
}

/** Latest-wins runtime metadata, not a new source of application state. */
export class DeferredJsonFile {
  private pending: string | (() => unknown) | null = null
  private revision = 0
  private scheduled: ReturnType<typeof setImmediate> | undefined
  private running: Promise<void> | null = null

  constructor(private readonly path: string,
    private readonly prepare: (path: string, contents: string) => Promise<PreparedWrite> = prepareFile,
    private readonly failed: (error: unknown) => void = error => console.warn('[persistence] Deferred runtime save failed', error)) {}

  schedule(value: unknown): void {
    // Snapshot before returning: callers may mutate their model during I/O.
    this.queue(`${JSON.stringify(value, null, 2)}\n`)
  }

  /** For authoritative models that can supply their latest state at flush.
   * Superseded input never builds or serializes an obsolete full snapshot. */
  scheduleSnapshot(snapshot: () => unknown): void {
    this.queue(snapshot)
  }

  private queue(pending: string | (() => unknown)): void {
    this.pending = pending
    this.revision++
    if (this.running || this.scheduled) return
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined
      void this.flush().catch(this.failed)
    })
  }

  replaceSynchronously(value: unknown): void {
    // Invalidate only after a successful explicit edit. If it fails, a pending
    // runtime save remains retryable instead of being silently discarded.
    writeJsonAtomic(this.path, value, { space: 2 })
    this.revision++
    this.pending = null
    if (this.scheduled) clearImmediate(this.scheduled)
    this.scheduled = undefined
  }

  flush(): Promise<void> {
    if (this.scheduled) clearImmediate(this.scheduled)
    this.scheduled = undefined
    if (this.running) return this.running
    const running = Promise.resolve().then(async () => {
      try {
        while (this.pending !== null) {
          const revision = this.revision
          let prepared: PreparedWrite
          try {
            const pending = this.pending
            const contents = typeof pending === 'function' ? `${JSON.stringify(pending(), null, 2)}\n` : pending
            // A snapshot getter can synchronously publish a newer revision.
            // Do not start I/O for that already-obsolete snapshot.
            if (revision !== this.revision) continue
            prepared = await this.prepare(this.path, contents)
          }
          catch (error) { if (revision !== this.revision) continue; throw error }
          try {
            if (revision === this.revision) {
              prepared.commit()
              this.pending = null
            }
          } finally { await prepared.discard() }
        }
      } finally { if (this.running === running) this.running = null }
    })
    this.running = running
    return running
  }
}

const files = new Map<string, DeferredJsonFile>()
function file(path: string): DeferredJsonFile {
  let writer = files.get(path)
  if (!writer) { writer = new DeferredJsonFile(path); files.set(path, writer) }
  return writer
}
export function scheduleJsonWrite(path: string, value: unknown): void { file(path).schedule(value) }
export function scheduleJsonSnapshot(path: string, snapshot: () => unknown): void { file(path).scheduleSnapshot(snapshot) }
export function replaceDeferredJsonFile(path: string, value: unknown): void { file(path).replaceSynchronously(value) }
export async function flushDeferredJsonWrites(): Promise<void> { await Promise.all([...files.values()].map(writer => writer.flush())) }
