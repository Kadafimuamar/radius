import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createProfileWindowManager } from '../../src/main/features/profiles/window-manager/profile-window-manager.ts'
import { ExternalLinkWindowHistory } from '../../src/main/features/default-browser/external-link-window-history.ts'
import { ExternalLinkDeliveryQueue } from '../../src/main/features/default-browser/external-link-delivery-queue.ts'
import { ProfileSpacesController } from '../../src/main/features/profiles/window-manager/profile-spaces-controller.ts'
import { loadExternalLinkRouting } from './fixtures/external-link-routing-harness.ts'

const mainSource = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
function loadRouting(context: Record<string, unknown>) {
  return loadExternalLinkRouting(context, mainSource)
}

class TestWindow extends EventEmitter {
  destroyed = false
  focused = false
  visible = false
  minimized = false
  closing = false
  mode = 'browser'
  sent: unknown[] = []
  webContents = Object.assign(new EventEmitter(), {
    isDestroyed: () => this.destroyed,
    isLoading: () => false,
    send: (_channel: string, request: unknown) => this.sent.push(request),
  })
  constructor(public id: number, public spaceId: string) { super() }
  isDestroyed() { return this.destroyed }
  isFocused() { return this.focused }
  isVisible() { return this.visible }
  isMinimized() { return this.minimized }
  restore() { this.minimized = false }
  show() { this.visible = true; this.focused = true }
  showInactive() { this.visible = true }
  focus() { this.focused = true }
}

function harness() {
  const windows = new Map<number, TestWindow>()
  const externalLinkWindowHistory = new ExternalLinkWindowHistory()
  const manager = createProfileWindowManager({ fromId: id => windows.get(id) as never ?? null })
  const profiles = new Map(['personal', 'work'].map(id => [id, { id }]))
  const spaces = new Map([
    ['personal', { id: 'personal', profileId: 'personal' }],
    ['work', { id: 'work', profileId: 'work' }],
    ['research', { id: 'research', profileId: 'work' }],
  ])
  let lastSpaceId: string | null = 'research'
  let created = 0
  const register = (window: TestWindow, profileId = 'work') => {
    windows.set(window.id, window); manager.registerWindow(profileId, window as never)
    externalLinkWindowHistory.observe(window as never)
    return window
  }
  const context = {
    browserWindowRuntimes: new Map<number, { executeWhenReady(command: unknown): Promise<unknown> }>(),
    externalLinkWindowHistory,
    externalLinkDeliveryQueue: new ExternalLinkDeliveryQueue(),
    speculativeSpaceWindows: new Set<number>(),
    profileWindowManager: manager,
    profileRegistry: {
      getProfile: (id: string) => profiles.get(id),
      getDefaultProfileId: () => 'personal',
      markOpened: (id: string) => profiles.get(id),
    },
    spaceRegistry: { get: (id: string) => spaces.get(id), list: () => [...spaces.values()] },
    readLastActiveSpace: () => lastSpaceId,
    isPrivateBrowsingProfileId: (id: string) => id.startsWith('private:'),
    ensureDefaultProfile: () => profiles.get('personal'),
    BrowserWindow: {
      fromId: (id: number) => windows.get(id),
      getFocusedWindow: () => [...windows.values()].find(window => window.focused && !window.destroyed) ?? null,
    },
    browserImportWindowRestore: () => undefined,
    readTabSessionWindows: () => [],
    createAndRegisterManagedWindow: ({ profileId, spaceId }: { profileId: string; spaceId?: string }) => {
      created++; return register(new TestWindow(100 + created, spaceId ?? profileId), profileId)
    },
    refreshApplicationMenu: () => {},
    OPEN_URL_IN_TAB_EVENT: 'open-url',
    profileSpaceIsClosing: (window: TestWindow) => window.closing,
    getWindowContext: (window: TestWindow) => ({ mode: window.mode }),
    spaceForWindow: (window: TestWindow) => spaces.get(window.spaceId),
    activeProfileSpaceWindow: (window: TestWindow) => window,
    profileSpaceHost: (window: TestWindow) => window,
    isProfileSpacePresentationHost: (window: TestWindow) => window.mode === 'presentation',
    waitForSpaceWindow: async () => {},
    waitForNativeBrowserShell: async () => {},
    profileSpaces: {
      prepareSurface: async (window: TestWindow) => { assert.equal(window.destroyed, false) },
      prepareAllSpaces: async () => assert.fail('External navigation must not prepare unrelated Spaces'),
    },
    showWindowRespectingActivationMode: (window: TestWindow) => window.showInactive(),
    selectBrowserSpace: async (source: TestWindow, spaceId: string): Promise<void> => {
      throw new Error(`Unexpected Space switch from ${source.id} to ${spaceId}`)
    },
    console,
  }
  return { windows, profiles, spaces, manager, context, register, externalLinkWindowHistory,
    focus: (window: TestWindow) => {
      for (const other of windows.values()) other.focused = false
      window.focused = true
      window.emit('focus')
    },
    setLastSpace: (id: string | null) => { lastSpaceId = id },
    created: () => created,
    route: () => loadRouting(context),
  }
}

