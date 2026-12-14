import assert from 'node:assert/strict'
import test from 'node:test'

import type { ChatApplicationIconRequest } from '../../src/shared/chat/application-icons'
import { nativeTerminalChannel } from '../../src/shared/terminal/native-terminal-bridge'
import { BROWSER_SHORTCUT_TRIGGER_CHANNEL, type BrowserShortcutTriggerEvent } from '../../src/shared/shortcuts/contracts'
import type { BrowserShellWorktreeSetupRequest, BrowserShellWorktreeSetupResponse } from '../../src/shared/worktrees/contracts'
import { installRadiusCoreSurfaceBrowserShellShim } from '../../src/renderer/features/radius-core-surfaces/browser-shell-shim'
import { createMockCorona } from '../../src/renderer/features/radius-core-surfaces/corona-mock'
import {
  CoronaApiError,
  allCoronaRegistryPaths,
  getCoronaActionPath,
} from '../../src/shared/radius-core-surfaces/corona-api'
import {
  RADIUS_CORE_API_EVENT_CHANNEL,
  RADIUS_CORE_API_READY_CHANNEL,
  RADIUS_CORE_API_READY_REQUEST_CHANNEL,
  RADIUS_CORE_API_REQUEST_CHANNEL,
  RADIUS_CORE_API_RESPONSE_CHANNEL,
  RADIUS_CORE_API_SUBSCRIBE_CHANNEL,
  RADIUS_CORE_API_UNSUBSCRIBE_CHANNEL,
  type RadiusCoreApiResponse,
} from '../../src/shared/radius-core-surfaces/api-bridge'

type Listener = (payload: unknown) => void

type FakeContentViewPage = {
  posted: Array<{ channel: string; payload: unknown }>
  listeners: Map<string, Set<Listener>>
  postMessage(channel: string, payload?: unknown): void
  onMessage(channel: string, listener: Listener): () => void
  dispatch(channel: string, payload: unknown): void
}

// The shim starts with a partial preload bridge and installs the missing APIs.
type ShimWindow = Omit<Window, 'contentViewPage' | 'browserShell' | 'chrome'> & {
  contentViewPage?: FakeContentViewPage
  browserShell?: Record<string, unknown>
  chrome?: Record<string, unknown>
}

function createFakeContentViewPage(options: { autoReady?: boolean } = {}): FakeContentViewPage {
  const autoReady = options.autoReady ?? true
  const page: FakeContentViewPage = {
    posted: [],
    listeners: new Map(),
    postMessage(channel, payload) {
      page.posted.push({ channel, payload })
      if (autoReady && channel === RADIUS_CORE_API_READY_REQUEST_CHANNEL) {
        page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true })
      }
    },
    onMessage(channel, listener) {
      const bucket = page.listeners.get(channel) ?? new Set<Listener>()
      bucket.add(listener)
      page.listeners.set(channel, bucket)
      return () => bucket.delete(listener)
    },
    dispatch(channel, payload) {
      for (const listener of page.listeners.get(channel) ?? []) {
        listener(payload)
      }
    },
  }
  return page
}

function installFakeWindow(contentViewPage?: FakeContentViewPage): () => void {
  const previousWindow = (globalThis as typeof globalThis & { window?: unknown }).window
  const windowValue: ShimWindow = {
    ...(contentViewPage ? { contentViewPage } : {}),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    crypto: globalThis.crypto,
    location: { href: 'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/pages/diffs/index.html' },
    setInterval: globalThis.setInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
  } as unknown as ShimWindow
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: windowValue,
  })
  return () => {
    if (previousWindow === undefined) {
      Reflect.deleteProperty(globalThis, 'window')
    } else {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: previousWindow,
      })
    }
  }
}

function installedChromeCorona(): Record<string, unknown> {
  const root = installedShimWindow()
  const chrome = root.chrome ?? {}
  assert.equal(typeof chrome.corona, 'object')
  assert.ok(chrome.corona)
  assert.equal(chrome.radius, undefined)
  return chrome.corona as Record<string, unknown>
}

function installedShimWindow(): ShimWindow {
  return (globalThis as typeof globalThis & { window: ShimWindow }).window
}

function postedOnChannel(page: FakeContentViewPage, channel: string): Array<{ channel: string; payload: unknown }> {
  return page.posted.filter((entry) => entry.channel === channel)
}

test('surviving pages reconnect observers once per host generation without replaying commands', async () => {
  const page = createFakeContentViewPage({ autoReady: false })
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const terminal = installedShimWindow().browserShell?.terminal as {
      onData(id: string, callback: (payload: unknown) => void): () => void
      write(request: unknown): Promise<unknown>
    }
    const received: unknown[] = []
    const unsubscribe = terminal.onData('retained-pty', payload => received.push(payload))
    page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true, hostGeneration: 'first' })
    await waitForMicrotasks()
    const subscriptions = () => postedOnChannel(page, RADIUS_CORE_API_SUBSCRIBE_CHANNEL)
      .map(entry => entry.payload as { subscriptionId: string; path: string; args: unknown[] })
      .filter(entry => entry.path === 'terminal.onData')
    assert.equal(subscriptions().length, 1)
    const original = subscriptions()[0]
    const write = terminal.write({ terminalId: 'retained-pty', data: 'once' })
    const command = await findApiRequest(page, 'terminal.write')
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, { requestId: command.requestId, success: true, result: { success: true } })
    await write
    const commandCount = postedOnChannel(page, RADIUS_CORE_API_REQUEST_CHANNEL).length
    page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true, hostGeneration: 'second' })
    page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true, hostGeneration: 'second' })
    page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true }) // Older Electron ready reply.
    await waitForMicrotasks()
    assert.deepEqual(subscriptions(), [original, original])
    assert.equal(postedOnChannel(page, RADIUS_CORE_API_REQUEST_CHANNEL).length, commandCount)
    page.dispatch(RADIUS_CORE_API_EVENT_CHANNEL, { subscriptionId: original.subscriptionId, payload: 'fresh output' })
    assert.deepEqual(received, ['fresh output'])
    page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true, hostGeneration: 'third' })
    page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true, hostGeneration: 'fourth' })
    await waitForMicrotasks()
    assert.equal(subscriptions().length, 3, 'a superseded reattach must not publish into a newer host')
    // A queued reattach must not resurrect a disposed subscription.
    page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true, hostGeneration: 'fifth' })
    unsubscribe()
    await waitForMicrotasks()
    assert.equal(subscriptions().length, 3)
    page.dispatch(RADIUS_CORE_API_EVENT_CHANNEL, { subscriptionId: original.subscriptionId, payload: 'late output' })
    assert.deepEqual(received, ['fresh output'])
  } finally {
    page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true })
    restoreWindow()
  }
})

function waitForMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function installedApplicationIconResolver(): (request: ChatApplicationIconRequest) => Promise<string | null> {
  const resolveIcon = installedShimWindow().browserShell?.resolveChatApplicationIcon
  assert.equal(typeof resolveIcon, 'function')
  return resolveIcon as (request: ChatApplicationIconRequest) => Promise<string | null>
}

test('terminal page commands do not wait for the general host adapter or leak onto its channel', async () => {
  const page = createFakeContentViewPage({ autoReady: false })
  const restoreWindow = installFakeWindow(page)
  try {
    Object.assign(installedShimWindow().location, { href: 'radius://terminal/?scopeId=s&conversationId=c&terminalInstanceId=t' })
    installRadiusCoreSurfaceBrowserShellShim()
    const terminal = installedShimWindow().browserShell?.terminal as { start(request: unknown): Promise<unknown> }
    const starting = terminal.start({ ownerId: 'view', scopeId: 's' })
    page.dispatch(nativeTerminalChannel(RADIUS_CORE_API_READY_CHANNEL), { ready: true })
    await waitForMicrotasks()
    const requests = postedOnChannel(page, nativeTerminalChannel(RADIUS_CORE_API_REQUEST_CHANNEL))
    assert.equal(requests.length, 1)
    const request = requests[0].payload as { requestId: string; path: string; sequence: number }
    assert.equal(request.path, 'terminal.start')
    assert.equal(request.sequence, 1)
    assert.equal(postedOnChannel(page, RADIUS_CORE_API_REQUEST_CHANNEL).length, 0)
    page.dispatch(nativeTerminalChannel(RADIUS_CORE_API_RESPONSE_CHANNEL), {
      requestId: request.requestId, success: true, result: { success: true },
    })
    assert.deepEqual(await starting, { success: true })
  } finally {
    page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true })
    page.dispatch(nativeTerminalChannel(RADIUS_CORE_API_READY_CHANNEL), { ready: true })
    restoreWindow()
  }
})

test('the page shortcut adapter delivers valid events once and releases its listener', () => {
  const page = createFakeContentViewPage()
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const subscribe = installedShimWindow().browserShell?.onBrowserShortcut as (
      listener: (event: BrowserShortcutTriggerEvent) => void
    ) => () => void
    const received: BrowserShortcutTriggerEvent[] = []
    const release = subscribe(event => received.push(event))
    const event = { id: 'chat.copy-branch', dispatchedAtEpochMs: 123 } as const
    page.dispatch(BROWSER_SHORTCUT_TRIGGER_CHANNEL, {})
    page.dispatch(BROWSER_SHORTCUT_TRIGGER_CHANNEL, event)
    assert.deepEqual(received, [event])
    release()
    page.dispatch(BROWSER_SHORTCUT_TRIGGER_CHANNEL, event)
    assert.deepEqual(received, [event])
  } finally {
    restoreWindow()
  }
})

test('worktree setup methods wait for readiness and retain their request and response contracts', async () => {
  const page = createFakeContentViewPage({ autoReady: false })
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const worktrees = installedShimWindow().browserShell?.worktrees as {
      getSetup: (request: BrowserShellWorktreeSetupRequest) => Promise<BrowserShellWorktreeSetupResponse>
      runSetup: (request: BrowserShellWorktreeSetupRequest) => Promise<BrowserShellWorktreeSetupResponse>
    }
    assert.equal(typeof worktrees?.getSetup, 'function')
    assert.equal(typeof worktrees?.runSetup, 'function')
    const input = { workspaceId: 'worktree-1', rootPath: '/worktree',
      automationContext: { groupId: 'group-1', tabId: 'tab-1', windowId: 'window-1' } }
    const pending = worktrees.getSetup(input)
    assert.equal(postedOnChannel(page, RADIUS_CORE_API_REQUEST_CHANNEL).length, 0)
    page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true })
    const read = await findApiRequest(page, 'worktrees.getSetup')
    assert.deepEqual(read.args, [input])
    const response: BrowserShellWorktreeSetupResponse = { success: true, snapshot: {
      workspaceId: 'worktree-1', projectPath: '/worktree', status: 'failed', output: 'Setup log',
    } }
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, { requestId: read.requestId, success: true, result: response })
    assert.deepEqual(await pending, response)
    const retry = worktrees.runSetup(input)
    const run = await findApiRequest(page, 'worktrees.runSetup')
    assert.deepEqual(run.args, [input])
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, { requestId: run.requestId, success: true,
      result: { success: false, error: 'Worktree is being deleted.' } })
    assert.deepEqual(await retry, { success: false, error: 'Worktree is being deleted.' })
  } finally {
    page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true })
    restoreWindow()
  }
})

