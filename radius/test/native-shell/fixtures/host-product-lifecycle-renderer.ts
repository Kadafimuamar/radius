import { installHostProductLifecycle } from '../../../src/renderer/browser-runtime/host-product-lifecycle'
import type { HostProductLifecyclePort } from '../../../src/shared/browser-runtime/host-product-lifecycle'

declare const window: Window & {
  lifecyclePort: HostProductLifecyclePort
  lifecycleDriver: {
    prepare(early: boolean): Promise<number[] | null>
    cancel(): void
    abort(): Promise<void>
    restore(): Promise<void>
    isolatedWorld(): boolean
    nativeRegistered(): boolean
  }
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export async function run() {
  const driver = window.lifecycleDriver
  check(driver.isolatedWorld(), 'Fixture must use a sandboxed isolated preload')
  check(driver.nativeRegistered(), 'Production adapter did not register the real native lifecycle endpoint')
  check(window.lifecyclePort.isRecovery === false, 'Native startup reason was not exposed')
  let mode = 'bytes', signal: AbortSignal | undefined
  let finish: (() => void) | undefined
  let restoredBytes = false
  let enteredEarlyRestore!: () => void, earlyAcknowledged = false
  const entered = new Promise<void>(resolve => { enteredEarlyRestore = resolve })
  // Actual contextBridge call before the renderer installs product handlers.
  const earlyRestore = driver.restore().then(() => { earlyAcknowledged = true })
  installHostProductLifecycle(window.lifecyclePort, {
    prepare(options) {
      check(options.signal instanceof AbortSignal, 'Product needs a local AbortSignal')
      check(options.maximumBytes === 4194304, 'Native byte limit must survive transport')
      signal = options.signal
      if (mode === 'reject') throw new Error('prepare rejected by product')
      if (mode === 'wait') return new Promise<null>(resolve => { finish = () => resolve(null) })
      return new Uint8Array([1, 0, 255])
    },
    abort() {
      if (mode === 'reject') throw new Error('abort rejected by product')
      return new Promise<void>(resolve => { finish = resolve })
    },
    restore(bytes) {
      check(bytes instanceof Uint8Array, 'Restored bytes must have the local typed-array prototype')
      check(JSON.stringify(Array.from(bytes)) === '[7,0,255]', 'Restore payload changed')
      restoredBytes = true
      if (mode === 'reject') throw new Error('restore rejected by product')
      return new Promise<void>(resolve => { finish = resolve; enteredEarlyRestore() })
    },
  })
  await entered
  check(!earlyAcknowledged, 'Early restore acknowledged before product completion')
  finish!()
  await earlyRestore
  check(JSON.stringify(await driver.prepare(false)) === '[1,0,255]', 'Prepare payload changed')
  driver.cancel()
  check(!signal!.aborted, 'Settled preparation retained its cancellation subscription')
  mode = 'wait'
  for (const early of [false, true]) {
    const pending = driver.prepare(early)
    check(signal!.aborted === early, 'Already-cancelled state did not cross the bridge')
    driver.cancel()
    check(signal!.aborted, 'Cancellation failed to reach product')
    finish!()
    check(await pending === null, 'Declined checkpoint changed during transport')
  }
  for (const operation of ['abort', 'restore'] as const) {
    let settled = false
    const pending = driver[operation]().then(() => { settled = true })
    await Promise.resolve()
    check(!settled, `${operation} acknowledged before product completion`)
    finish!()
    await pending
    check(settled, `${operation} failed to acknowledge completion`)
  }
  check(restoredBytes, 'Restore handler never ran')
  mode = 'reject'
  for (const operation of ['prepare', 'abort', 'restore'] as const) {
    let error: unknown
    try { await (operation === 'prepare' ? driver.prepare(false) : driver[operation]()) }
    catch (caught) { error = caught }
    check(error instanceof Error && error.message.includes(`${operation} rejected by product`), `${operation} failure was lost`)
  }
  driver.cancel()
  check(!signal!.aborted, 'Rejected preparation retained its cancellation subscription')
  return { passed: true, sandboxed: true, contextIsolated: true, prepareBytes: true,
    preloadRegistration: true, realNativeRegistration: true, earlyRestore: true,
    cancellation: true, earlyCancellation: true, settledCleanup: true,
    abortAcknowledgement: true, restoreAcknowledgement: true, rejectionPropagation: true }
}
