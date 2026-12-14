import { Worker } from 'node:worker_threads'
import { AppContractError, type AppWorkerExecutor, type AppWorkerInput, type JsonObject, type JsonValue } from '../../../shared/apps/contract.ts'

/** Host policy ceilings. Callers can narrow these, never increase them. */
export const APP_WORKER_LIMITS = Object.freeze({
  // Separate from the QuickJS live heap: also bounds allocator fragmentation,
  // Emscripten state, and temporary module/bridge buffers outside that heap.
  wasmMemoryBytes: 64 * 1024 * 1024,
  memoryLimitBytes: 32 * 1024 * 1024,
  stackBytes: 512 * 1024,
  cpuMs: 2_000,
  wallTimeMs: 120_000,
  pendingJobs: 10_000,
  hostCalls: 256,
  pendingHostCalls: 16,
  inputBytes: 128 * 1024,
  metadataBytes: 128 * 1024,
  outputBytes: 2 * 1024 * 1024,
  hostRequestBytes: 128 * 1024,
  hostResponseBytes: 2 * 1024 * 1024,
  totalHostBytes: 8 * 1024 * 1024,
  moduleCount: 256,
  moduleBytes: 8 * 1024 * 1024,
  totalModuleBytes: 16 * 1024 * 1024,
})
export type AppWorkerLimits = { -readonly [K in keyof typeof APP_WORKER_LIMITS]: number }
export interface QuickJsAppWorkerExecutorOptions {
  /** Trusted embedding/test option, never taken from an app manifest. */
  workerUrl?: URL
  limits?: Partial<AppWorkerLimits>
}
export interface AppWorkerLaunchData {
  modules: Record<string, string>
  entry: string
  exportName: string
  inputJson: string
  metadataJson: string
  deadlineMs: number
  limits: AppWorkerLimits
}
export type AppWorkerMessage =
  | { type: 'call'; id: number; method: string; json: string }
  | { type: 'result'; json: string }
  | { type: 'error'; code: string; message: string }
export interface AppWorkerReply { type: 'reply'; id: number; json: string }

const METHOD = /^[a-z][a-zA-Z0-9_.-]{0,127}$/
const PACKAGE_PATH = /^(?:[a-zA-Z0-9_@-][a-zA-Z0-9_.@-]*\/)*[a-zA-Z0-9_@-][a-zA-Z0-9_.@-]*\.[cm]?js$/
const invalid = (message: string) => new AppContractError('INVALID_ARGUMENT', message)
const exceeded = (message: string) => new AppContractError('LIMIT_EXCEEDED', message)
const cancellation = (signal: AbortSignal) => signal.reason instanceof AppContractError && signal.reason.code === 'DEADLINE_EXCEEDED'
  ? new AppContractError('DEADLINE_EXCEEDED', 'App worker deadline exceeded')
  : new AppContractError('CANCELLED', 'App worker cancelled')

/** Encode data without invoking toJSON/getters or silently dropping non-JSON values. */
function encodeJson(value: unknown, maxBytes: number): string {
  const chunks: string[] = []
  const ancestors = new Set<object>()
  let bytes = 0
  let nodes = 0
  const append = (text: string) => {
    bytes += Buffer.byteLength(text)
    if (bytes > maxBytes) throw exceeded('Worker JSON byte limit exceeded')
    chunks.push(text)
  }
  const visit = (item: unknown, depth: number): void => {
    if (depth > 64 || ++nodes > 100_000) throw exceeded('Worker JSON complexity limit exceeded')
    if (item === null || typeof item === 'boolean') { append(String(item)); return }
    if (typeof item === 'number' && Number.isFinite(item)) { append(JSON.stringify(item)); return }
    if (typeof item === 'string') {
      if (item.length > maxBytes) throw exceeded('Worker JSON byte limit exceeded')
      append(JSON.stringify(item)); return
    }
    if (typeof item !== 'object' || item === null) throw invalid('Worker values must be finite JSON')
    const array = Array.isArray(item)
    const prototype = Object.getPrototypeOf(item)
    if (prototype !== null && prototype !== (array ? Array.prototype : Object.prototype)) throw invalid('Worker values must be plain JSON')
    if (ancestors.has(item) || Object.getOwnPropertySymbols(item).length) throw invalid('Worker values must be acyclic JSON')
    ancestors.add(item)
    if (array) {
      if (item.length > 100_000) throw exceeded('Worker JSON complexity limit exceeded')
      append('[')
      for (let index = 0; index < item.length; index++) {
        if (index) append(',')
        const property = Object.getOwnPropertyDescriptor(item, String(index))
        if (!property || !('value' in property)) throw invalid('Worker JSON cannot contain holes or accessors')
        visit(property.value, depth + 1)
      }
      append(']')
    } else {
      append('{')
      let index = 0
      for (const key of Object.keys(item)) {
        const property = Object.getOwnPropertyDescriptor(item, key)
        if (!property || !('value' in property)) throw invalid('Worker JSON cannot contain accessors')
        if (index++) append(',')
        if (key.length > maxBytes) throw exceeded('Worker JSON byte limit exceeded')
        append(JSON.stringify(key)); append(':'); visit(property.value, depth + 1)
      }
      append('}')
    }
    ancestors.delete(item)
  }
  visit(value, 0)
  return chunks.join('')
}