test('the setup adapter preserves an existing direct preload worktrees API', () => {
  const page = createFakeContentViewPage()
  const restoreWindow = installFakeWindow(page)
  try {
    const direct = { getSetup: () => {}, runSetup: () => {}, list: () => {} }
    installedShimWindow().browserShell = { worktrees: direct }
    installRadiusCoreSurfaceBrowserShellShim()
    assert.equal(installedShimWindow().browserShell?.worktrees, direct)
  } finally { restoreWindow() }
})

async function findApiRequest(
  page: FakeContentViewPage,
  path: string,
): Promise<{ requestId: string; path: string; args: unknown[] }> {
  await waitForMicrotasks()
  const request = page.posted
    .filter((entry) => entry.channel === RADIUS_CORE_API_REQUEST_CHANNEL)
    .map((entry) => entry.payload as { requestId: string; path: string; args: unknown[] })
    .find((entry) => entry.path === path)
  assert.ok(request, `Expected Corona API request for ${path}`)
  return request
}

test('Corona shim exposes chrome.corona and does not install chrome.radius', async () => {
  const page = createFakeContentViewPage()
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const corona = installedChromeCorona()
    const agent = corona.agent as { getSubagents: (request: unknown) => Promise<unknown> }
    const subagentsPromise = agent.getSubagents({ conversationId: 'own', threadId: 'child' })
    const subagentsRequest = await findApiRequest(page, 'agent.getSubagents')
    assert.deepEqual(subagentsRequest.args, [{ conversationId: 'own', threadId: 'child' }])
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, { requestId: subagentsRequest.requestId, success: true, result: { ok: true, agents: [] } })
    assert.deepEqual(await subagentsPromise, { ok: true, agents: [] })

    for (const key of [
      'ready',
      'runtime',
      'capabilities',
      'permissions',
      'state',
      'views',
      'clipboard',
      'tabs',
      'credentials',
      'windows',
      'profiles',
      'commands',
      'workspace',
      'fs',
      'agent',
      'projectGit',
      'terminal',
      'settings',
      'skills',
      'debugLog',
    ]) {
      assert.ok(key in corona, `chrome.corona.${key} is exposed`)
    }

    const runtimeApi = corona.runtime as Record<string, unknown>
    for (const key of ['getContext', 'getSurfaceState', 'subscribe', 'watch', 'onSurfaceStateChanged']) {
      assert.equal(typeof runtimeApi[key], 'function', `chrome.corona.runtime.${key} is exposed`)
    }

    assert.deepEqual(await corona.ready, {
      apiVersion: 1,
      surfaceName: null,
      href: 'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/pages/diffs/index.html',
      hostReady: true,
    })

    const contextPromise = (corona.runtime as {
      getContext: () => Promise<unknown>
    }).getContext()
    const request = await findApiRequest(page, 'runtime.getContext')
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, {
      requestId: request.requestId,
      success: true,
      result: {
        apiVersion: 1,
        surfaceName: 'diffs',
        href: 'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/pages/diffs/index.html',
        hostReady: true,
      },
    })
    assert.deepEqual(await contextPromise, {
      apiVersion: 1,
      surfaceName: 'diffs',
      href: 'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/pages/diffs/index.html',
      hostReady: true,
    })
  } finally {
    restoreWindow()
  }
})

test('Corona runtime live state is backed by host surface snapshots', async () => {
  const page = createFakeContentViewPage()
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const corona = installedChromeCorona()
    const runtime = corona.runtime as {
      subscribe: (callback: (snapshot: unknown) => void) => () => void
      getSurfaceState: () => Promise<unknown>
    }
    const initialSurfaceState = {
      namespace: 'corona',
      apiVersion: 1,
      hostReady: true,
      disposed: false,
      webContentsId: 42,
      surfaceName: 'diffs',
      href: 'chrome-extension://surface/initial.html',
      page: null,
      activeSubscriptions: [],
      webContents: {
        id: 42,
        url: 'chrome-extension://surface/initial.html',
        ready: true,
        destroyed: false,
        state: {},
      },
    }
    const updatedSurfaceState = {
      ...initialSurfaceState,
      href: 'chrome-extension://surface/updated.html',
      webContents: {
        ...initialSurfaceState.webContents,
        url: 'chrome-extension://surface/updated.html',
      },
    }
    const snapshots: unknown[] = []

    const directSnapshotPromise = runtime.getSurfaceState()
    const directSnapshotRequest = await findApiRequest(page, 'runtime.getSurfaceState')
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, {
      requestId: directSnapshotRequest.requestId,
      success: true,
      result: initialSurfaceState,
    })
    assert.deepEqual(await directSnapshotPromise, initialSurfaceState)

    const unsubscribe = runtime.subscribe((snapshot) => snapshots.push(snapshot))
    const snapshotRequest = (await waitForMicrotasks().then(() => postedOnChannel(page, RADIUS_CORE_API_REQUEST_CHANNEL)))
      .map((entry) => entry.payload as { requestId: string; path: string; args: unknown[] })
      .filter((entry) => entry.path === 'runtime.getSurfaceState')
      .at(-1)
    assert.ok(snapshotRequest)
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, {
      requestId: snapshotRequest.requestId,
      success: true,
      result: initialSurfaceState,
    })

    await waitForMicrotasks()
    const subscribe = postedOnChannel(page, RADIUS_CORE_API_SUBSCRIBE_CHANNEL)
      .map((entry) => entry.payload as { subscriptionId: string; path: string; args: unknown[] })
      .find((entry) => entry.path === 'runtime.onSurfaceStateChanged')
    assert.ok(subscribe)

    page.dispatch(RADIUS_CORE_API_EVENT_CHANNEL, {
      subscriptionId: subscribe.subscriptionId,
      payload: updatedSurfaceState,
    })

    assert.deepEqual(snapshots, [initialSurfaceState, updatedSurfaceState])
    unsubscribe()
  } finally {
    restoreWindow()
  }
})

