import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { installProductCheckpointStartup, type ProductCheckpointOwner } from '../../src/renderer/browser-runtime/product-checkpoint-startup'
import { createHostProductLifecyclePort } from '../../src/preload/lib/host-product-lifecycle'
import type { HostProductLifecycleHandlers } from '../../src/shared/browser-runtime/host-product-lifecycle'
import type { createRadiusProductCheckpointOwner } from '../../src/renderer/browser-runtime/radius-product-checkpoint-owner'
import { NativeWindowSession, type NativeWindowSessionPort } from '../../src/renderer/browser-runtime/native-window-session'

const executable = ts.transpileModule(readFileSync(new URL('../../src/renderer/main.tsx', import.meta.url), 'utf8')
  .replaceAll('import.meta.env', '({})'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const settled = () => new Promise<void>(resolve => setImmediate(resolve))

function fixture(isRecovery: boolean) {
  const events: string[] = [], errors: unknown[][] = [], unload = new Set<() => void>()
  let native!: HostProductLifecycleHandlers, finishRestore!: () => void
  const port = createHostProductLifecyclePort({ isRestorableHostRecovery: isRecovery,
    setRestorableHostLifecycleHandlers: handlers => { native = handlers } })
  const app = { childElementCount: 0, innerHTML: '', append() {} }
  // The main-owned entry returns a lazily started projection. Use the real
  // state machine so a permissive fake cannot hide waiting on a new session.
  const session = new NativeWindowSession({} as NativeWindowSessionPort, error => errors.push([error]), {
    subscribe: () => () => {},
    getSnapshot() {
      events.push('native-projection')
      return { membershipComplete: true, revision: 1, layoutRevision: 1, ids: [], states: [], activeTabId: null } as BrowserShellElectronWebContentsCurrentWindowSnapshot
    },
  }
  )
  const whenRetained = session.whenApplicationServicesRetained.bind(session)
  session.whenApplicationServicesRetained = (key, signal) => {
    assert.equal(key, 'radius-content')
    events.push('await-mounted-services')
    return whenRetained(key, signal)
  }
  const finishMount = () => session.retainApplicationServices('radius-content', () => {})
  const bootstrap = Object.assign(() => {}, { tryPauseForCheckpoint: () => true, resumeFromCheckpoint: () => true })
  const modules: Record<string, unknown> = {
    '@renderer/browser-runtime/window-session': {
      startWindowSession: async () => { events.push('native-session'); return session }, isMainOwnedWindow: () => true,
    },
    '@renderer/browser-runtime/radius-window-bootstrap': { startRadiusWindowBootstrap() { events.push('bootstrap'); return bootstrap } },
    react: { createElement: () => ({}) },
    'react-dom/client': { createRoot: () => ({ render: (value: unknown) => { events.push(value ? 'render' : 'unmount') } }) },
    'react-dom': { flushSync: (operation: () => void) => operation() },
    '@renderer/app/renderer-root': { default: () => {} },
    '@renderer/lib/observability/SentryErrorBoundary': { SentryErrorBoundary: () => {} },
    '@renderer/lib/observability/sentry-runtime': { initSentryRenderer: () => events.push('sentry') },
    '@renderer/features/auth/renderer-auth-session-store': { initializeWindowRendererAuthSession: () => events.push('auth') },
    '@renderer/features/chat/host/renderer-chat-host-store': { initializeWindowRendererChatHost: () => events.push('chat') },
    '@renderer/features/chat/host/renderer-chat-runtime-service': { initializeWindowRendererChatRuntime: () => events.push('runtime') },
    '@renderer/shared/appearance/renderer-appearance-application-service': { initializeWindowRendererAppearanceApplication: () => events.push('appearance') },
    '@renderer/features/native-shell/native-browser-shell-renderer-bootstrap': { initializeWindowNativeBrowserShellRenderer: async () => { events.push('native-shell') } },
    '@renderer/features/browser-harness/browser-harness-cursor-registry': { installBrowserHarnessCursorBridge: () => events.push('cursor') },
    '@renderer/shared/styles/browser-shell.css': {},
    '@renderer/browser-runtime/product-checkpoint-startup': { installProductCheckpointStartup },
    '@renderer/browser-runtime/radius-product-checkpoint-owner': {
      createRadiusProductCheckpointOwner(options: Parameters<typeof createRadiusProductCheckpointOwner>[0]): ProductCheckpointOwner {
        events.push('install-owner')
        return { start: options.start, pause: () => false, resume: async () => {}, encode: () => null,
          restore: () => {
            assert.equal(options.session.getNativeSnapshot().membershipComplete, true)
            return new Promise<void>(resolve => { events.push('restore'); finishRestore = resolve })
          } }
      },
    },
  }
  vm.runInNewContext(executable, {
    exports: {}, performance, AbortController, AbortSignal, queueMicrotask, requestAnimationFrame() {},
    console: { info() {}, error: (...args: unknown[]) => errors.push(args) },
    require: (name: string) => { assert(name in modules, name); return modules[name] },
    window: {
      location: { href: 'file:///host.html' }, setTimeout: () => 1, clearTimeout() {},
      addEventListener: (name: string, listener: () => void) => { if (name === 'unload') unload.add(listener) },
      browserShell: { hostProductLifecycle: port },
    },
    document: { readyState: 'complete', addEventListener() {}, getElementById: () => app, body: { childElementCount: 1 },
      createElement: () => ({ style: {}, setAttribute() {}, append() {} }) },
  })
  return { events, errors, native, unload, finishRestore: () => finishRestore(), finishMount: () => finishMount() }
}

test('the production recovery entry installs checkpoint state before bootstrap providers or product writers', async () => {
  const f = fixture(true)
  // A native restore can arrive before the renderer finishes dynamic imports.
  let restored = false
  const restoring = Promise.resolve(f.native.restore(new Uint8Array([1]))).then(() => { restored = true })
  await settled()
  assert.deepEqual(f.events, ['native-session', 'sentry', 'native-projection', 'install-owner', 'restore'])
  assert.equal(restored, false)
  f.finishRestore()
  await settled()
  assert.deepEqual(f.events.slice(5), ['bootstrap', 'auth', 'chat', 'runtime', 'appearance', 'cursor', 'native-shell', 'render', 'await-mounted-services'])
  assert.equal(restored, false, 'scheduling root.render cannot acknowledge a restored product')
  f.finishMount()
  await restoring
  assert.equal(restored, true)
  assert.deepEqual(f.errors, [])
})

test('ordinary entry preserves early native bootstrap and waits for actual product services before readiness', async () => {
  const f = fixture(false)
  await settled()
  assert.deepEqual(f.events.slice(0, 5), ['native-session', 'bootstrap', 'sentry', 'native-projection', 'install-owner'])
  assert.equal(f.events.filter(event => event === 'bootstrap').length, 1)
  assert.equal(f.events.at(-1), 'await-mounted-services')
  assert.equal(await f.native.prepare({ signal: new AbortController().signal, maximumBytes: 256 }), null)
  f.finishMount()
  await settled()
  assert.deepEqual(f.errors, [])
})
