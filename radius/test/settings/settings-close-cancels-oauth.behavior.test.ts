import assert from 'node:assert/strict'
import { basename } from 'node:path'
import test from 'node:test'

import { loadSourceDeclarations } from '../helpers/source-declarations'

// Runs the real settings-router close path (presenter onClose, closeSettingsWindow,
// bridge loss, shutdown) and its OAuth/watcher bookkeeping. Electron, the
// native bridge, the agent-auth service and other-Mac sign-ins are fakes.

type Flow = { controller: AbortController; harnessId: string; setupLaneId?: string; version: number }

function harness(options: { platform?: string; bridgeAvailable?: boolean; releasedProviders?: string[] } = {}) {
  const effects: string[] = []
  const laneStates: string[] = []
  const providerStates: string[] = []
  const cancelOwners: string[] = []
  const presenters: Array<{ deps: Record<string, () => void>; closed: number }> = []
  const timers = new Map<number, () => void>()
  let nextTimer = 0
  const watchers: Array<{ paths: string[]; options: Record<string, unknown>; handlers: Map<string, (path: string) => void>; closed: boolean }> = []

  class FakePresenter {
    closed = 0
    constructor(public deps: Record<string, () => void>) { presenters.push(this) }
    close() { this.closed += 1; effects.push('presenter.close') }
  }

  const router = loadSourceDeclarations('src/main/features/settings/settings-router.ts', [
    'macPresenter', 'latestMacOptions', 'macRefreshTimer', 'macRefreshPreserveFocus', 'macRefreshHarnessAuthMode',
    'providerConfigRefreshTimer', 'providerConfigWatcher',
    'PROVIDER_CONFIG_REFRESH_DEBOUNCE_MS', 'SETTINGS_AGENT_AUTH_OWNER', 'settingsWorkOSAuthController',
    'settingsAgentAuthFlowVersions', 'settingsHarnessOAuthFlowVersions', 'settingsHarnessOAuthFlows',
    'nextSettingsAgentAuthFlowVersion', 'isCurrentSettingsAgentAuthFlow', 'harnessOAuthFlowKey',
    'nextHarnessOAuthFlowVersion', 'isCurrentHarnessOAuthFlow', 'cancelHarnessOAuthFlowsForHarness',
    'cancelSettingsOAuthSignInFlows', 'getMacPresenter', 'isProviderConfigFile', 'scheduleProviderConfigRefresh',
    'startProviderConfigRefreshWatcher', 'stopProviderConfigRefreshWatcher', 'closeSettingsWindow', 'shutdownSettingsRouter',
  ], {
    process: { platform: options.platform ?? 'darwin', env: {} },
    basename,
    setTimeout: (fn: () => void) => { timers.set(++nextTimer, fn); return nextTimer },
    clearTimeout: (id: number) => { timers.delete(id) },
    MacNativeSettingsPresenter: FakePresenter,
    createMacNativeSettingsBridge: () => ({ isAvailable: () => options.bridgeAvailable ?? true }),
    onBrowserShellUpdateStateChanged: () => () => effects.push('updates.unsubscribe'),
    leaveSavedDataLibrary: () => effects.push('saved-data.leave'),
    notifyNoElectronSettingsWindow: () => effects.push('notify-no-window'),
    handleMacNativeAction: async () => {},
    handleMacNativeActionFailure: async () => {},
    importEntryReply: () => undefined,
    setNativeHarnessSetupLaneConnectState: (harness: string, lane: string, state: string) => laneStates.push(`${harness}/${lane}:${state}`),
    setNativeChatAgentConnectState: (provider: string, state: string) => providerStates.push(`${provider}:${state}`),
    cancelAgentAuthForOwner: (owner: string) => { cancelOwners.push(owner); return options.releasedProviders ?? [] },
    claudeOtherMacsSignIn: () => ({ cancel: () => effects.push('claude-other-macs.cancel') }),
    codexOtherMacsSignIn: () => ({ cancel: () => effects.push('codex-other-macs.cancel') }),
    getAuthPath: () => '/home/.pi/agent/auth.json',
    getModelsPath: () => '/home/.pi/agent/models.json',
    chokidar: {
      watch: (paths: string[], watchOptions: Record<string, unknown>) => {
        const watcher = {
          paths, options: watchOptions, handlers: new Map<string, (path: string) => void>(), closed: false,
          on(event: string, handler: (path: string) => void) { watcher.handlers.set(event, handler); return watcher },
          async close() { watcher.closed = true },
        }
        watchers.push(watcher)
        return watcher
      },
    },
    scheduleMacPresenterRefresh: () => effects.push('refresh'),
    broadcastSettingsPreferences: () => effects.push('broadcast-preferences'),
  })

  const addHarnessFlow = (harnessId: string, setupLaneId?: string): Flow => {
    const key = router.harnessOAuthFlowKey(harnessId, setupLaneId)
    const flow = { controller: new AbortController(), harnessId, setupLaneId, version: router.nextHarnessOAuthFlowVersion(key) }
    router.settingsHarnessOAuthFlows.set(key, flow)
    return flow
  }
  const runTimers = () => { const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn()) }
  return { router, effects, laneStates, providerStates, cancelOwners, presenters, timers, watchers, addHarnessFlow, runTimers }
}

