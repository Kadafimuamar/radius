import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { electronSourceTest as test } from '../helpers/electron-source'

const repoRoot = resolve(import.meta.dirname, '../..')
const workspaceRoot = resolve(repoRoot, '..')
const electronSourceRoot = process.env.INSPECTOR_ELECTRON_SRC_ROOT

function readRepoFile(path: string): string {
  return readFileSync(resolve(repoRoot, path), 'utf8')
}

function readWorkspaceFile(path: string): string {
  const electronWorkspacePrefix = 'electron-dev/src/'
  if (electronSourceRoot && path.startsWith(electronWorkspacePrefix)) {
    return readFileSync(resolve(electronSourceRoot, path.slice(electronWorkspacePrefix.length)), 'utf8')
  }
  return readFileSync(resolve(workspaceRoot, path), 'utf8')
}

function sliceBetween(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker)
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`)
  const end = source.indexOf(endMarker, start)
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`)
  return source.slice(start, end)
}

// Regression contract for the event-dead Cmd+T tab: per-tab holder events
// (did-navigate, page-title-updated, browser-tab-state-changed, omnibox
// session results) flow over a per-tab WebContentsClient pipe that only
// exists when the renderer passed a client remote to the browser — which
// can happen at creation, adoption or explicit same-window subscription.
// Tabs created by the MAIN process (Cmd+T burst via
// BrowserWindow.createBrowserTabs, session restore, restored holder tabs) can
// have no pipe in this renderer, so that one tab's title/url events AND
// omnibox suggestions are dead until an adopt-after-create rebind runs. These
// contracts pin the rebind paths.

test('fork WebContents exposes the adopt-after-create event-client rebind', () => {
  const source = readWorkspaceFile(
    'electron-dev/src/electron/lib/renderer/web-contents/web-contents.ts',
  )

  const ensure = sliceBetween(
    source,
    'ensureEventClientBinding(): boolean {',
    '_applyObservedStatePatch(',
  )
  // Rebind goes through adoptIntoCurrentWindow with a negative index: the
  // only mojo path that carries a fresh WebContentsClient remote, and a
  // same-window no-op for tab order.
  assert.match(ensure, /adoptIntoCurrentWindow\(this\.id, -1\)/)
  // Never adopt a tab this window does not own — that would steal it from
  // its real window during tear-out.
  assert.match(ensure, /getAllInCurrentWindow\(\)\.includes\(this\.id\)/)
  // Rebind is idempotent and hydrates authoritative state so url/title can't
  // stay stale between the rebind and the replayed initial client state.
  assert.match(ensure, /if \(this\._eventClientBound\) return true;/)
  assert.match(ensure, /this\._hydrateFromBinding\(\);/)
})

test('fork create paths mark the per-tab event pipe live; adopt fast paths schedule the rebind', () => {
  const source = readWorkspaceFile(
    'electron-dev/src/electron/lib/renderer/web-contents/web-contents.ts',
  )

  // create()/createMany() carried a client remote natively.
  const create = sliceBetween(
    source,
    'create(params: WebContentsCreateParams = {}): WebContents {',
    'createMany(paramsList',
  )
  assert.match(create, /eventClientBound: true/)
  const createMany = sliceBetween(
    source,
    'createMany(paramsList: readonly WebContentsCreateParams[] = []): WebContents[] {',
    'prewarmBlankTabs(',
  )
  assert.match(createMany, /eventClientBound: true/)

  // fromId / fromIds assume-in-current-window fast paths take the addRef-only
  // route (no client remote); they must schedule the deferred rebind for both
  // existing and newly constructed handles or main-created tabs stay
  // event-dead.
  const fromId = sliceBetween(source, '\n  fromId(', '\n  fromIds(')
  assert.match(fromId, /scheduleEventClientRebind\(handle\)/)
  assert.match(fromId, /eventClientBound: adoptedEventClient/)
  const fromIds = sliceBetween(source, '\n  fromIds(', 'getAll(options')
  assert.match(fromIds, /scheduleEventClientRebind\(handle\)/)
  assert.match(fromIds, /eventClientBound: adoptedEventClient/)
  // Real cross-window adoption already rebinds; existing handles must be
  // marked live so the deferred rebinder does not re-adopt.
  assert.match(fromId, /if \(adoptedEventClient\) handle\._markEventClientBound\(adoptedMaterialized\)/)
  assert.match(fromIds, /if \(adoptedEventClient\) handle\._markEventClientBound\(adoptedMaterialized\)/)
})

test('fork materializeTab keeps the event-client self-heal on accepted targets', () => {
  const source = readWorkspaceFile(
    'electron-dev/src/electron/lib/renderer/web-contents/web-contents.ts',
  )
  const materialize = sliceBetween(
    source,
    'materializeTab(tab: WebContentsRef): WebContentsMaterializeTabResult {',
    'onCurrentWindowSnapshotChanged(',
  )
  // The native endpoint is now idempotent for already-live holders, but the
  // renderer still uses the accepted target as a chance to repair a missing
  // per-tab client before the switched-to tab feeds title/url and omnibox UI.
  assert.match(materialize, /handle\?\.ensureEventClientBinding\(\)/)
})