test('generic profile resolution does not inherit external-link startup policy', () => {
  const h = harness()
  assert.equal(h.route().resolveProfileId(), 'personal')
})

test('external links reuse the last-focused window when two windows share a Space', async () => {
  const h = harness()
  const first = h.register(new TestWindow(1, 'research'))
  const second = h.register(new TestWindow(2, 'research'))
  first.visible = second.visible = true
  h.focus(first)
  h.focus(second)
  second.focused = false // The user clicked a link in another app.
  await h.route().openUrlInProfile('work', 'https://example.test/last-window')
  assert.equal(first.sent.length, 0)
  assert.equal(second.sent.length, 1)
  assert.equal(h.created(), 0)
})

test('external links to a managed window execute on main without renderer readiness or delivery', async () => {
  const h = harness(), commands: unknown[] = []
  const window = h.register(new TestWindow(1, 'research'))
  window.visible = true
  h.focus(window)
  h.context.browserWindowRuntimes.set(window.id, { executeWhenReady: async command => { commands.push(command) } })
  await h.route().openUrlInProfile('work', 'https://example.test/native')
  assert.deepEqual(JSON.parse(JSON.stringify(commands)), [{ type: 'open', url: 'https://example.test/native', active: true }])
  assert.deepEqual(window.sent, [])
  assert.equal(h.created(), 0)
})

test('a cold external link resolves the last restored Space profile before any window has focus', () => {
  const h = harness()
  h.register(new TestWindow(1, 'research'))
  assert.equal(h.route().resolveExternalLinkProfileId(), 'work')
})

test('an external link uses the selected Space instead of the last registered prewarmed runtime', async () => {
  const h = harness()
  const selected = h.register(new TestWindow(1, 'research'))
  selected.visible = true
  const prepared = h.register(new TestWindow(2, 'work'))
  h.context.speculativeSpaceWindows.add(prepared.id)
  await h.route().openUrlInProfile('work', 'https://example.test/one-click')
  assert.equal(selected.sent.length, 1)
  assert.equal(prepared.sent.length, 0)
  assert.equal(prepared.visible, false)
  assert.equal(h.created(), 0)
})

test('explicit and focused profiles still take precedence over the last Space', () => {
  const h = harness()
  const personal = h.register(new TestWindow(1, 'personal'), 'personal')
  personal.focused = true
  assert.equal(h.route().resolveExternalLinkProfileId(), 'personal')
  assert.equal(h.route().resolveExternalLinkProfileId('work'), 'work')
})

test('missing, deleted and private last-used profiles fall back to the default', () => {
  const h = harness()
  h.setLastSpace('deleted')
  assert.equal(h.route().resolveExternalLinkProfileId(), 'personal')
  h.setLastSpace('research')
  h.profiles.delete('work')
  assert.equal(h.route().resolveExternalLinkProfileId(), 'personal')
  h.spaces.set('private', { id: 'private', profileId: 'private:test' })
  h.setLastSpace('private')
  assert.equal(h.route().resolveExternalLinkProfileId(), 'personal')
})

test('a link after closing every window reopens the last Space, not the first Space in its profile', async () => {
  const h = harness()
  await h.route().openUrlInProfile('work', 'https://example.test/reopen')
  assert.equal(h.created(), 1)
  const [window] = [...h.windows.values()]
  assert.equal(window.spaceId, 'research')
  assert.equal(window.sent.length, 1)
})

