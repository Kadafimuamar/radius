import { parentPort, workerData } from 'node:worker_threads'
import { performance } from 'node:perf_hooks'
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSContext, type QuickJSDeferredPromise, type QuickJSHandle, type QuickJSRuntime } from 'quickjs-emscripten-core'
import RELEASE_SYNC from '@jitl/quickjs-singlefile-cjs-release-sync'
import type { AppWorkerLaunchData, AppWorkerMessage, AppWorkerReply } from './worker-executor.ts'

// This is trusted supervisor code. App source is passed only to QuickJS evalCode;
// it is NEVER imported or compiled as JavaScript in the Node realm.
if (!parentPort) throw new Error('App worker requires a parent port')
const port = parentPort
const data = workerData as AppWorkerLaunchData

/**
 * Runs INSIDE QuickJS. All captured intrinsics, metadata, errors, promises and
 * bridge functions are guest values, never Node objects or host prototypes.
 * Capture before evaluating any app module, so monkey-patching guest globals
 * cannot replace JSON transport, readonly metadata, or the bridge closure.
 */
const BOOTSTRAP = `((bridge, inputJson, metadataJson, exportName, outputLimit, requestLimit) => {
  'use strict';
  const parse = JSON.parse, quote = JSON.stringify, keys = Object.keys;
  const descriptor = Object.getOwnPropertyDescriptor, symbols = Object.getOwnPropertySymbols, hasOwn = Object.hasOwn;
  const prototype = Object.getPrototypeOf, freeze = Object.freeze, create = Object.create;
  const isArray = Array.isArray, finite = Number.isFinite, string = String;
  const objectPrototype = Object.prototype, arrayPrototype = Array.prototype, GuestError = Error;
  const apply = Reflect.apply, join = Array.prototype.join, push = Array.prototype.push;
  const setAdd = Set.prototype.add, setHas = Set.prototype.has, setDelete = Set.prototype.delete;
  const GuestSet = Set;
  const limitError = () => { const error = new GuestError('Worker JSON limit exceeded'); error.code = 'LIMIT_EXCEEDED'; throw error; };
  const invalid = () => { throw new GuestError('Worker values must be plain finite acyclic JSON'); };
  function encode(value, limit) {
    const chunks = [], seen = new GuestSet(); let length = 0, nodes = 0;
    function append(text) { length += text.length; if (length > limit) limitError(); apply(push, chunks, [text]); }
    function visit(item, depth) {
      if (depth > 64 || ++nodes > 100000) limitError();
      if (item === null || typeof item === 'boolean') { append(string(item)); return; }
      if (typeof item === 'number' && finite(item)) { append(quote(item)); return; }
      if (typeof item === 'string') { if (item.length > limit) limitError(); append(quote(item)); return; }
      if (typeof item !== 'object' || item === null) invalid();
      const array = isArray(item), proto = prototype(item);
      if ((proto !== null && proto !== (array ? arrayPrototype : objectPrototype)) || symbols(item).length || apply(setHas, seen, [item])) invalid();
      apply(setAdd, seen, [item]);
      if (array) {
        if (item.length > 100000) limitError(); append('[');
        for (let i = 0; i < item.length; i++) {
          if (i) append(','); const property = descriptor(item, string(i));
          if (!property || !hasOwn(property, 'value')) invalid(); visit(property.value, depth + 1);
        }
        append(']');
      } else {
        append('{'); const names = keys(item);
        for (let i = 0; i < names.length; i++) {
          const key = names[i], property = descriptor(item, key);
          if (!property || !hasOwn(property, 'value')) invalid();
          if (i) append(','); if (key.length > limit) limitError(); append(quote(key)); append(':'); visit(property.value, depth + 1);
        }
        append('}');
      }
      apply(setDelete, seen, [item]);
    }
    visit(value, 0); return apply(join, chunks, ['']);
  }
  function readonly(value) {
    if (value && typeof value === 'object') {
      const names = keys(value);
      for (let i = 0; i < names.length; i++) readonly(value[names[i]]);
      freeze(value);
    }
    return value;
  }
  const input = parse(inputJson), metadata = readonly(parse(metadataJson));
  const host = create(null);
  host.call = freeze(async (method, args) => {
    if (typeof method !== 'string' || args === null || typeof args !== 'object' || isArray(args)) invalid();
    const response = parse(await bridge(method, encode(args, requestLimit)));
    if (!response.ok) { const error = new GuestError(response.error.message); error.code = response.error.code; throw error; }
    return response.value;
  });
  // Cancellation is enforced by terminating this entire realm, not by trusting
  // app cooperation. No cancellation callback gets an extra effect opportunity.
  const signal = freeze({ aborted: false, reason: undefined, throwIfAborted() {} });
  const context = create(null);
  context.host = freeze(host); context.metadata = metadata; context.run = metadata;
  context.configuration = metadata.configuration; context.signal = signal;
  freeze(context);
  return async namespace => {
    const handler = namespace[exportName];
    if (typeof handler !== 'function') throw new GuestError('Worker handler export is not a function');
    return encode(await handler(input, context), outputLimit);
  };
})`