test('Corona shim exposes settings updates through browserShell', async () => {
  const page = createFakeContentViewPage()
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const browserShell = installedShimWindow().browserShell as {
      updateSettingsPreferences: (updates: Record<string, unknown>) => Promise<Record<string, unknown>>
    }

    const updatePromise = browserShell.updateSettingsPreferences({ preferredEditor: 'vscode' })
    const request = await findApiRequest(page, 'settings.updatePreferences')
    assert.deepEqual(request.args, [{ preferredEditor: 'vscode' }])
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, {
      requestId: request.requestId,
      success: true,
      result: { preferredEditor: 'vscode' },
    })

    assert.deepEqual(await updatePromise, { preferredEditor: 'vscode' })
  } finally {
    restoreWindow()
  }
})

test('Corona credentials exposes suggestion, choice, and fill requests without password material', async () => {
  const page = createFakeContentViewPage()
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const corona = installedChromeCorona()
    const credentials = corona.credentials as {
      getSuggestions: (request: unknown) => Promise<unknown>
      choose: (request: unknown) => Promise<unknown>
      fill: (request: unknown) => Promise<unknown>
    }

    const suggestionsPromise = credentials.getSuggestions({ tabId: 7, reason: 'login' })
    const suggestionsRequest = await findApiRequest(page, 'credentials.getSuggestions')
    assert.deepEqual(suggestionsRequest.args, [{ tabId: 7, reason: 'login' }])
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, {
      requestId: suggestionsRequest.requestId,
      success: true,
      result: {
        suggestions: [{
          id: 'opaque-id',
          kind: 'password',
          username: 'quentin@example.test',
          site: 'example.test',
        }],
      },
    })
    assert.deepEqual(await suggestionsPromise, {
      suggestions: [{
        id: 'opaque-id',
        kind: 'password',
        username: 'quentin@example.test',
        site: 'example.test',
      }],
    })

    const choosePromise = credentials.choose({ tabId: 7, suggestionId: 'opaque-id' })
    const chooseRequest = await findApiRequest(page, 'credentials.choose')
    assert.deepEqual(chooseRequest.args, [{ tabId: 7, suggestionId: 'opaque-id' }])
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, {
      requestId: chooseRequest.requestId,
      success: true,
      result: { credentialRef: 'credential-ref:opaque', username: 'quentin@example.test' },
    })
    assert.deepEqual(await choosePromise, {
      credentialRef: 'credential-ref:opaque',
      username: 'quentin@example.test',
    })

    const fillPromise = credentials.fill({
      tabId: 7,
      credentialRef: 'credential-ref:opaque',
      fieldHint: 'password',
      submit: true,
      password: 'must-not-cross-corona',
    })
    const fillRequest = await findApiRequest(page, 'credentials.fill')
    assert.deepEqual(fillRequest.args, [{
      tabId: 7,
      credentialRef: 'credential-ref:opaque',
      fieldHint: 'password',
      submit: true,
    }])
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, {
      requestId: fillRequest.requestId,
      success: true,
      result: { success: true, filledFields: ['password'] },
    })
    assert.deepEqual(await fillPromise, { success: true, filledFields: ['password'] })
  } finally {
    restoreWindow()
  }
})

test('Corona agent exposes chat commands and host snapshots over private bridge channels', () => {
  const page = createFakeContentViewPage()
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const corona = installedChromeCorona()
    const agent = corona.agent as {
      sendCommand: (command: unknown) => void
      onSnapshot: (callback: (snapshot: unknown) => void) => () => void
    }
    const snapshots: unknown[] = []

    const unsubscribe = agent.onSnapshot((snapshot) => {
      snapshots.push(snapshot)
    })
    agent.sendCommand({ type: 'ready', chatId: 'chat:abc' })

    const chatCommands = postedOnChannel(page, 'chat:command')
    assert.equal(chatCommands.length, 1)
    assert.deepEqual(chatCommands[0]?.payload, { type: 'ready', chatId: 'chat:abc' })

    page.dispatch('chat:snapshot', {
      route: { chatId: 'chat:abc', exists: true },
      session: { isStreaming: false, faviconStatus: null, errorMessage: null, messageCount: 0, messages: [] },
    })
    assert.deepEqual(snapshots, [
      {
        route: { chatId: 'chat:abc', exists: true },
        session: { isStreaming: false, faviconStatus: null, errorMessage: null, messageCount: 0, messages: [] },
      },
    ])

    unsubscribe()
    page.dispatch('chat:snapshot', {
      route: { chatId: 'chat:abc', exists: true },
      session: { isStreaming: true, faviconStatus: 'streaming', errorMessage: null, messageCount: 0, messages: [] },
    })
    assert.equal(snapshots.length, 1)
  } finally {
    restoreWindow()
  }
})

test('chat application icons use the ContentView request bridge after host readiness', async () => {
  const page = createFakeContentViewPage({ autoReady: false })
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const resolveIcon = installedApplicationIconResolver()
    const app = { applicationId: 'com.apple.Preview', applicationName: 'Preview' }
    const iconPromise = resolveIcon(app)
    assert.equal(postedOnChannel(page, RADIUS_CORE_API_REQUEST_CHANNEL).length, 0)

    page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true })
    const request = await findApiRequest(page, 'agent.resolveApplicationIcon')
    assert.deepEqual(request.args, [app])
    const icon = 'data:image/png;base64,cHJldmlldw=='
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, {
      requestId: request.requestId,
      success: true,
      result: icon,
    })
    assert.equal(await iconPromise, icon)
    assert.equal((installedChromeCorona().agent as Record<string, unknown>).resolveApplicationIcon, resolveIcon)
  } finally {
    page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true })
    restoreWindow()
  }
})

