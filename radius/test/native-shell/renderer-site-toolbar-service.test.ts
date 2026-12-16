import assert from 'node:assert/strict'
import test from 'node:test'

import {
  RendererSiteToolbarService,
  type RendererSiteToolbarHost,
  type RendererSiteToolbarTarget,
} from '../../src/renderer/features/navigation/services/renderer-site-toolbar-service.ts'
import type { SiteMenuShowResponse } from '../../src/shared/site-menu/contracts.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((next) => { resolve = next })
  return { promise, resolve }
}

function target(
  tabId: number,
  overrides: Partial<RendererSiteToolbarTarget> = {},
): RendererSiteToolbarTarget {
  return {
    tabId,
    url: `https://example.test/${tabId}`,
    webContents: null,
    copyLink: async () => {},
    share: async () => {},
    clearCache: async () => {},
    clearCookies: async () => {},
    getAdsBlocked: async () => false,
    setAdsBlocked: async () => {},
    getAutoPipEnabled: async () => false,
    setAutoPipEnabled: async () => {},
    openAdvancedSettings: () => {},
    openThreatProtectionSettings: () => {},
    ...overrides,
  }
}

test('site toolbar snapshots browser state and applies the selected semantic action', async () => {
  const requests: Parameters<RendererSiteToolbarHost['showMenu']>[0][] = []
  const adsValues: boolean[] = []
  const service = new RendererSiteToolbarService({
    getWindowScreenOrigin: () => ({ x: 100, y: 200 }),
    showMenu: async (request) => {
      requests.push(request)
      return { action: 'toggle-ads' }
    },
    showCertificate: async () => ({ shown: true }),
  })
  service.updateTarget(target(7, {
    webContents: {
      security: {
        getThreatProtectionState: async () => ({
          enabled: true,
          rules: [{}, {}],
          allowRules: [{}],
          lookalikeTargets: [{}, {}, {}],
          visitedLookalikeTargets: [{}],
        }),
      },
    },
    getAdsBlocked: async () => false,
    getAutoPipEnabled: async () => true,
    setAdsBlocked: async (blocked) => { adsValues.push(blocked) },
  }))

  assert.equal(await service.openMenu(7, { x: 10, y: 20, width: 24, height: 24 }), true)
  assert.deepEqual(requests, [{
    sourceTabId: 7,
    sourceCellId: null,
    url: 'https://example.test/7',
    host: 'example.test',
    secure: true,
    adsBlocked: false,
    autoPip: true,
    threatProtection: {
      enabled: true,
      threatRuleCount: 2,
      allowRuleCount: 1,
      lookalikeTargetCount: 3,
      visitedLookalikeTargetCount: 1,
    },
    screenX: 110,
    screenY: 248,
  }])
  assert.deepEqual(adsValues, [true])
  assert.deepEqual(service.getSnapshot(), { menuOpen: false, revision: 3, tabId: 7 })
})

test('site toolbar suppresses duplicate opens and ignores a stale menu response', async () => {
  const menu = deferred<SiteMenuShowResponse>()
  let copied = 0
  const service = new RendererSiteToolbarService({
    getWindowScreenOrigin: () => ({ x: 0, y: 0 }),
    showMenu: () => menu.promise,
    showCertificate: async () => ({ shown: true }),
  })
  service.updateTarget(target(7, { copyLink: async () => { copied += 1 } }))

  const first = service.openMenu(7, { x: 10, y: 20, width: 24, height: 24 })
  assert.equal(service.getSnapshot().menuOpen, true)
  assert.equal(
    await service.openMenu(7, { x: 10, y: 20, width: 24, height: 24 }),
    false,
  )
  service.updateTarget(target(8))
  menu.resolve({ action: 'copy-link' })

  assert.equal(await first, false)
  assert.equal(copied, 0)
  assert.deepEqual(service.getSnapshot(), { menuOpen: false, revision: 3, tabId: 8 })
})

