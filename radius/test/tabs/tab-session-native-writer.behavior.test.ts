import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

import * as equivalence from '../../src/main/features/tabs/tab-session-equivalence'
import * as liveTabIds from '../../src/shared/tabs/live-browser-tab-ids'
import * as tabSession from '../../src/shared/tabs/tab-session'
import {
  TAB_SESSION_SAVE_CHANNEL,
  upsertProfileWindowSession,
  type BrowserShellProfileTabSessionSnapshot,
  type BrowserShellProfileWindowSession,
  type BrowserShellTabSessionSnapshot,
} from '../../src/shared/tabs/tab-session'

// The native Electron session store is the only tab-session writer. A window
// that holds nothing but an empty project folder is still a real session and
// must be written there (so the folder survives a restart); a write the
// native store does not read back exactly is rolled back, never kept.
//
// The store is loaded with stand-ins for Electron and the profile registry,
// the same way test/tabs/tab-session-window-write.test.ts drives it.

const require = createRequire(import.meta.url)
const STORE_PATH = 'src/main/features/tabs/tab-session-store.ts'

type SaveHandler = (event: { sender: unknown }, snapshot: unknown) => boolean

const EMPTY_PROJECT_GROUP = {
  id: 'empty-project',
  name: 'Project',
  collapsed: false,
  createdAt: 10,
  tabIds: [],
  preserveWhenEmpty: true,
  emptyGroupOrderIndex: 0,
  metadata: { radius: { group: { id: 'empty-project', name: 'Project', kind: 'project-chat', managed: true, projectId: 'project-1', createdAt: 10, emptyGroupOrderIndex: 0 } } },
}

function emptyProjectWindow(): BrowserShellTabSessionSnapshot {
  return { version: 3, tabs: [], groups: [EMPTY_PROJECT_GROUP], activeTabId: null } as unknown as BrowserShellTabSessionSnapshot
}