class WorkerFailure extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}
const limit = (message: string) => new WorkerFailure('LIMIT_EXCEEDED', message)

async function run(): Promise<void> {
  // The singlefile variant embeds its WASM bytes; there are no runtime downloads
  // or adjacent .wasm assets, including when this file is bundled into ASAR.
  const wasmMemory = new WebAssembly.Memory({ initial: 256, maximum: data.limits.wasmMemoryBytes / 65536 })
  // Native ESM can see this CJS package's default twice. Unwrap before calling
  // newVariant, or the module factory unwraps the original and loses the limits.
  const imported = RELEASE_SYNC as typeof RELEASE_SYNC | { default: typeof RELEASE_SYNC }
  const variant = newVariant('default' in imported ? imported.default : imported, {
    wasmMemory,
    locateFile: () => { throw new Error('Runtime app-worker asset loading is forbidden') },
  })
  const quickjs = await newQuickJSWASMModuleFromVariant(variant)
  if (quickjs.getWasmMemory() !== wasmMemory) throw new Error('QuickJS variant did not honor the WASM memory limit')
  const runtime: QuickJSRuntime = quickjs.newRuntime()
  runtime.setMemoryLimit(data.limits.memoryLimitBytes)
  runtime.setMaxStackSize(data.limits.stackBytes)
  const vm: QuickJSContext = runtime.newContext()
  const pending = new Map<number, QuickJSDeferredPromise>()
  let calls = 0
  let traffic = 0
  let jobs = 0
  let cpu = 0
  let entered = 0
  let stopped = false
  let scheduled = false
  let stage: 'module' | 'handler' = 'module'
  let current: QuickJSHandle | undefined
  let invoke: QuickJSHandle | undefined
  let failure: WorkerFailure | undefined

  function check(): void {
    if (!failure && Date.now() >= data.deadlineMs) failure = new WorkerFailure('DEADLINE_EXCEEDED', 'App worker deadline exceeded')
    if (!failure && cpu + (entered ? performance.now() - entered : 0) >= data.limits.cpuMs) failure = limit('Worker CPU limit exceeded')
    if (failure) throw failure
  }
  runtime.setInterruptHandler(() => {
    try { check(); return false } catch { return true }
  })
  function guest<T>(action: () => T): T {
    check()
    entered = performance.now()
    try { return action() } finally { cpu += performance.now() - entered; entered = 0 }
  }
  function unwrap(result: { value?: QuickJSHandle; error?: QuickJSHandle }): QuickJSHandle {
    if (result.error) {
      const error = describeError(result.error)
      result.error.dispose()
      throw error
    }
    if (!result.value) throw new WorkerFailure('CAPABILITY_UNAVAILABLE', 'QuickJS returned an invalid handle')
    return result.value
  }
  function describeError(handle: QuickJSHandle): WorkerFailure {
    if (failure) return failure
    // No dump(): arbitrary guest objects must never be materialized in Node.
    let message = 'App worker guest exception'
    let code = 'INVALID_ARGUMENT'
    try {
      const value = vm.getProp(handle, 'message')
      if (vm.typeof(value) === 'string') message = vm.getString(value).slice(0, 512)
      value.dispose()
      const valueCode = vm.getProp(handle, 'code')
      if (vm.typeof(valueCode) === 'string') {
        const candidate = vm.getString(valueCode)
        if (/^[A-Z_]{1,64}$/.test(candidate)) code = candidate
      }
      valueCode.dispose()
    } catch { /* An exhausted guest need not have enough memory to describe itself. */ }
    if (/out of memory|stack overflow|interrupted/i.test(message)) code = 'LIMIT_EXCEEDED'
    return failure ?? new WorkerFailure(code, message)
  }
  function finish(message: AppWorkerMessage): void {
    if (stopped) return
    stopped = true
    port.removeAllListeners('message')
    // The parent revokes incoming requests and awaits Worker.terminate(), even
    // after this success message. Disposal here is an additional hygiene check.
    try {
      current?.dispose(); current = undefined
      invoke?.dispose(); invoke = undefined
      for (const promise of pending.values()) promise.dispose()
      pending.clear()
      vm.dispose()
      runtime.dispose()
    } catch {
      message = { type: 'error', code: 'CAPABILITY_UNAVAILABLE', message: 'App worker cleanup failed' }
    }
    port.postMessage(message)
    port.close()
  }
  function fail(error: unknown): void {
    const problem = failure ?? (error instanceof WorkerFailure ? error : new WorkerFailure('CAPABILITY_UNAVAILABLE', 'QuickJS worker failed'))
    finish({ type: 'error', code: problem.code, message: problem.message })
  }
  function charge(json: string): void {
    traffic += Buffer.byteLength(json)
    if (traffic > data.limits.totalHostBytes) throw (failure = limit('Worker host traffic limit exceeded'))
  }

  // Reject absolute, bare, URL, percent-encoded and traversal specifiers. Only
  // exact, explicitly supplied relative JS modules are resolvable; no fs.
  // Like the host package scanner, accept .cjs names, but always parse as ESM.
  runtime.setModuleLoader((name) => {
    if (!Object.hasOwn(data.modules, name)) throw new WorkerFailure('INVALID_ARGUMENT', 'Module is not in the provided package')
    return data.modules[name]
  }, (base, specifier) => {
    if (specifier.length > 512 || !/^\.\/[a-zA-Z0-9_@-][a-zA-Z0-9_.@/-]*\.[cm]?js$/.test(specifier)) throw new WorkerFailure('INVALID_ARGUMENT', 'Only packaged relative module imports are allowed')
    const parts = specifier.slice(2).split('/')
    if (parts.some((part) => !part || part === '.' || part === '..')) throw new WorkerFailure('INVALID_ARGUMENT', 'Module traversal is not allowed')
    const name = base.slice(0, base.lastIndexOf('/') + 1) + parts.join('/')
    if (!Object.hasOwn(data.modules, name)) throw new WorkerFailure('INVALID_ARGUMENT', 'Module is not in the provided package')
    return name
  })

  function schedule(): void {
    if (stopped || scheduled) return
    scheduled = true
    setImmediate(pump)
  }
  function pump(): void {
    scheduled = false
    if (stopped) return
    try {
      guest(() => {
        // Check completion between individual jobs: detached microtasks cannot
        // run past a completed handler, and a job chain cannot starve messages.
        for (let batch = 0; batch < 16 && !stopped; batch++) {
          check()
          const handle = current
          if (!handle || !invoke) throw new WorkerFailure('CAPABILITY_UNAVAILABLE', 'QuickJS invocation state is unavailable')
          const state = vm.getPromiseState(handle)
          if (state.type === 'rejected') {
            const error = describeError(state.error); state.error.dispose(); throw error
          }
          if (state.type === 'fulfilled') {
            const value = state.value
            if (!state.notAPromise) handle.dispose()
            current = undefined
            if (stage === 'module') {
              stage = 'handler'
              try { current = unwrap(vm.callFunction(invoke, vm.undefined, value)) } finally { value.dispose() }
              continue
            }
            try {
              if (pending.size) throw new WorkerFailure('INVALID_ARGUMENT', 'App handler left host operations pending')
              if (vm.typeof(value) !== 'string') throw new WorkerFailure('INVALID_ARGUMENT', 'App handler did not return JSON')
              const json = vm.getString(value)
              if (Buffer.byteLength(json) > data.limits.outputBytes) throw limit('Worker output byte limit exceeded')
              value.dispose()
              check()
              finish({ type: 'result', json })
            } finally { if (value.alive) value.dispose() }
            return
          }
          if (!runtime.hasPendingJob()) return
          if (++jobs > data.limits.pendingJobs) throw (failure = limit('Worker pending-job limit exceeded'))
          const result = runtime.executePendingJobs(1)
          if (result.error) { const error = describeError(result.error); result.error.dispose(); throw error }
        }
      })
      check()
      if (!stopped && runtime.hasPendingJob()) schedule()
    } catch (error) { fail(error) }
  }

  port.on('message', (reply: AppWorkerReply) => {
    if (stopped || reply.type !== 'reply') return
    const deferred = pending.get(reply.id)
    if (!deferred) return
    try {
      guest(() => {
        if (typeof reply.json !== 'string' || Buffer.byteLength(reply.json) > data.limits.hostResponseBytes) throw limit('Worker host response limit exceeded')
        charge(reply.json)
        const value = vm.newString(reply.json)
        try { deferred.resolve(value) } finally { value.dispose() }
        deferred.dispose()
        pending.delete(reply.id)
      })
      schedule()
    } catch (error) { fail(error) }
  })

  try {
    guest(() => {
      const bridge = vm.newFunction('call', (methodHandle, jsonHandle) => {
        check()
        if (!methodHandle || !jsonHandle || vm.typeof(methodHandle) !== 'string' || vm.typeof(jsonHandle) !== 'string') throw new WorkerFailure('INVALID_ARGUMENT', 'Invalid host request')
        const method = vm.getString(methodHandle), json = vm.getString(jsonHandle)
        if (!/^[a-z][a-zA-Z0-9_.-]{0,127}$/.test(method)) throw new WorkerFailure('INVALID_ARGUMENT', 'Invalid host method')
        if (++calls > data.limits.hostCalls || pending.size >= data.limits.pendingHostCalls || Buffer.byteLength(json) > data.limits.hostRequestBytes) throw (failure = limit('Worker host request limit exceeded'))
        charge(json)
        const promise = vm.newPromise()
        pending.set(calls, promise)
        port.postMessage({ type: 'call', id: calls, method, json } satisfies AppWorkerMessage)
        return promise.handle.dup()
      })
      const bootstrap = unwrap(vm.evalCode(BOOTSTRAP, 'radius-bootstrap.js'))
      const args = [vm.newString(data.inputJson), vm.newString(data.metadataJson), vm.newString(data.exportName), vm.newNumber(data.limits.outputBytes), vm.newNumber(data.limits.hostRequestBytes)]
      try { invoke = unwrap(vm.callFunction(bootstrap, vm.undefined, bridge, ...args)) } finally {
        args.forEach((handle) => handle.dispose()); bootstrap.dispose(); bridge.dispose()
      }
      current = unwrap(vm.evalCode(data.modules[data.entry], data.entry, { type: 'module' }))
    })
    schedule()
  } catch (error) { fail(error) }
}

void run().catch(() => {
  port.postMessage({ type: 'error', code: 'CAPABILITY_UNAVAILABLE', message: 'QuickJS isolation is unavailable' } satisfies AppWorkerMessage)
  port.close()
})