test('chat application icon bridge preserves missing icons and reports lookup failures', async () => {
  for (const response of [
    { success: true, result: null },
    { success: false, error: 'Icon lookup failed', errorCode: 'REQUEST_FAILED' },
  ]) {
    const page = createFakeContentViewPage()
    const restoreWindow = installFakeWindow(page)
    try {
      installRadiusCoreSurfaceBrowserShellShim()
      const iconPromise = installedApplicationIconResolver()({ applicationName: 'Missing app' })
      const request = await findApiRequest(page, 'agent.resolveApplicationIcon')
      page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, { requestId: request.requestId, ...response })
      if (response.success) {
        assert.equal(await iconPromise, null)
      } else {
        await assert.rejects(iconPromise, (error) => CoronaApiError.is(error, 'REQUEST_FAILED'))
      }
    } finally {
      restoreWindow()
    }
  }
})

test('chat application icon shim preserves an existing preload resolver', async () => {
  const page = createFakeContentViewPage()
  const restoreWindow = installFakeWindow(page)
  try {
    const requests: ChatApplicationIconRequest[] = []
    const directResolver = async (request: ChatApplicationIconRequest) => {
      requests.push(request)
      return 'data:image/png;base64,ZGlyZWN0'
    }
    // Only the one member the shim reads: the whole bridge is not needed to test it.
    installedShimWindow().browserShell = { resolveChatApplicationIcon: directResolver } as unknown as ReturnType<typeof installedShimWindow>['browserShell']
    installRadiusCoreSurfaceBrowserShellShim()
    assert.equal(installedApplicationIconResolver(), directResolver)
    assert.equal(await installedApplicationIconResolver()({ applicationName: 'Preview' }), 'data:image/png;base64,ZGlyZWN0')
    assert.deepEqual(requests, [{ applicationName: 'Preview' }])
    assert.equal(postedOnChannel(page, RADIUS_CORE_API_REQUEST_CHANNEL).length, 0)
  } finally {
    restoreWindow()
  }
})

test('Corona projectGit waits for readiness and sends typed host API requests', async () => {
  const page = createFakeContentViewPage({ autoReady: false })
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const corona = installedChromeCorona()
    const projectGit = corona.projectGit as { status: (request: unknown) => Promise<unknown> }

    const resultPromise = projectGit.status({ projectPath: '/repo/app' })
    assert.equal(postedOnChannel(page, RADIUS_CORE_API_REQUEST_CHANNEL).length, 0)

    page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true })
    const request = await findApiRequest(page, 'projectGit.status')
    assert.deepEqual(request.args, [{ projectPath: '/repo/app' }])

    const response: RadiusCoreApiResponse = {
      requestId: request.requestId,
      success: true,
      result: { clean: true },
    }
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, response)

    assert.deepEqual(await resultPromise, { clean: true })
  } finally {
    restoreWindow()
  }
})

test('Corona recovers after a readiness timeout without replaying failed requests or poisoning subscriptions', async () => {
  const page = createFakeContentViewPage({ autoReady: false })
  const restoreWindow = installFakeWindow(page)
  const timeouts = new Map<number, () => void>()
  let nextTimer = 0
  Object.assign(installedShimWindow(), {
    setTimeout: (callback: () => void) => { const id = ++nextTimer; timeouts.set(id, callback); return id },
    clearTimeout: (id: number) => timeouts.delete(id),
  })
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const corona = installedChromeCorona()
    const shell = installedShimWindow().browserShell as {
      getKeybindingsSnapshot: () => Promise<unknown>
      onKeybindingsUpdated: (callback: (payload: unknown) => void) => () => void
    }
    const updates: unknown[] = []
    const stop = shell.onKeybindingsUpdated(payload => updates.push(payload))
    const stopBeforeReady = shell.onKeybindingsUpdated(() => assert.fail('disposed subscription fired'))
    stopBeforeReady()
    const failedRequest = shell.getKeybindingsSnapshot()
    const initialReady = corona.ready as Promise<unknown>
    const rejectedRequest = assert.rejects(failedRequest, error => CoronaApiError.is(error, 'HOST_NOT_READY'))
    const rejectedReady = assert.rejects(initialReady, error => CoronaApiError.is(error, 'HOST_NOT_READY'))
    assert.equal(timeouts.size, 1)
    ;[...timeouts.values()][0]()
    await Promise.all([rejectedRequest, rejectedReady])
    assert.deepEqual(updates, [], 'transport errors must not be delivered as state snapshots')
    assert.equal(postedOnChannel(page, RADIUS_CORE_API_REQUEST_CHANNEL).length, 0)

    const lateUpdates: unknown[] = []
    const stopAfterTimeout = shell.onKeybindingsUpdated(payload => lateUpdates.push(payload))
    page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true })
    await waitForMicrotasks()
    page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true })
    await waitForMicrotasks()
    assert.equal(postedOnChannel(page, RADIUS_CORE_API_REQUEST_CHANNEL).length, 0, 'a timed-out request is never replayed')
    const posted = postedOnChannel(page, RADIUS_CORE_API_SUBSCRIBE_CHANNEL)
    assert.equal(posted.length, 2, 'live subscriptions attach exactly once after late readiness')
    const snapshot = { version: 1, platform: 'darwin', commands: [] }
    for (const entry of posted) {
      const { subscriptionId } = entry.payload as { subscriptionId: string }
      page.dispatch(RADIUS_CORE_API_EVENT_CHANNEL, { subscriptionId, payload: snapshot })
    }
    assert.deepEqual(updates, [snapshot])
    assert.deepEqual(lateUpdates, [snapshot])
    assert.equal((await corona.ready as { hostReady: boolean }).hostReady, true)
    const recoveredRequest = shell.getKeybindingsSnapshot()
    const request = await findApiRequest(page, 'settings.getKeybindings')
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, { requestId: request.requestId, success: true, result: snapshot })
    assert.deepEqual(await recoveredRequest, snapshot)
    stop()
    stopAfterTimeout()
    assert.equal(postedOnChannel(page, RADIUS_CORE_API_UNSUBSCRIBE_CHANNEL).length, 2)
    for (const entry of posted) {
      const { subscriptionId } = entry.payload as { subscriptionId: string }
      page.dispatch(RADIUS_CORE_API_EVENT_CHANNEL, { subscriptionId, payload: snapshot })
    }
    assert.equal(updates.length, 1)
    assert.equal(lateUpdates.length, 1)
    assert.equal(timeouts.size, 0)
  } finally {
    page.dispatch(RADIUS_CORE_API_READY_CHANNEL, { ready: true })
    restoreWindow()
  }
})