function setup(t: TestContext, initial: unknown, options: { corruptReadback?: boolean; rejectWrite?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'radius-tab-session-writer-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const failures: Array<{ phase: string; error: Error }> = []
  const native = { stored: initial, windowWrites: 0, profileWrites: 0, clears: 0, corruptNextReadback: false }
  const read = () => {
    if (native.corruptNextReadback) {
      native.corruptNextReadback = false
      const snapshot = tabSession.normalizeBrowserShellProfileTabSessionSnapshot(native.stored)
      // Simulate a lossy native store that drops groups.
      return snapshot ? { ...snapshot, windows: snapshot.windows.map((window) => ({ ...window, groups: [] })) } : snapshot
    }
    return native.stored
  }
  const browserSession = {
    getBrowserTabSession: read,
    setBrowserTabSessionWindow(window: BrowserShellProfileWindowSession, writeOptions: { active?: boolean; maxWindows?: number; updatedAt?: number }) {
      if (options.rejectWrite) throw new Error('native write failed')
      native.windowWrites += 1
      const previous = tabSession.normalizeBrowserShellProfileTabSessionSnapshot(native.stored)
      native.stored = upsertProfileWindowSession(previous, window.id, window as unknown as BrowserShellTabSessionSnapshot, writeOptions)
      if (options.corruptReadback) native.corruptNextReadback = true
    },
    setBrowserTabSession(snapshot: unknown) {
      native.profileWrites += 1
      native.stored = snapshot
    },
    clearBrowserTabSession() {
      native.clears += 1
      native.stored = null
    },
  }

  const handlers = new Map<string, SaveHandler>()
  const quiet = { ...console, warn() {}, error() {} }
  const dependencies: Record<string, unknown> = {
    electron: {
      app: { getPath: () => root },
      BrowserWindow: { fromWebContents: () => null },
      ipcMain: { handle: (channel: string, handler: SaveHandler) => handlers.set(channel, handler) },
      session: { fromPartition: () => browserSession },
    },
    fs: require('node:fs'),
    path: require('node:path'),
    '@shared/tabs/tab-session': tabSession,
    '@shared/tabs/live-browser-tab-ids': liveTabIds,
    '@main/features/tabs/tab-session-equivalence': equivalence,
    '@main/features/profiles/registry/profile-registry': {
      getProfileRegistry: () => ({
        getDefaultProfileId: () => 'default',
        getProfile: () => ({ id: 'default', partition: 'persist:default' }),
      }),
    },
    '@main/features/profiles/window-manager/profile-space-presentation': {},
    '@main/lib/observability/operation': { observeSyncOperation: (_name: string, run: () => unknown) => run() },
    './tab-session-monitor': { reportTabSessionFailure(_op: string, _reason: string, details: typeof failures[number]) { failures.push(details) }, reportTabSessionSuccess() {} },
  }
  const output = ts.transpileModule(readFileSync(resolve(import.meta.dirname, '../..', STORE_PATH), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const module = { exports: {} as typeof import('../../src/main/features/tabs/tab-session-store') }
  runInNewContext(output, {
    module,
    exports: module.exports,
    console: quiet,
    performance,
    require(id: string) {
      if (Object.hasOwn(dependencies, id)) return dependencies[id]
      throw new Error(`Unexpected dependency: ${id}`)
    },
  }, { filename: STORE_PATH })
  module.exports.registerTabSessionHandlers(() => null)

  const saveWindow = (snapshot: unknown) => handlers.get(TAB_SESSION_SAVE_CHANNEL)!({ sender: null }, snapshot)
  const stored = () => tabSession.normalizeBrowserShellProfileTabSessionSnapshot(native.stored)
  return { failures, native, saveWindow, stored, store: module.exports }
}

test('a window holding only an empty project folder is written to the native session and reads back', (t) => {
  const store = setup(t, null)
  assert.equal(store.saveWindow(emptyProjectWindow()), true)
  assert.equal(store.native.windowWrites, 1)
  const saved = store.stored()
  assert.equal(saved?.windows.length, 1)
  assert.deepEqual(saved?.windows[0].tabs, [])
  // Normalization keys managed project folders by their project identity.
  assert.deepEqual(saved?.windows[0].groups.map((group) => group.name), ['Project'])
  assert.equal(saved?.windows[0].groups[0].preserveWhenEmpty, true)
})

test('a window with neither tabs nor groups is not written', (t) => {
  const store = setup(t, null)
  assert.equal(store.saveWindow({ version: 3, tabs: [], groups: [], activeTabId: null }), false)
  assert.equal(store.native.windowWrites, 0)
  assert.equal(store.stored(), null)
})

test('a window write the native store does not read back is rolled back to the previous session', (t) => {
  const previous: BrowserShellProfileTabSessionSnapshot = {
    version: 3,
    windows: [{
      id: 'window-1', updatedAt: 1, activeTabId: 'a', groups: [],
      tabs: [{ id: 'a', url: 'https://a.test/', title: 'a', favicons: [] }],
    } as unknown as BrowserShellProfileWindowSession],
    lastActiveWindowId: 'window-1',
  } as BrowserShellProfileTabSessionSnapshot
  const store = setup(t, structuredClone(previous), { corruptReadback: true })

  assert.equal(store.saveWindow(emptyProjectWindow()), false)
  assert.equal(store.native.windowWrites, 1)
  assert.deepEqual(store.stored()?.windows.map((window) => window.tabs.map((tab) => tab.id)), [['a']],
    'the previous complete session is restored')
  assert.equal(store.native.clears, 0)
})

test('profile snapshots keep empty-folder windows and refuse windows with nothing to restore', (t) => {
  const store = setup(t, null)
  const window = { id: 'window-1', updatedAt: 1, ...emptyProjectWindow() } as unknown as BrowserShellProfileWindowSession
  const profile = { version: 3, windows: [window], lastActiveWindowId: 'window-1' } as BrowserShellProfileTabSessionSnapshot

  assert.equal(store.store.writeTabSessionProfileSnapshot(null, profile), true)
  assert.equal(store.native.profileWrites, 1)
  assert.deepEqual(store.stored()?.windows[0].groups.map((group) => group.name), ['Project'])

  const blank = { ...window, groups: [] } as BrowserShellProfileWindowSession
  assert.equal(store.store.writeTabSessionProfileSnapshot(null, { ...profile, windows: [blank] }), false)
  assert.equal(store.native.profileWrites, 1, 'a window with nothing to restore is never written')
})

test('a native write exception identifies the failing phase and rolls back', t => {
  const store = setup(t, null, { rejectWrite: true })
  assert.equal(store.saveWindow(emptyProjectWindow()), false)
  assert.equal(store.failures[0].phase, 'set-window')
  assert.equal(store.failures[0].error.name, 'Error')
  assert.equal(store.native.clears, 1)
})