test('cold fallback uses a surviving Space when the default profile has no Space', async () => {
  const h = harness()
  h.spaces.delete('personal')
  h.setLastSpace('deleted')
  const route = h.route()
  assert.equal(route.resolveExternalLinkProfileId(), 'work')
  assert.equal(route.resolveProfileId(), 'work') // Preserve nightly's generic policy too.
  await route.openUrlInProfile(route.resolveExternalLinkProfileId(), 'https://example.test/surviving-space')
  assert.equal(h.created(), 1)
  assert.equal(h.windows.get(101)?.spaceId, 'work')
  assert.equal(h.spaces.has('personal'), false)
})

test('a presented Space receives the link while only its physical host is shown', async () => {
  const h = harness()
  const host = h.register(new TestWindow(1, 'personal'), 'personal')
  const selected = h.register(new TestWindow(2, 'research'))
  host.minimized = true
  h.context.profileSpaceHost = () => host
  h.context.activeProfileSpaceWindow = () => selected
  await h.route().openUrlInProfile('work', 'https://example.test/leased')
  assert.equal(host.minimized, false)
  assert.equal(host.visible, true)
  assert.equal(selected.visible, false)
  assert.equal(selected.sent.length, 1)
  assert.equal(host.sent.length, 0)
  assert.equal(h.created(), 0)
})

test('a cold link prepares only its target before showing or delivering to its renderer', async () => {
  const h = harness()
  const window = h.register(new TestWindow(1, 'research'))
  let prepared!: () => void
  h.register(new TestWindow(2, 'personal'), 'personal')
  const preparedWindows: number[] = []
  h.context.profileSpaces.prepareSurface = target => {
    preparedWindows.push(target.id)
    return new Promise<void>(resolve => { prepared = resolve })
  }
  const pending = h.route().openUrlInProfile('work', 'https://example.test/cold')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(window.visible, false)
  assert.equal(window.sent.length, 0)
  assert.deepEqual(preparedWindows, [window.id])
  prepared()
  await pending
  assert.equal(window.visible, true)
  assert.equal(window.sent.length, 1)
  assert.deepEqual(preparedWindows, [window.id])
})

test('a retained Space is presented through the existing Space controller before URL delivery', async () => {
  const h = harness()
  const host = h.register(new TestWindow(1, 'personal'), 'personal')
  const target = h.register(new TestWindow(2, 'research'))
  let selected = host
  h.context.profileSpaceHost = () => host
  h.context.activeProfileSpaceWindow = () => selected
  h.context.selectBrowserSpace = async (source, spaceId) => {
    assert.equal(source, host)
    assert.equal(spaceId, 'research')
    assert.equal(target.sent.length, 0)
    selected = target
  }
  await h.route().openUrlInProfile('work', 'https://example.test/retained')
  assert.equal(selected, target)
  assert.equal(target.sent.length, 1)
  assert.equal(target.visible, false)
  assert.equal(host.visible, true)
})

test('overlapping links share a physical host without cancelling earlier retained-Space delivery', async () => {
  const h = harness()
  const host = h.register(new TestWindow(1, 'personal'), 'personal')
  const target = h.register(new TestWindow(2, 'research'))
  let selected = host
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  const controller = new ProfileSpacesController<TestWindow>({
    spaceId: window => window.spaceId,
    hasSpace: id => h.spaces.has(id),
    create: () => target,
    ready: () => ready,
    present: async (_source, window) => { selected = window },
    selected: () => {},
  })
  h.context.profileSpaceHost = () => host
  h.context.activeProfileSpaceWindow = () => selected
  let switches = 0
  h.context.selectBrowserSpace = async (source, spaceId) => {
    switches++
    await controller.switchTo(source, spaceId)
  }
  const route = h.route()
  const urls = ['https://example.test/retained-first', 'https://example.test/retained-second']
  const results = Promise.allSettled(urls.map(url => route.openUrlInProfile('work', url)))
  await new Promise(resolve => setImmediate(resolve))
  release()
  assert.deepEqual((await results).map(result => result.status), ['fulfilled', 'fulfilled'])
  assert.deepEqual(JSON.parse(JSON.stringify(target.sent)), urls.map(url => ({ url })))
  assert.equal(switches, 1)
  assert.equal(h.created(), 0)
})