test('Corona shim unwraps legacy one-argument response payloads', async () => {
  const page = createFakeContentViewPage()
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const corona = installedChromeCorona()
    const projectGit = corona.projectGit as { status: (request: unknown) => Promise<unknown> }

    const resultPromise = projectGit.status({ projectPath: '/repo/app' })
    const request = await findApiRequest(page, 'projectGit.status')
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, [{
      requestId: request.requestId,
      success: true,
      result: { clean: true },
    } satisfies RadiusCoreApiResponse])

    assert.deepEqual(await resultPromise, { clean: true })
  } finally {
    restoreWindow()
  }
})

test('Corona terminal subscriptions use explicit unsubscribe', async () => {
  const page = createFakeContentViewPage()
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const corona = installedChromeCorona()
    const terminal = corona.terminal as {
      onData: (terminalId: string, callback: (payload: unknown) => void) => () => void
    }
    const events: unknown[] = []

    assert.equal(installedShimWindow().browserShell?.terminal, terminal)

    const unsubscribe = terminal.onData('terminal-1', (payload) => {
      events.push(payload)
    })
    await waitForMicrotasks()
    const subscribeRequests = page.posted.filter((entry) => entry.channel === RADIUS_CORE_API_SUBSCRIBE_CHANNEL)
    assert.equal(subscribeRequests.length, 1)
    const subscribe = subscribeRequests[0]?.payload as { subscriptionId: string; path: string; args: unknown[] }
    assert.equal(subscribe.path, 'terminal.onData')
    assert.deepEqual(subscribe.args, ['terminal-1'])

    page.dispatch(RADIUS_CORE_API_EVENT_CHANNEL, {
      subscriptionId: subscribe.subscriptionId,
      payload: { data: 'hello' },
    })
    assert.deepEqual(events, [{ data: 'hello' }])

    page.dispatch(RADIUS_CORE_API_EVENT_CHANNEL, [{
      subscriptionId: subscribe.subscriptionId,
      payload: { data: 'array-wrapped' },
    }])
    assert.deepEqual(events, [{ data: 'hello' }, { data: 'array-wrapped' }])

    unsubscribe()
    const unsubscribeRequests = page.posted.filter((entry) => entry.channel === RADIUS_CORE_API_UNSUBSCRIBE_CHANNEL)
    assert.equal(unsubscribeRequests.length, 1)
    assert.deepEqual(unsubscribeRequests[0]?.payload, { subscriptionId: subscribe.subscriptionId })

    page.dispatch(RADIUS_CORE_API_EVENT_CHANNEL, {
      subscriptionId: subscribe.subscriptionId,
      payload: { data: 'after-unsubscribe' },
    })
    assert.deepEqual(events, [{ data: 'hello' }, { data: 'array-wrapped' }])
  } finally {
    restoreWindow()
  }
})

test('Corona terminal API preserves direct contentview preload terminal on Radius Core pages', async () => {
  const page = createFakeContentViewPage()
  const restoreWindow = installFakeWindow(page)
  try {
    let directTerminalSubscribeCount = 0
    const directTerminal = {
      onData: () => {
        directTerminalSubscribeCount += 1
        return () => {}
      },
    }
    const fakeWindow = installedShimWindow() as unknown as { browserShell?: Record<string, unknown> }
    fakeWindow.browserShell = {
      terminal: directTerminal,
    }

    installRadiusCoreSurfaceBrowserShellShim()
    const corona = installedChromeCorona()
    const terminal = corona.terminal as {
      onData: (terminalId: string, callback: (payload: unknown) => void) => () => void
    }

    assert.notEqual(installedShimWindow().browserShell?.terminal, terminal)
    assert.equal(installedShimWindow().browserShell?.terminal, directTerminal)

    const unsubscribe = terminal.onData('terminal-1', () => {})
    await waitForMicrotasks()
    unsubscribe()

    const subscribeRequests = page.posted.filter((entry) => entry.channel === RADIUS_CORE_API_SUBSCRIBE_CHANNEL)
    assert.equal(subscribeRequests.length, 1)
    assert.equal(directTerminalSubscribeCount, 0)

    const directUnsubscribe = (installedShimWindow().browserShell?.terminal as unknown as typeof directTerminal)
      .onData('terminal-1', () => {})
    directUnsubscribe()
    assert.equal(directTerminalSubscribeCount, 1)
  } finally {
    restoreWindow()
  }
})