test('site shortcut opens the native page actions card with current site control state', async () => {
  let permissionReads = 0
  const requests: Parameters<RendererSiteToolbarHost['showMenu']>[0][] = []
  const menu = deferred<SiteMenuShowResponse>()
  const service = new RendererSiteToolbarService({
    getWindowScreenOrigin: () => ({ x: 100, y: 200 }),
    showMenu: (request) => { requests.push(request); return menu.promise },
    showCertificate: async () => ({ shown: true }),
  })
  service.updateTarget(target(9, {
    getAdsBlocked: async () => { permissionReads++; return false },
    getAutoPipEnabled: async () => { permissionReads++; return false },
  }))
  assert.equal(await service.openMenuFromShortcut(7), false)
  const first = service.openMenuFromShortcut(9)
  assert.equal(await service.openMenuFromShortcut(9), false)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.sourceTabId, 9)
  assert.equal(requests[0]?.presentation, 'page-actions')
  assert.equal(permissionReads, 2)
  assert.deepEqual(requests[0]?.siteControls, { adsBlocked: false, autoPip: false, developerMode: null })
  assert.equal(requests[0]?.sourceCellId, null)
  menu.resolve({ action: null })
  assert.equal(await first, true)
  assert.equal(service.getSnapshot().menuOpen, false)
})

test('page controls read authoritative state and toggle all three capabilities', async () => {
  const requests: Parameters<RendererSiteToolbarHost['showMenu']>[0][] = []
  const changed: string[] = []
  let ads = true, pip = false, dev = true
  const service = new RendererSiteToolbarService({
    getWindowScreenOrigin: () => ({ x: 0, y: 0 }),
    showMenu: async request => { requests.push(request); return { action: null } },
    showCertificate: async () => ({ shown: true }),
  })
  service.updateTarget(target(7, {
    getAdsBlocked: async () => ads,
    getAutoPipEnabled: async () => pip,
    getDeveloperModeEnabled: async () => dev,
    setAdsBlocked: async value => { ads = value; changed.push(`ads:${value}`) },
    setAutoPipEnabled: async value => { pip = value; changed.push(`pip:${value}`) },
    setDeveloperModeEnabled: async value => { dev = value; changed.push(`dev:${value}`) },
  }))
  for (const command of ['refresh', 'toggle-ads', 'toggle-auto-pip', 'toggle-developer-mode'] as const) {
    assert.equal(await service.performPageAction(7, 'https://example.test/7', command, 'menu-7', 'cell-7'), true)
  }
  assert.deepEqual(changed, ['ads:false', 'pip:true', 'dev:false'])
  assert.equal(requests.length, 4)
  assert(requests.every(request => request.pageActionsSessionId === 'menu-7' && request.sourceCellId === 'cell-7'))
  assert.deepEqual(requests.map(request => request.siteControls), [
    { adsBlocked: true, autoPip: false, developerMode: true },
    { adsBlocked: false, autoPip: false, developerMode: true },
    { adsBlocked: false, autoPip: true, developerMode: true },
    { adsBlocked: false, autoPip: true, developerMode: false },
  ])
  assert.equal(requests[0]?.pageActionsSessionId, 'menu-7')
  assert.equal(requests[0]?.sourceCellId, 'cell-7')
  assert.deepEqual(requests[0]?.siteControls, { adsBlocked: true, autoPip: false, developerMode: true })
})

test('page controls reject stale documents and navigation during an asynchronous read', async () => {
  const read = deferred<boolean>()
  let writes = 0
  const service = new RendererSiteToolbarService({
    getWindowScreenOrigin: () => ({ x: 0, y: 0 }),
    showMenu: async () => { writes++; return { action: null } },
    showCertificate: async () => ({ shown: true }),
  })
  service.updateTarget(target(7, { getAdsBlocked: () => read.promise, setAdsBlocked: async () => { writes++ } }))
  assert.equal(await service.performPageAction(7, 'https://old.test/', 'toggle-ads', 'old', null), false)
  const action = service.performPageAction(7, 'https://example.test/7', 'toggle-ads', 'menu', null)
  assert.equal(await service.performPageAction(7, 'https://example.test/7', 'toggle-ads', 'menu', null), false)
  service.updateTarget(target(7, { url: 'https://new.test/' }))
  read.resolve(true)
  assert.equal(await action, false)
  assert.equal(writes, 0)
  service.updateTarget(target(7, { url: 'radius://chat/' }))
  assert.equal(await service.performPageAction(7, 'radius://chat/', 'toggle-developer-mode', 'menu', null), false)
})

