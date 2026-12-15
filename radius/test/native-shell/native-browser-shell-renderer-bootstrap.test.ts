import assert from 'node:assert/strict'
import test from 'node:test'

import {
  NativeBrowserShellRendererBootstrap,
} from '../../src/renderer/features/native-shell/native-browser-shell-renderer-bootstrap.ts'
import type { PwaWindowContext } from '../../src/shared/pwa/contracts.ts'
import { RendererNativeBrowserShellModeStore } from '../../src/renderer/features/native-shell/native-browser-shell-mode.ts'

test('a late popup renderer configures compact native mode before publishing its context', async () => {
  const mode = new RendererNativeBrowserShellModeStore()
  const context: PwaWindowContext = { mode: 'page-popup', title: 'Sign in', url: 'https://example.test/auth' }
  const bootstrap = new NativeBrowserShellRendererBootstrap({
    getWindowFullscreenState: async () => false, getWindowContext: async () => context,
    onWindowFullscreenChanged: () => () => {}, platform: 'darwin',
  }, mode, { resolve: resolved => {
    assert.equal(resolved.mode, 'page-popup')
    assert.equal(mode.getSnapshot().mode, 'native')
    assert.equal(mode.getSnapshot().nativeSplitControlEnabled, false)
    return true
  } }, { setFullscreen: () => false }, () => {})
  await bootstrap.initialize()
  bootstrap.dispose()
})

test('renderer bootstrap resolves window kind and native policy before publishing context', async () => {
  const events: string[] = []
  const context: PwaWindowContext = {
    appId: 'app-1',
    mode: 'pwa',
    url: 'https://example.com/app',
  }
  const bootstrap = new NativeBrowserShellRendererBootstrap(
    {
      getWindowFullscreenState: async () => false,
      getWindowContext: async () => {
        events.push('resolve-window-context')
        return context
      },
      onWindowFullscreenChanged: () => () => {},
      platform: 'darwin',
    },
    {
      configure: (configuration) => {
        events.push(`configure:${configuration.isStandaloneWindow}`)
        return true
      },
    },
    {
      resolve: (resolved) => {
        events.push(`publish:${resolved.mode}`)
        return true
      },
    },
    { setFullscreen: () => false },
    () => {
      events.push('start-application-bootstrap')
    },
    () => {},
    () => {},
    () => {
      events.push('start-shortcut-transport')
    },
    () => {
      events.push('start-application-shortcuts')
    },
  )

  assert.equal(await bootstrap.initialize({
    allowLegacyReactFallback: true,
    nativeShellPreference: 'native',
  }), context)
  assert.deepEqual(events, [
    'start-shortcut-transport',
    'start-application-shortcuts',
    'start-application-bootstrap',
    'resolve-window-context',
    'configure:true',
    'publish:pwa',
  ])
})

test('renderer bootstrap is idempotent and falls back to browser context on IPC failure', async () => {
  let applicationStarts = 0
  let shortcutTransportStarts = 0
  let contextRequests = 0
  const configurations: boolean[] = []
  const published: PwaWindowContext[] = []
  const bootstrap = new NativeBrowserShellRendererBootstrap(
    {
      getWindowFullscreenState: async () => false,
      getWindowContext: async () => {
        contextRequests += 1
        throw new Error('window context unavailable')
      },
      onWindowFullscreenChanged: () => () => {},
      platform: 'darwin',
    },
    {
      configure: (configuration) => {
        configurations.push(configuration.isStandaloneWindow)
        return true
      },
    },
    {
      resolve: (context) => {
        published.push(context)
        return true
      },
    },
    { setFullscreen: () => false },
    () => {
      applicationStarts += 1
    },
    () => {},
    () => {},
    () => {
      shortcutTransportStarts += 1
    },
    () => {},
  )

  const first = bootstrap.initialize()
  const second = bootstrap.initialize()
  assert.equal(first, second)
  assert.deepEqual(await first, { mode: 'browser' })
  assert.equal(applicationStarts, 1)
  assert.equal(shortcutTransportStarts, 1)
  assert.equal(contextRequests, 1)
  assert.deepEqual(configurations, [false])
  assert.deepEqual(published, [{ mode: 'browser' }])
  bootstrap.dispose()
})

test('renderer bootstrap owns fullscreen observation outside React', async () => {
  let fullscreenListener: ((fullscreen: boolean) => void) | null = null
  let unsubscribed = false
  const fullscreenValues: boolean[] = []
  const bootstrap = new NativeBrowserShellRendererBootstrap(
    {
      getWindowContext: async () => ({ mode: 'browser' }),
      getWindowFullscreenState: async () => true,
      onWindowFullscreenChanged: (listener) => {
        fullscreenListener = listener
        return () => { unsubscribed = true }
      },
      platform: 'darwin',
    },
    { configure: () => true },
    { resolve: () => true },
    {
      setFullscreen: (fullscreen) => {
        fullscreenValues.push(fullscreen)
        return true
      },
    },
    () => {},
  )

  await bootstrap.initialize()
  await Promise.resolve()
  assert.deepEqual(fullscreenValues, [true])
  fullscreenListener?.(false)
  assert.deepEqual(fullscreenValues, [true, false])

  bootstrap.dispose()
  assert.equal(unsubscribed, true)
})