function parseJson(json: unknown, maxBytes: number): JsonValue {
  if (typeof json !== 'string') throw invalid('Invalid worker JSON transport')
  if (json.length > maxBytes || Buffer.byteLength(json) > maxBytes) throw exceeded('Worker JSON byte limit exceeded')
  let value: unknown
  try { value = JSON.parse(json) } catch { throw invalid('Invalid worker JSON') }
  // Enforce finite values and depth even on messages from the isolated thread.
  encodeJson(value, maxBytes)
  return value as JsonValue
}

function prepare(input: AppWorkerInput, policy: AppWorkerLimits): AppWorkerLaunchData {
  const limits = { ...policy }
  if (input.memoryLimitBytes !== undefined) {
    if (!Number.isSafeInteger(input.memoryLimitBytes) || input.memoryLimitBytes <= 0 || input.memoryLimitBytes > limits.memoryLimitBytes) throw exceeded('Invalid worker memory limit')
    limits.memoryLimitBytes = input.memoryLimitBytes
  }
  if (!Number.isSafeInteger(input.deadlineMs)) throw invalid('Worker deadlineMs must be an absolute epoch-millisecond deadline')
  const deadlineMs = Math.min(input.deadlineMs, Date.now() + limits.wallTimeMs)
  if (deadlineMs <= Date.now()) throw new AppContractError('DEADLINE_EXCEEDED', 'App worker deadline exceeded')
  if (typeof input.entry !== 'string' || input.entry.length > 512 || !PACKAGE_PATH.test(input.entry)) throw invalid('Invalid packaged worker entry')
  if (typeof input.exportName !== 'string' || !/^[a-zA-Z_$][\w$]{0,127}$/.test(input.exportName)) throw invalid('Invalid worker export name')
  const entries = Object.entries(input.modules)
  if (entries.length > limits.moduleCount) throw exceeded('Worker module count limit exceeded')
  const modules: Record<string, string> = Object.create(null)
  let total = 0
  for (const [name, source] of entries) {
    if (name.length > 512 || !PACKAGE_PATH.test(name) || typeof source !== 'string') throw invalid('Invalid packaged worker module')
    if (source.length > limits.moduleBytes) throw exceeded('Worker module byte limit exceeded')
    const size = Buffer.byteLength(source)
    total += size + Buffer.byteLength(name)
    if (size > limits.moduleBytes || total > limits.totalModuleBytes) throw exceeded('Worker module byte limit exceeded')
    modules[name] = source
  }
  if (!Object.hasOwn(modules, input.entry)) throw invalid('Worker entry is not in the provided package')
  if (!input.input || Array.isArray(input.input) || typeof input.input !== 'object') throw invalid('Worker input must be a JSON object')
  return {
    modules, entry: input.entry, exportName: input.exportName, deadlineMs, limits,
    inputJson: encodeJson(input.input, limits.inputBytes),
    metadataJson: encodeJson(input.metadata, limits.metadataBytes),
  }
}

/**
 * Disposable QuickJS/WASM isolate, supervised from outside its event loop.
 * The callback must recheck grants/cancellation at each effect boundary: stopping
 * a worker cannot undo a host effect already dispatched by that callback.
 *
 * Build worker-thread.ts into app-worker.cjs next to the main bundle, with the
 * QuickJS core and singlefile variant bundled (only node built-ins external).
 * There is deliberately no source/Node/vm fallback if this asset is missing.
 */
export class QuickJsAppWorkerExecutor implements AppWorkerExecutor {
  private readonly workerUrl: URL
  private readonly limits: AppWorkerLimits
  private active = 0

  constructor(options: QuickJsAppWorkerExecutorOptions = {}) {
    this.workerUrl = options.workerUrl ?? new URL('./app-worker.cjs', import.meta.url)
    this.limits = { ...APP_WORKER_LIMITS }
    for (const [key, value] of Object.entries(options.limits ?? {})) {
      if (!Object.hasOwn(APP_WORKER_LIMITS, key) || !Number.isSafeInteger(value) || value <= 0 || value > APP_WORKER_LIMITS[key as keyof AppWorkerLimits]) throw exceeded(`Invalid worker limit: ${key}`)
      if (key === 'wasmMemoryBytes' && (value < 16 * 1024 * 1024 || value % 65536 !== 0)) throw exceeded('WASM memory requires at least 16 MiB in whole WASM pages')
      this.limits[key as keyof AppWorkerLimits] = value
    }
  }

  /** Includes workers being terminated; zero means their exits were observed. */
  get activeWorkerCount(): number { return this.active }