test('failed site reads are unavailable, never displayed or toggled as Off', async () => {
  let request: Parameters<RendererSiteToolbarHost['showMenu']>[0] | undefined
  let writes = 0
  const service = new RendererSiteToolbarService({
    getWindowScreenOrigin: () => ({ x: 0, y: 0 }),
    showMenu: async value => { request = value; return { action: null } },
    showCertificate: async () => ({ shown: true }),
  })
  service.updateTarget(target(7, {
    getAdsBlocked: async () => { throw new Error('unavailable') },
    getAutoPipEnabled: async () => { throw new Error('unavailable') },
    setAdsBlocked: async () => { writes++ },
  }))
  assert.equal(await service.performPageAction(7, 'https://example.test/7', 'refresh', 'menu', null), true)
  assert.deepEqual(request?.siteControls, { adsBlocked: null, autoPip: null, developerMode: null })
  assert.equal(await service.performPageAction(7, 'https://example.test/7', 'toggle-ads', 'menu', null), false)
  assert.equal(await service.performPageAction(7, 'https://example.test/7', 'toggle-developer-mode', 'menu', null), false)
  assert.equal(writes, 0)
})

test('a reopened card can refresh while the dismissed card still has a read in flight', async () => {
  const read = deferred<boolean>()
  const sessions: string[] = []
  const service = new RendererSiteToolbarService({
    getWindowScreenOrigin: () => ({ x: 0, y: 0 }),
    showMenu: async request => { sessions.push(request.pageActionsSessionId!); return { action: null } },
    showCertificate: async () => ({ shown: true }),
  })
  service.updateTarget(target(7, { getAdsBlocked: () => read.promise }))
  const first = service.performPageAction(7, 'https://example.test/7', 'refresh', 'old-card', null)
  const second = service.performPageAction(7, 'https://example.test/7', 'refresh', 'new-card', null)
  read.resolve(true)
  assert.deepEqual(await Promise.all([first, second]), [true, true])
  assert.deepEqual(sessions, ['old-card', 'new-card'])
})

test('immediate reopen waits for the previous setting write before displaying state', async () => {
  const written = deferred<void>()
  let enabled = true
  const values: Array<boolean | null | undefined> = []
  const service = new RendererSiteToolbarService({
    getWindowScreenOrigin: () => ({ x: 0, y: 0 }),
    showMenu: async request => { values.push(request.siteControls?.autoPip); return { action: null } },
    showCertificate: async () => ({ shown: true }),
  })
  service.updateTarget(target(7, {
    getAutoPipEnabled: async () => enabled,
    setAutoPipEnabled: async value => { await written.promise; enabled = value },
  }))
  const mutation = service.performPageAction(7, 'https://example.test/7', 'toggle-auto-pip', 'old-card', null)
  const reopen = service.openMenuFromShortcut(7)
  const refresh = service.performPageAction(7, 'https://example.test/7', 'refresh', 'new-card', null)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(values, [])
  written.resolve()
  assert.deepEqual(await Promise.all([mutation, reopen, refresh]), [true, true, true])
  assert.deepEqual(values, [false, false, false])
})

test('failed writes refresh the same card with unchanged state and allow retry', async () => {
  const requests: Parameters<RendererSiteToolbarHost['showMenu']>[0][] = []
  let enabled = true, fail = true
  const service = new RendererSiteToolbarService({
    getWindowScreenOrigin: () => ({ x: 0, y: 0 }),
    showMenu: async request => { requests.push(request); return { action: null } },
    showCertificate: async () => ({ shown: true }),
  })
  service.updateTarget(target(7, {
    getAutoPipEnabled: async () => enabled,
    setAutoPipEnabled: async value => { if (fail) throw new Error('test write failure'); enabled = value },
  }))
  assert.equal(await service.performPageAction(7, 'https://example.test/7', 'toggle-auto-pip', 'same-card', null), false)
  assert.equal(requests[0]?.siteControls?.autoPip, true)
  fail = false
  assert.equal(await service.performPageAction(7, 'https://example.test/7', 'toggle-auto-pip', 'same-card', null), true)
  assert.equal(requests[1]?.siteControls?.autoPip, false)
  assert(requests.every(request => request.pageActionsSessionId === 'same-card'))
})