test('disposed bootstrap settles initialization and fences late context and fullscreen producers', async () => {
  let context!: (value: PwaWindowContext) => void, fullscreen!: (value: boolean) => void
  let listener!: (value: boolean) => void, unsubscribed = 0
  const effects: string[] = []
  const bootstrap = new NativeBrowserShellRendererBootstrap({
    getWindowContext: () => new Promise(resolve => { context = resolve }),
    getWindowFullscreenState: () => new Promise(resolve => { fullscreen = resolve }),
    onWindowFullscreenChanged: callback => { listener = callback; return () => { unsubscribed++ } },
    platform: 'darwin',
  }, { configure: () => { effects.push('mode'); return true } },
  { resolve: () => { effects.push('context'); return true } },
  { setFullscreen: () => { effects.push('fullscreen'); return true } }, () => {}, () => {},
  () => { effects.push('traffic-lights') })
  const pending = bootstrap.initialize()
  await Promise.resolve()
  const rejected = assert.rejects(pending, /disposed/)
  bootstrap.dispose(); bootstrap.dispose()
  await rejected
  context({ mode: 'browser' }); fullscreen(true); listener(false)
  await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(effects, [])
  assert.equal(unsubscribed, 1)
  await assert.rejects(bootstrap.initialize(), /disposed/)
})

test('synchronous startup reentry shares the reserved initialization instead of starting twice', async () => {
  let starts = 0, reentrant: Promise<PwaWindowContext> | undefined
  const bootstrap = new NativeBrowserShellRendererBootstrap({
    getWindowContext: async () => ({ mode: 'browser' }), getWindowFullscreenState: async () => false,
    onWindowFullscreenChanged: () => () => {}, platform: 'darwin',
  }, { configure: () => true }, { resolve: () => true }, { setFullscreen: () => true }, () => {
    starts++
    if (starts === 1) reentrant = bootstrap.initialize()
  })
  const first = bootstrap.initialize()
  await first
  assert.equal(starts, 1)
  assert.equal(first, reentrant)
  bootstrap.dispose()
})

test('disposal from a synchronous subscription callback releases the late cleanup handle', async () => {
  let unsubscribed = 0, contextReads = 0, fullscreenReads = 0
  const bootstrap = new NativeBrowserShellRendererBootstrap({
    getWindowContext: async () => { contextReads++; return { mode: 'browser' } },
    getWindowFullscreenState: async () => { fullscreenReads++; return false },
    onWindowFullscreenChanged: listener => { listener(true); return () => { unsubscribed++ } }, platform: 'darwin',
  }, { configure: () => { assert.fail('no mode publication after disposal') } },
  { resolve: () => { assert.fail('no context publication after disposal') } },
  { setFullscreen: () => { bootstrap.dispose(); return true } }, () => {})
  await assert.rejects(bootstrap.initialize(), /disposed/)
  assert.equal(unsubscribed, 1)
  assert.equal(contextReads, 0)
  assert.equal(fullscreenReads, 0)
})

test('disposal during mode publication cannot publish context or create traffic lights afterward', async () => {
  const bootstrap = new NativeBrowserShellRendererBootstrap({
    getWindowContext: async () => ({ mode: 'browser' }), getWindowFullscreenState: async () => false,
    onWindowFullscreenChanged: () => () => {}, platform: 'darwin',
  }, { configure: () => { bootstrap.dispose(); return true } },
  { resolve: () => { assert.fail('obsolete context publication') } },
  { setFullscreen: () => true }, () => {}, () => {}, () => { assert.fail('obsolete controller creation') })
  await assert.rejects(bootstrap.initialize(), /disposed/)
})

test('disposing before initialization work starts creates no observers or services', async () => {
  const unused = () => { assert.fail('disposed initialization must not start work') }
  const bootstrap = new NativeBrowserShellRendererBootstrap({
    getWindowContext: unused, getWindowFullscreenState: unused, onWindowFullscreenChanged: unused, platform: 'darwin',
  }, { configure: unused }, { resolve: unused }, { setFullscreen: unused }, unused)
  const pending = bootstrap.initialize()
  bootstrap.dispose()
  await assert.rejects(pending, /disposed/)
})

test('startup callback failure keeps its original error and releases its fullscreen subscription', async () => {
  let unsubscribed = 0
  const original = new Error('mode configuration failed')
  const bootstrap = new NativeBrowserShellRendererBootstrap({
    getWindowContext: async () => ({ mode: 'browser' }), getWindowFullscreenState: async () => false,
    onWindowFullscreenChanged: () => () => { unsubscribed++ }, platform: 'darwin',
  }, { configure: () => { throw original } }, { resolve: () => true }, { setFullscreen: () => true }, () => {})
  await assert.rejects(bootstrap.initialize(), error => error === original)
  assert.equal(unsubscribed, 1)
  bootstrap.dispose()
  assert.equal(unsubscribed, 1)
  await assert.rejects(bootstrap.initialize(), /disposed/)
})