test('closing the native Settings window cancels every settings-owned sign-in flow', () => {
  const h = harness({ releasedProviders: ['openai-codex', 'anthropic'] })
  const presenter = h.router.getMacPresenter()
  const workos = new AbortController()
  h.router.settingsWorkOSAuthController = workos
  const codexCli = h.addHarnessFlow('codex', 'codex-cli')
  const claude = h.addHarnessFlow('claude-code')
  const codexVersion = h.router.nextSettingsAgentAuthFlowVersion('openai-codex')
  h.router.macRefreshTimer = setTimeout(() => {}, 0)
  h.router.macRefreshPreserveFocus = true

  // The native window reports it closed.
  h.presenters[0].deps.onClose()

  assert.equal(workos.signal.aborted, true, 'WorkOS sign-in is aborted')
  assert.equal(h.router.settingsWorkOSAuthController, null)
  assert.equal(codexCli.controller.signal.aborted, true)
  assert.equal(claude.controller.signal.aborted, true)
  assert.equal(h.router.settingsHarnessOAuthFlows.size, 0)
  // A late completion of a cancelled flow is no longer current, so it cannot repaint Settings.
  assert.equal(h.router.isCurrentHarnessOAuthFlow(h.router.harnessOAuthFlowKey('codex', 'codex-cli'), codexCli.version), false)
  assert.equal(h.router.isCurrentSettingsAgentAuthFlow('openai-codex', codexVersion), false)
  assert.deepEqual(h.laneStates, ['codex/codex-cli:idle'], 'only flows with a setup lane reset a lane button')
  assert.deepEqual(h.cancelOwners, ['settings'], 'only the Settings-owned subscribers of shared provider OAuth are released')
  assert.deepEqual(h.providerStates, ['openai-codex:idle', 'anthropic:idle'])
  assert.ok(h.effects.includes('claude-other-macs.cancel'))
  assert.ok(h.effects.includes('codex-other-macs.cancel'))
  assert.equal(h.router.macRefreshTimer, null, 'a pending repaint is dropped')
  assert.equal(h.router.macRefreshPreserveFocus, false)
  assert.equal(h.router.macPresenter, null, 'the next open builds a fresh presenter')
  assert.notEqual(h.router.getMacPresenter(), presenter)
})