test('Corona capabilities and typed errors are surfaced through the SDK', async () => {
  const page = createFakeContentViewPage()
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const corona = installedChromeCorona()
    const capabilities = corona.capabilities as {
      has: (capability: string) => Promise<boolean>
      require: (capability: string) => Promise<void>
    }

    const hasPromise = capabilities.has('tabs.create')
    const hasRequest = await findApiRequest(page, 'capabilities.has')
    assert.deepEqual(hasRequest.args, [{ capability: 'tabs.create' }])
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, {
      requestId: hasRequest.requestId,
      success: true,
      result: false,
    })
    assert.equal(await hasPromise, false)

    const requirePromise = capabilities.require('tabs.create')
    const requireRequest = await findApiRequest(page, 'capabilities.require')
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, {
      requestId: requireRequest.requestId,
      success: false,
      error: 'Missing Corona capability: tabs.create',
      errorCode: 'MISSING_CAPABILITY',
    })
    await assert.rejects(
      requirePromise,
      (error) => CoronaApiError.is(error, 'MISSING_CAPABILITY') &&
        error.path === 'capabilities.require' &&
        error.requestId === requireRequest.requestId,
    )
  } finally {
    restoreWindow()
  }
})

test('Corona runtime explain merges host and client diagnostics', async () => {
  const page = createFakeContentViewPage()
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const corona = installedChromeCorona()
    const runtime = corona.runtime as { explain: () => Promise<unknown> }

    const explainPromise = runtime.explain()
    const explainRequest = await findApiRequest(page, 'runtime.explain')
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, {
      requestId: explainRequest.requestId,
      success: true,
      result: {
        context: { surfaceName: 'diffs' },
        transport: { kind: 'electron-contentview-platform-api' },
      },
    })

    const explain = await explainPromise as {
      transport?: { kind?: string }
      client?: {
        transport?: { available?: boolean; channels?: Record<string, string> }
        hostReady?: boolean
      }
    }
    assert.equal(explain.transport?.kind, 'electron-contentview-platform-api')
    assert.equal(explain.client?.transport?.available, true)
    assert.equal(explain.client?.hostReady, true)
    assert.equal(explain.client?.transport?.channels?.request, RADIUS_CORE_API_REQUEST_CHANNEL)
  } finally {
    restoreWindow()
  }
})

test('Corona live state delivers the current snapshot before streamed updates', async () => {
  const page = createFakeContentViewPage()
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const corona = installedChromeCorona()
    const settings = corona.settings as {
      subscribe: (callback: (snapshot: unknown) => void) => () => void
    }
    const snapshots: unknown[] = []

    const unsubscribe = settings.subscribe((snapshot) => snapshots.push(snapshot))
    const snapshotRequest = await findApiRequest(page, 'settings.getPreferences')
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, {
      requestId: snapshotRequest.requestId,
      success: true,
      result: { theme: 'dark' },
    })

    await waitForMicrotasks()
    const subscribe = postedOnChannel(page, RADIUS_CORE_API_SUBSCRIBE_CHANNEL)
      .map((entry) => entry.payload as { subscriptionId: string; path: string; args: unknown[] })
      .find((entry) => entry.path === 'settings.onPreferencesUpdated')
    assert.ok(subscribe)

    page.dispatch(RADIUS_CORE_API_EVENT_CHANNEL, {
      subscriptionId: subscribe.subscriptionId,
      payload: { theme: 'light' },
    })

    assert.deepEqual(snapshots, [{ theme: 'dark' }, { theme: 'light' }])
    unsubscribe()
  } finally {
    restoreWindow()
  }
})

test('Corona shim exposes browserShell skills through the host API bridge', async () => {
  const page = createFakeContentViewPage()
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const shell = installedShimWindow().browserShell as {
      skills: {
        load: () => Promise<unknown>
        get: (skillId: string) => Promise<unknown>
        onChanged: (callback: () => void) => () => void
      }
    }
    const changeEvents: string[] = []

    const loadPromise = shell.skills.load()
    const loadRequest = await findApiRequest(page, 'skills.load')
    assert.deepEqual(loadRequest.args, [])
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, {
      requestId: loadRequest.requestId,
      success: true,
      result: { success: true, skills: [{ id: 'github', name: 'GitHub' }] },
    })
    assert.deepEqual(await loadPromise, { success: true, skills: [{ id: 'github', name: 'GitHub' }] })

    const getPromise = shell.skills.get('github')
    const getRequest = await findApiRequest(page, 'skills.get')
    assert.deepEqual(getRequest.args, ['github'])
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, {
      requestId: getRequest.requestId,
      success: true,
      result: { success: true, content: '# GitHub' },
    })
    assert.deepEqual(await getPromise, { success: true, content: '# GitHub' })

    const unsubscribe = shell.skills.onChanged(() => {
      changeEvents.push('changed')
    })
    await waitForMicrotasks()
    const skillSubscriptions = postedOnChannel(page, RADIUS_CORE_API_SUBSCRIBE_CHANNEL)
    assert.equal(skillSubscriptions.length, 1)
    const subscribe = skillSubscriptions[0]?.payload as { subscriptionId: string; path: string; args: unknown[] }
    assert.equal(subscribe.path, 'skills.onChanged')
    assert.deepEqual(subscribe.args, [])

    page.dispatch(RADIUS_CORE_API_EVENT_CHANNEL, {
      subscriptionId: subscribe.subscriptionId,
      payload: {},
    })
    assert.deepEqual(changeEvents, ['changed'])

    unsubscribe()
    const unsubscribeRequests = postedOnChannel(page, RADIUS_CORE_API_UNSUBSCRIBE_CHANNEL)
    assert.equal(unsubscribeRequests.length, 1)
    assert.deepEqual(unsubscribeRequests[0]?.payload, { subscriptionId: subscribe.subscriptionId })
  } finally {
    restoreWindow()
  }
})