test('switching A to B and back waits for A even while B has its own pending write', async () => {
  const aWritten = deferred<void>(), bWritten = deferred<void>()
  let aEnabled = true, bEnabled = true
  const requests: Parameters<RendererSiteToolbarHost['showMenu']>[0][] = []
  const service = new RendererSiteToolbarService({
    getWindowScreenOrigin: () => ({ x: 0, y: 0 }),
    showMenu: async request => { requests.push(request); return { action: null } },
    showCertificate: async () => ({ shown: true }),
  })
  const a = target(7, {
    getAutoPipEnabled: async () => aEnabled,
    setAutoPipEnabled: async value => { await aWritten.promise; aEnabled = value },
  })
  const b = target(8, {
    getAutoPipEnabled: async () => bEnabled,
    setAutoPipEnabled: async value => { await bWritten.promise; bEnabled = value },
  })
  service.updateTarget(a)
  const aWrite = service.performPageAction(7, a.url, 'toggle-auto-pip', 'old-a', null)
  await new Promise(resolve => setImmediate(resolve))
  service.updateTarget(b)
  const bWrite = service.performPageAction(8, b.url, 'toggle-auto-pip', 'old-b', null)
  await new Promise(resolve => setImmediate(resolve))
  service.updateTarget(a)
  assert.equal(await service.performPageAction(7, a.url, 'toggle-auto-pip', 'new-a', null), false)
  const reopened = service.openMenuFromShortcut(7)
  const refreshed = service.performPageAction(7, a.url, 'refresh', 'new-a', null)
  bWritten.resolve()
  await bWrite
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests.length, 0, 'B completing must not release the wait for A')
  aWritten.resolve()
  assert.deepEqual(await Promise.all([aWrite, reopened, refreshed]), [true, true, true])
  assert.equal(requests.length, 2)
  assert(requests.every(request => request.sourceTabId === 7 && request.siteControls?.autoPip === false))
  assert(requests.every(request => request.pageActionsSessionId !== 'old-a' && request.pageActionsSessionId !== 'old-b'))
})

test('navigation during a setting write cannot refresh the replacement document', async () => {
  const written = deferred<void>()
  let refreshes = 0
  const service = new RendererSiteToolbarService({
    getWindowScreenOrigin: () => ({ x: 0, y: 0 }),
    showMenu: async () => { refreshes++; return { action: null } },
    showCertificate: async () => ({ shown: true }),
  })
  service.updateTarget(target(7, { setAutoPipEnabled: () => written.promise }))
  const action = service.performPageAction(7, 'https://example.test/7', 'toggle-auto-pip', 'old-card', null)
  await new Promise(resolve => setImmediate(resolve))
  service.updateTarget(target(8))
  written.resolve()
  await action
  assert.equal(refreshes, 0)
})

test('site toolbar routes certificate and settings actions without owning their state', async () => {
  const actions: string[] = []
  const responses: SiteMenuShowResponse[] = [
    { action: 'show-certificate' },
    { action: 'open-advanced-settings' },
    { action: 'open-threat-protection-settings' },
  ]
  const service = new RendererSiteToolbarService({
    getWindowScreenOrigin: () => ({ x: 0, y: 0 }),
    showMenu: async () => responses.shift() ?? { action: null },
    showCertificate: async (tabId) => {
      actions.push(`certificate:${tabId}`)
      return { shown: true }
    },
  })
  service.updateTarget(target(7, {
    openAdvancedSettings: () => { actions.push('advanced') },
    openThreatProtectionSettings: () => { actions.push('threat') },
  }))

  for (let index = 0; index < 3; index += 1) {
    assert.equal(await service.openMenu(7, { x: 0, y: 0, width: 24, height: 24 }), true)
  }
  assert.deepEqual(actions, [
    'certificate:7',
    'advanced',
    'threat',
  ])
})