test('a failed link delivery does not cancel queued links or poison the next batch', async () => {
  const queue = new ExternalLinkDeliveryQueue()
  const calls: string[] = []
  const failed = queue.enqueue(1, async () => { calls.push('failed'); throw new Error('closed destination') })
  const next = queue.enqueue(1, async () => { calls.push('next') })
  await assert.rejects(failed, /closed destination/)
  await next
  await queue.enqueue(1, async () => { calls.push('new batch') })
  assert.deepEqual(calls, ['failed', 'next', 'new batch'])
})

test('link delivery to another physical window is not blocked by a cold host', async () => {
  const queue = new ExternalLinkDeliveryQueue()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const calls: string[] = []
  const cold = queue.enqueue(1, async () => { await gate; calls.push('cold') })
  const queued = queue.enqueue(1, async () => { calls.push('queued') })
  await queue.enqueue(2, async () => { calls.push('other window') })
  assert.deepEqual(calls, ['other window'])
  release()
  await Promise.all([cold, queued])
  assert.deepEqual(calls, ['other window', 'cold', 'queued'])
})

test('the last real window wins over stale saved state and later prewarming after app blur', async () => {
  const h = harness()
  const window = h.register(new TestWindow(1, 'personal'), 'personal')
  h.focus(window)
  window.focused = false
  const prepared = h.register(new TestWindow(2, 'research'))
  h.context.speculativeSpaceWindows.add(prepared.id)
  assert.equal(h.route().resolveExternalLinkProfileId(), 'personal')
  await h.route().openUrlInProfile(h.route().resolveExternalLinkProfileId(), 'https://example.test/app-blur')
  assert.equal(window.sent.length, 1)
  assert.equal(prepared.sent.length, 0)
})

test('explicit profile destinations take priority over window history', async () => {
  const h = harness()
  const personal = h.register(new TestWindow(1, 'personal'), 'personal')
  const work = h.register(new TestWindow(2, 'research'))
  h.focus(work)
  h.focus(personal)
  await h.route().openUrlInProfile(h.route().resolveExternalLinkProfileId('work'), 'https://example.test/explicit')
  assert.equal(work.sent.length, 1)
  assert.equal(personal.sent.length, 0)
})

test('the selected Space is resolved from the last physical host, not its original profile', async () => {
  const h = harness()
  const host = h.register(new TestWindow(1, 'personal'), 'personal')
  const research = h.register(new TestWindow(2, 'research'))
  h.focus(host)
  host.focused = false
  h.setLastSpace('personal') // Deliberately stale saved selection.
  h.context.profileSpaceHost = () => host
  h.context.activeProfileSpaceWindow = () => research
  assert.equal(h.route().resolveExternalLinkProfileId(), 'work')
  await h.route().openUrlInProfile('work', 'https://example.test/current-space')
  assert.equal(research.sent.length, 1)
  assert.equal(host.sent.length, 0)
  assert.equal(host.visible, true)
  assert.equal(research.visible, false)
})

test('an unregistered neutral NUX host routes external links to its imported runtime without opening another window', async () => {
  const h = harness()
  const host = new TestWindow(100, '')
  host.mode = 'presentation'
  h.windows.set(host.id, host)
  h.externalLinkWindowHistory.observe(host as never)
  const imported = h.register(new TestWindow(101, 'research'))
  h.context.profileSpaceHost = () => host
  h.context.activeProfileSpaceWindow = () => imported
  h.context.isProfileSpacePresentationHost = window => window === host
  h.focus(host)
  assert.equal(h.manager.getWindowProfileId(host.id), null)
  assert.equal(h.route().resolveExternalLinkProfileId(), 'work')
  await h.route().openUrlInProfile('work', 'https://example.test/after-nux')
  assert.equal(imported.sent.length, 1)
  assert.equal(host.sent.length, 0)
  assert.equal(h.created(), 0)
})