test('Corona shim acknowledges permission replies through the host API', async () => {
  const page = createFakeContentViewPage()
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const shell = installedShimWindow().browserShell as unknown as {
      chatPermissionReply: (payload: unknown) => Promise<unknown>
      openSettings: (options?: { section?: string }) => Promise<void>
      onBrowserShortcut: (listener: unknown) => () => void
      setKeybindingConflictPolicy: (...args: unknown[]) => Promise<unknown>
    }

    const permissionReply = shell.chatPermissionReply({
      requestId: 'request-1',
      permissionId: 'permission-1',
      decision: 'allow_once',
    })
    const permissionRequest = await findApiRequest(page, 'agent.replyToPermission')
    assert.deepEqual(permissionRequest.args, [{
      requestId: 'request-1',
      permissionId: 'permission-1',
      decision: 'allow_once',
    }])
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, {
      requestId: permissionRequest.requestId,
      success: true,
      result: { ok: true },
    })
    assert.deepEqual(await permissionReply, { ok: true })

    await shell.openSettings({ section: 'chat' })
    const unsubscribeShortcut = shell.onBrowserShortcut(() => {})
    assert.equal(typeof unsubscribeShortcut, 'function')
    unsubscribeShortcut()
    await shell.setKeybindingConflictPolicy('terminal.split-down', 'radius-first')

    const chatCommands = postedOnChannel(page, 'chat:command')
    assert.equal(chatCommands.length, 1)
    assert.deepEqual(chatCommands[0]?.payload, {
      type: 'open-settings',
      section: 'chat',
    })
  } finally {
    restoreWindow()
  }
})

test('Corona shim routes clipboard writes through the host API', async () => {
  const page = createFakeContentViewPage()
  const restoreWindow = installFakeWindow(page)
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const shell = installedShimWindow().browserShell as unknown as {
      writeClipboardText: (text: string) => Promise<boolean>
    }

    const copyPromise = shell.writeClipboardText('copied from chat')
    const request = await findApiRequest(page, 'clipboard.writeText')
    assert.deepEqual(request.args, [{ text: 'copied from chat' }])
    page.dispatch(RADIUS_CORE_API_RESPONSE_CHANNEL, {
      requestId: request.requestId,
      success: true,
      result: true,
    })

    assert.equal(await copyPromise, true)
  } finally {
    restoreWindow()
  }
})

test('Corona shim fails closed when no contentview bridge is available', async () => {
  const restoreWindow = installFakeWindow()
  try {
    installRadiusCoreSurfaceBrowserShellShim()
    const corona = installedChromeCorona()
    const projectGit = corona.projectGit as { status: (request: unknown) => Promise<unknown> }
    const agent = corona.agent as { sendCommand: (command: unknown) => void }
    const shell = installedShimWindow().browserShell as {
      chatPermissionReply: (payload: unknown) => Promise<unknown>
      openSettings: (options?: { section?: string }) => Promise<void>
    }

    await assert.rejects(
      () => projectGit.status({ projectPath: '/repo/app' }),
      (error) => error instanceof CoronaApiError && error.code === 'HOST_NOT_READY',
    )
    assert.throws(
      () => agent.sendCommand({ type: 'ready', chatId: 'chat:abc' }),
      /Corona bridge is unavailable/,
    )
    await assert.rejects(
      () => shell.chatPermissionReply({ requestId: 'request-1', permissionId: 'permission-1', decision: 'allow_once' }),
      /Corona host did not become ready|Corona bridge is unavailable/,
    )
    assert.throws(
      () => {
        void shell.openSettings({ section: 'chat' })
      },
      /Corona bridge is unavailable/,
    )

    const explain = await (corona.runtime as { explain: () => Promise<unknown> }).explain() as {
      client?: { transport?: { available?: boolean } }
      error?: { code?: string }
    }
    assert.equal(explain.client?.transport?.available, false)
    assert.equal(explain.error?.code, 'HOST_NOT_READY')
  } finally {
    restoreWindow()
  }
})

test('Corona registry helpers and mock Corona make local development permissive by default', async () => {
  assert.equal(getCoronaActionPath('tabs', 'create'), 'tabs.create')
  assert.equal(getCoronaActionPath('credentials', 'fill'), 'credentials.fill')
  assert.equal(allCoronaRegistryPaths('actions').includes('tabs.create'), true)
  assert.equal(allCoronaRegistryPaths('actions').includes('credentials.getSuggestions'), true)
  assert.equal(allCoronaRegistryPaths('actions').includes('downloads.list'), false)

  const corona = createMockCorona()
  assert.equal(await corona.capabilities.has('tabs.create'), true)
  assert.equal(await corona.capabilities.has('credentials.fill'), true)
  await corona.capabilities.require('tabs.create')
  assert.equal((await corona.runtime.getSurfaceState()).namespace, 'corona')

  const snapshots: unknown[] = []
  const unsubscribe = corona.tabs.subscribe((snapshot) => snapshots.push(snapshot))
  corona.__mock.setState('tabs', {
    tabs: [{ id: 1, url: 'https://example.com' }],
    groups: [],
    surfaceTabs: [],
    windowId: 1,
  })
  unsubscribe()
  assert.deepEqual(snapshots, [
    { tabs: [], groups: [], surfaceTabs: [], windowId: 1 },
    {
      tabs: [{ id: 1, url: 'https://example.com' }],
      groups: [],
      surfaceTabs: [],
      windowId: 1,
    },
  ])

  await (corona.tabs as unknown as { create: (request: { url: string }) => Promise<unknown> })
    .create({ url: 'https://example.com' })
  assert.deepEqual(corona.__mock.requests.at(-1), {
    path: 'tabs.create',
    args: [{ url: 'https://example.com' }],
  })

  await corona.credentials.getSuggestions({ tabId: 1, reason: 'login' })
  assert.deepEqual(corona.__mock.requests.at(-1), {
    path: 'credentials.getSuggestions',
    args: [{ tabId: 1, reason: 'login' }],
  })

  corona.__mock.revoke('tabs.create')
  await assert.rejects(
    () => corona.capabilities.require('tabs.create'),
    (error) => CoronaApiError.is(error, 'MISSING_CAPABILITY') && error.capability === 'tabs.create',
  )
})