  async execute(input: AppWorkerInput, call: (method: string, input: JsonObject) => Promise<JsonValue>, signal: AbortSignal): Promise<JsonValue> {
    if (signal.aborted) throw cancellation(signal)
    const data = prepare(input, this.limits)
    let worker: Worker
    try {
      worker = new Worker(this.workerUrl, {
        workerData: data,
        // Do not inherit preload/loader flags or the parent's credential-bearing environment.
        execArgv: [], env: {},
        resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
      })
    } catch {
      throw new AppContractError('CAPABILITY_UNAVAILABLE', 'The bundled app worker is unavailable')
    }
    this.active++
    return new Promise<JsonValue>((resolve, reject) => {
      let stopping = false
      let calls = 0
      let traffic = 0
      const pending = new Set<number>()
      const finish = (error?: AppContractError, result?: JsonValue) => {
        if (stopping) return
        stopping = true // Revoke message/callback authority BEFORE awaiting termination.
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        worker.removeListener('message', onMessage)
        pending.clear()
        void worker.terminate().then(() => {
          this.active--
          if (error) reject(error)
          else if (result === undefined) reject(invalid('App worker returned no result'))
          else resolve(result)
        }, () => {
          // Do not report a stopped run (or decrement the observed-live count).
          reject(new AppContractError('EFFECT_UNKNOWN', 'Could not confirm app worker termination'))
        })
      }
      const abort = () => finish(cancellation(signal))
      const timer = setTimeout(() => finish(new AppContractError('DEADLINE_EXCEEDED', 'App worker deadline exceeded')), Math.max(1, data.deadlineMs - Date.now()))
      const live = () => {
        if (stopping) return false
        if (signal.aborted) { abort(); return false }
        if (Date.now() >= data.deadlineMs) { finish(new AppContractError('DEADLINE_EXCEEDED', 'App worker deadline exceeded')); return false }
        return true
      }
      const charge = (json: string) => {
        traffic += Buffer.byteLength(json)
        if (traffic > data.limits.totalHostBytes) throw exceeded('Worker host traffic limit exceeded')
      }
      const reply = (id: number, envelope: JsonObject) => {
        if (!live() || !pending.has(id)) return
        try {
          const json = encodeJson(envelope, data.limits.hostResponseBytes)
          charge(json)
          pending.delete(id)
          worker.postMessage({ type: 'reply', id, json } satisfies AppWorkerReply)
        } catch (error) {
          finish(error instanceof AppContractError ? error : invalid('Invalid host response'))
        }
      }
      const onMessage = (message: AppWorkerMessage) => {
        if (!live()) return
        try {
          if (!message || typeof message !== 'object') throw invalid('Invalid worker message')
          if (message.type === 'result') {
            if (pending.size) throw invalid('App handler left host operations pending')
            finish(undefined, parseJson(message.json, data.limits.outputBytes))
          } else if (message.type === 'error') {
            // Codes are result data, never evidence of caller identity or grants.
            const code = typeof message.code === 'string' && /^[A-Z_]{1,64}$/.test(message.code) ? message.code : 'INVALID_ARGUMENT'
            finish(new AppContractError(code, typeof message.message === 'string' ? message.message.slice(0, 512) : 'App worker failed'))
          } else if (message.type === 'call') {
            if (!Number.isSafeInteger(message.id) || message.id !== calls + 1 || typeof message.method !== 'string' || !METHOD.test(message.method)) throw invalid('Invalid worker host request')
            if (++calls > data.limits.hostCalls || pending.size >= data.limits.pendingHostCalls) throw exceeded('Worker host request limit exceeded')
            const value = parseJson(message.json, data.limits.hostRequestBytes)
            if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid('Host request must be a JSON object')
            charge(message.json)
            pending.add(message.id)
            // This microtask also covers callbacks that throw synchronously.
            void Promise.resolve().then(() => live() ? call(message.method, value as JsonObject) : null).then(
              (value) => reply(message.id, { ok: true, value }),
              (error: unknown) => {
                if (!live()) return
                reply(message.id, { ok: false, error: {
                  code: error instanceof AppContractError ? error.code.slice(0, 128) : 'CAPABILITY_UNAVAILABLE',
                  // Never expose native stack traces or arbitrary host exception details.
                  message: error instanceof AppContractError ? error.message.slice(0, 512) : 'Host operation failed',
                } })
              },
            )
          } else throw invalid('Unknown worker message')
        } catch (error) {
          finish(error instanceof AppContractError ? error : invalid('Invalid worker transport'))
        }
      }
      worker.on('message', onMessage)
      worker.once('error', (error: Error & { code?: string }) => finish(new AppContractError(error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'LIMIT_EXCEEDED' : 'CAPABILITY_UNAVAILABLE', 'Isolated app worker failed')))
      worker.once('exit', () => { if (!stopping) finish(new AppContractError('CAPABILITY_UNAVAILABLE', 'App worker exited without a result')) })
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
  }
}