test('closeSettingsWindow cancels sign-ins before closing the window, and is a no-op off macOS', () => {
  const h = harness()
  h.router.getMacPresenter()
  const flow = h.addHarnessFlow('codex', 'codex-cli')
  h.router.closeSettingsWindow()
  assert.equal(flow.controller.signal.aborted, true)
  assert.deepEqual(h.effects.filter(effect => effect === 'claude-other-macs.cancel' || effect === 'presenter.close'),
    ['claude-other-macs.cancel', 'presenter.close'])

  for (const options of [{ platform: 'linux' }, { bridgeAvailable: false }]) {
    const idle = harness(options)
    const untouched = idle.addHarnessFlow('codex', 'codex-cli')
    idle.router.closeSettingsWindow()
    assert.equal(untouched.controller.signal.aborted, false, JSON.stringify(options))
    assert.deepEqual(idle.effects, [])
  }
})

test('losing the native bridge or shutting down also cancels settings sign-ins', async () => {
  const lost = harness()
  lost.router.getMacPresenter()
  const flow = lost.addHarnessFlow('codex', 'codex-cli')
  lost.presenters[0].deps.onBridgeUnavailable()
  assert.equal(flow.controller.signal.aborted, true)
  assert.ok(lost.effects.includes('notify-no-window'))
  assert.equal(lost.router.macPresenter, null)

  const quitting = harness()
  quitting.router.getMacPresenter()
  const workos = new AbortController()
  quitting.router.settingsWorkOSAuthController = workos
  await quitting.router.shutdownSettingsRouter()
  assert.equal(workos.signal.aborted, true)
  assert.equal(quitting.presenters[0].closed, 1)
})

test('switching a harness setup lane cancels only that harness’s other lane sign-ins', () => {
  const h = harness()
  const cli = h.addHarnessFlow('codex', 'codex-cli')
  const apiKey = h.addHarnessFlow('codex', 'codex-api-key')
  const other = h.addHarnessFlow('claude-code', 'claude-cli')
  h.router.cancelHarnessOAuthFlowsForHarness('codex', 'codex-api-key')
  assert.equal(cli.controller.signal.aborted, true)
  assert.equal(apiKey.controller.signal.aborted, false, 'the newly active lane keeps its sign-in')
  assert.equal(other.controller.signal.aborted, false, 'other harnesses are untouched')
  assert.deepEqual(h.laneStates, ['codex/codex-cli:idle'])
  assert.deepEqual([...h.router.settingsHarnessOAuthFlows.keys()].sort(),
    [h.router.harnessOAuthFlowKey('claude-code', 'claude-cli'), h.router.harnessOAuthFlowKey('codex', 'codex-api-key')].sort())
})

test('provider auth and model file edits repaint open Settings once, and closing Settings stops watching', async () => {
  const h = harness()
  h.router.startProviderConfigRefreshWatcher()
  h.router.startProviderConfigRefreshWatcher()
  assert.equal(h.watchers.length, 1, 'one watcher per Settings session')
  const watcher = h.watchers[0]
  assert.deepEqual([...watcher.paths], ['/home/.pi/agent/auth.json', '/home/.pi/agent/models.json'])
  assert.equal(watcher.options.persistent, false, 'the watcher never keeps the app alive')

  watcher.handlers.get('change')!('/home/.pi/agent/auth.json')
  watcher.handlers.get('add')!('/home/.pi/agent/models.json')
  watcher.handlers.get('change')!('/home/.pi/agent/notes.txt')
  assert.deepEqual(h.effects, [], 'refresh is debounced')
  h.runTimers()
  assert.deepEqual(h.effects, ['refresh', 'broadcast-preferences'], 'a burst of edits repaints once; unrelated files are ignored')

  watcher.handlers.get('unlink')!('/home/.pi/agent/auth.json')
  h.router.getMacPresenter()
  h.presenters[0].deps.onClose()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(watcher.closed, true)
  assert.equal(h.router.providerConfigWatcher, null)
  assert.equal(h.timers.size, 0, 'a pending repaint is cancelled with the watcher')
})