test('fork window-event folds re-arm the rebind for materialized tabs without a pipe', () => {
  const source = readWorkspaceFile(
    'electron-dev/src/electron/lib/renderer/web-contents/web-contents.ts',
  )

  // Echo fold and fresh-revision dispatch both scan event states.
  const applyStates = sliceBetween(
    source,
    'function applyCurrentWindowEventStates(',
    'interface WebContentsTabStripSnapshot',
  )
  assert.match(applyStates, /scheduleEventClientRebindsForEventStates\(states\)/)
  const dispatch = sliceBetween(
    source,
    'function dispatchCurrentWindowWebContentsListeners',
    'function makeCurrentWindowChangedDetails',
  )
  assert.match(dispatch, /applyCurrentWindowEventStates\(details\.states\)/)
  assert.doesNotMatch(dispatch, /scheduleEventClientRebindsForEventStates\(details\.states\)/)

  // Legacy unmaterialized snapshot entries have no holder to bind; the scan
  // must skip them until a later native event re-schedules the rebind.
  const scan = sliceBetween(
    source,
    'function scheduleEventClientRebindsForEventStates(',
    'interface WebContentsTabStripSnapshot',
  )
  assert.match(scan, /state\.materialized === false\) continue/)
  assert.match(scan, /hasLiveEventClientBinding\(\)/)

  // The deferred rebinder itself also skips unmaterialized tabs and is
  // batched off the hot fold paths.
  const drain = sliceBetween(
    source,
    'function drainPendingEventClientRebinds(',
    'export type WebContentsRef',
  )
  assert.match(drain, /state\.materialized === false\) continue/)
  assert.match(drain, /ensureEventClientBindingAsync\(\)/)
})

test('radius switchTab self-heals the per-tab event pipe and materializes stale targets', () => {
  const source = readRepoFile('src/renderer/features/tabs/hooks/use-contentview-runtime.ts')
  const switchTab = sliceBetween(
    source,
    'const switchTab = React.useCallback',
    'const closeTab = React.useCallback',
  )

  // Any residual binding race costs one tab switch, not a permanently dead
  // tab: activation rebinds + rehydrates before the noop-active early return.
  const beforeNoopActive = sliceBetween(
    switchTab,
    'const nativeState = readAcceptedNativeProjection().statesById.get(tabId)',
    "recordBenchmarkDuration('switchTab.noopActive'",
  )
  assert.match(beforeNoopActive, /ensureTabEventClientBinding\(targetHandle\)/)

  // Older snapshots can still report an unmaterialized target. Switch goes
  // through the native materialize compatibility endpoint so the viewport bind
  // and per-tab event pipe have a live holder.
  assert.match(
    beforeNoopActive,
    /if \(!targetHandle \|\| nativeState\?\.materialized === false\)/,
  )
  assert.match(beforeNoopActive, /materializeTab\(tabId\)/)

  // Use the ordered subscription where available, retaining legacy adoption.
  const helper = sliceBetween(
    readRepoFile('src/renderer/features/tabs/runtime/renderer-native-tab-handle-reconciliation.ts'),
    'function ensureTabEventClientBinding(',
    'export interface RendererNativeTabHandleManager',
  )
  assert.match(helper, /handle\.ensureEventClientBindingAsync\(\)/)
  assert.match(helper, /handle\.ensureEventClientBinding\(\)/)
})

test('radius omnibox session start re-arms the suggest event pipe', () => {
  const adapter = readRepoFile('src/renderer/features/navigation/services/renderer-omnibox-chromium-session-service.ts')
  assert.match(adapter, /OmniboxChromiumSessionService as RendererOmniboxChromiumSessionService/)
  const source = readRepoFile(
    'src/shared/navigation/omnibox/chromium-session-service.ts',
  )
  const start = sliceBetween(
    source,
    'start(options: OmniboxChromiumSessionStartOptions)',
    'updateInput(input: string',
  )
  // Session results arrive via holder client_->OnOmniboxResultChanged; a tab
  // without the per-tab pipe starts a session whose results never arrive.
  // Rebinding per omnibox open converts that single-shot failure mode into a
  // self-recovery, and it must happen before the async session start.
  const beforeStart = sliceBetween(
    start,
    "this.host.recordEvent('addressBar.nativeOmniboxSession.start.queued'",
    'void this.startAsync(',
  )
  assert.match(beforeStart, /options\.target\?\.ensureEventClientBinding\?\.\(\)/)
})

test('radius handle type declares the rebind API', () => {
  const source = readRepoFile('src/renderer/global.d.ts')
  assert.match(source, /ensureEventClientBinding\(\): boolean/)
  assert.match(source, /hasLiveEventClientBinding\?\(\): boolean/)
})
