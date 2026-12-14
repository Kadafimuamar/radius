import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  isProductAnalyticsNuxEvent,
  normalizeProductAnalyticsProperties,
  type ProductAnalyticsEvent,
  type ProductAnalyticsNuxEvent,
  type ProductAnalyticsNuxProperties,
} from '../../shared/product-analytics/contracts'

type Event = {
  event: ProductAnalyticsNuxEvent
  properties: ProductAnalyticsNuxProperties & { event_id: string; occurred_at: string }
}

const MAX_EVENTS = 512
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const OUTBOX_FILE = /^\d{13}-\d+-\d{6}-[a-f\d-]{36}\.json$/

/** Persist only normalized analytics data; account credentials never go to disk. */
export function createNuxAnalyticsOutbox(options: {
  path: string
  send: (item: Event, accessToken?: Promise<string | null>) => Promise<'sent' | 'retry' | 'rejected'>
  report: (reason: 'storage' | 'expired' | 'overflow' | 'rejected') => void
  retryMs?: number
}) {
  const queue: Array<{ file: string; item: Event }> = []
  let sequence = 0
  const liveAccessTokens = new Map<string, Promise<string | null>>()
  let loaded = false
  let draining = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let retryDelay = options.retryMs ?? 1_000

  const persist = (file: string, item: Event) => {
    const path = join(options.path, file)
    const tempPath = path + '.tmp'
    try {
      mkdirSync(options.path, { recursive: true, mode: 0o700 })
      writeFileSync(tempPath, JSON.stringify(item), { mode: 0o600 })
      renameSync(tempPath, path)
    } catch {
      options.report('storage')
    }
  }

  const removeFile = (file: string) => {
    try {
      rmSync(join(options.path, file), { force: true })
    } catch {
      options.report('storage')
    }
  }

  const load = () => {
    if (loaded) return
    loaded = true
    let files: string[]
    try {
      files = readdirSync(options.path).filter(file => OUTBOX_FILE.test(file)).sort()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') options.report('storage')
      return
    }
    for (const file of files) {
      try {
        const item: { event: ProductAnalyticsEvent; properties: ProductAnalyticsNuxProperties } =
          JSON.parse(readFileSync(join(options.path, file), 'utf8'))
        const eventId = item.properties?.event_id
        const occurredAt = item.properties?.occurred_at
        if (isProductAnalyticsNuxEvent(item.event) && eventId && file.endsWith(`-${eventId}.json`)
          && occurredAt && Number.isFinite(Date.parse(occurredAt))) {
          const properties = normalizeProductAnalyticsProperties(item.event, item.properties)
          if (properties && 'nux_run_id' in properties) {
            queue.push({ file, item: { event: item.event, properties: { ...properties, event_id: eventId, occurred_at: occurredAt } } })
            continue
          }
        }
        removeFile(file)
        options.report('storage')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') options.report('storage')
      }
    }
  }

  const drain = async () => {
    if (draining || timer) return
    draining = true
    try {
      while (queue.length > 0) {
        const { file, item } = queue[0]
        const id = item.properties.event_id
        if (Date.now() - Date.parse(item.properties.occurred_at) > MAX_AGE_MS) {
          queue.shift()
          liveAccessTokens.delete(id)
          removeFile(file)
          options.report('expired')
          continue
        }
        let result: Awaited<ReturnType<typeof options.send>>
        try {
          result = await options.send(item, liveAccessTokens.get(id))
        } catch {
          result = 'retry'
        }
        if (result === 'retry') {
          timer = setTimeout(() => {
            timer = undefined
            void drain()
          }, retryDelay)
          timer.unref?.()
          retryDelay = Math.min(60_000, retryDelay * 2)
          return
        }
        retryDelay = options.retryMs ?? 1_000
        queue.shift()
        liveAccessTokens.delete(id)
        removeFile(file)
        if (result === 'rejected') options.report('rejected')
      }
    } finally {
      draining = false
    }
  }

  return {
    start(): void {
      load()
      void drain()
    },
    enqueue(event: ProductAnalyticsNuxEvent, properties: ProductAnalyticsNuxProperties, accessToken?: Promise<string | null>): void {
      load()
      if (queue.length >= MAX_EVENTS) {
        options.report('overflow')
        return
      }
      const id = randomUUID()
      if (accessToken) liveAccessTokens.set(id, accessToken)
      const timestamp = Date.now()
      const file = `${timestamp}-${process.pid}-${String(++sequence).padStart(6, '0')}-${id}.json`
      const item = { event, properties: { ...properties, event_id: id, occurred_at: new Date(timestamp).toISOString() } }
      queue.push({ file, item })
      // One atomic file per event lets simultaneous processes write independently.
      persist(file, item)
      void drain()
    },
  }
}