test('auxiliary, private and speculative windows cannot replace the regular destination', () => {
  const h = harness()
  const regular = h.register(new TestWindow(1, 'personal'), 'personal')
  h.focus(regular)
  const settings = h.register(new TestWindow(2, 'research'))
  settings.mode = 'settings'
  h.focus(settings)
  assert.equal(h.route().resolveExternalLinkProfileId(), 'personal')
  const privateWindow = h.register(new TestWindow(3, 'private'), 'private:test')
  h.profiles.set('private:test', { id: 'private:test' })
  h.spaces.set('private', { id: 'private', profileId: 'private:test' })
  h.focus(privateWindow)
  assert.equal(h.route().resolveExternalLinkProfileId(), 'personal')
  const prepared = h.register(new TestWindow(4, 'work'))
  h.context.speculativeSpaceWindows.add(prepared.id)
  h.focus(prepared)
  assert.equal(h.route().resolveExternalLinkProfileId(), 'personal')
})

test('hidden and minimized last-used windows are reused without creating another window', async () => {
  for (const minimized of [false, true]) {
    const h = harness()
    const earlier = h.register(new TestWindow(1, 'research'))
    earlier.visible = true
    const latest = h.register(new TestWindow(2, 'research'))
    h.focus(earlier)
    h.focus(latest)
    latest.focused = latest.visible = false
    latest.minimized = minimized
    await h.route().openUrlInProfile('work', 'https://example.test/hidden')
    assert.equal(latest.visible, true)
    assert.equal(latest.minimized, false)
    assert.equal(latest.sent.length, 1)
    assert.equal(earlier.sent.length, 0)
    assert.equal(h.created(), 0)
  }
})

test('closing and destroyed windows fall back to the previous live window', async () => {
  const h = harness()
  const earlier = h.register(new TestWindow(1, 'personal'), 'personal')
  const closing = h.register(new TestWindow(2, 'research'))
  h.focus(earlier)
  h.focus(closing)
  closing.closing = true
  assert.equal(h.route().resolveExternalLinkProfileId(), 'personal')
  closing.destroyed = true
  assert.equal(h.route().resolveExternalLinkProfileId(), 'personal')
  closing.emit('closed')
  assert.deepEqual(h.externalLinkWindowHistory.mostRecentFirst().map(window => window.id), [earlier.id])
  await h.route().openUrlInProfile('personal', 'https://example.test/remaining')
  assert.equal(earlier.sent.length, 1)
  assert.equal(closing.sent.length, 0)
})

test('closing all tracked windows forgets focus history and uses the saved Space', async () => {
  const h = harness()
  const window = h.register(new TestWindow(1, 'personal'), 'personal')
  h.focus(window)
  window.destroyed = true
  window.emit('closed')
  h.manager.unregisterWindow(window.id)
  assert.deepEqual(h.externalLinkWindowHistory.mostRecentFirst(), [])
  assert.equal(h.route().resolveExternalLinkProfileId(), 'work')
  await h.route().openUrlInProfile('work', 'https://example.test/reopened')
  assert.equal(h.created(), 1)
  assert.equal(h.windows.get(101)?.spaceId, 'research')
})

test('multiple links during a cold open reuse one pending window and each arrive once', async () => {
  const h = harness()
  const route = h.route()
  const urls = ['https://example.test/first', 'https://example.test/second']
  await Promise.all(urls.map(url => route.openUrlInProfile(route.resolveExternalLinkProfileId(), url)))
  assert.equal(h.created(), 1)
  assert.deepEqual(JSON.parse(JSON.stringify(h.windows.get(101)?.sent)), urls.map(url => ({ url })))
})

test('observing an already-focused window captures its history without a second focus event', () => {
  const h = harness()
  const window = new TestWindow(1, 'personal')
  window.focused = true
  h.register(window, 'personal')
  window.focused = false
  assert.equal(h.route().resolveExternalLinkProfileId(), 'personal')
})

test('generic profile selection remains explicit, then focused, then default, without reading saved Space', () => {
  const h = harness()
  const window = h.register(new TestWindow(1, 'research'))
  h.context.readLastActiveSpace = () => { throw new Error('Generic resolution must not read Space state') }
  const route = h.route()
  assert.equal(route.resolveProfileId(), 'personal')
  h.focus(window)
  assert.equal(route.resolveProfileId(), 'work')
  assert.equal(route.resolveProfileId('personal'), 'personal')
})
