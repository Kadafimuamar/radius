import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

const source = ts.createSourceFile('index.ts', readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true)
const declaration = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'openRecentChatFromApplicationMenu')!
const code = ts.transpileModule(declaration.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

function fixture({ inactive = false, suppressed = false, created = false, closeWhilePreparing = false, profileHasSpaces = true } = {}) {
  const calls: string[] = []
  const host = { id: 100, isDestroyed: () => false, isMinimized: () => true,
    restore: () => calls.push('restore-host'), focus: () => calls.push('focus-host') }
  const runtime = { id: 1, isDestroyed: () => false, isMinimized: () => false,
    focus: () => calls.push('focus-runtime') }
  const other = { id: 2 }
  let active = inactive ? other : runtime
  let closed = false
  let pending = Promise.resolve()
  const context = vm.createContext({
    console: { error: () => calls.push('error') },
    profileRegistry: { getProfile: () => ({ id: 'profile' }) },
    profileWindowManager: { getWindowForProfile: () => created ? null : runtime },
    spaceRegistry: { list: () => profileHasSpaces ? [{ profileId: 'profile' }] : [{ profileId: 'other' }] },
    findHostBrowserShellWindow: () => { calls.push('find-host'); return runtime },
    createAndRegisterManagedWindow: (options: { profileId?: string }) => { calls.push(`create-${options.profileId ?? 'default'}`); return runtime },
    profileSpaceHost: () => host, activeProfileSpaceWindow: () => active,
    waitForSpaceWindow: async () => { calls.push('document-ready') },
    waitForNativeBrowserShell: async () => { calls.push('chrome-ready') },
    profileSpaces: {
      prepareSurface: async (window: unknown) => {
        assert.equal(window, runtime); calls.push('target-ready'); closed = closeWhilePreparing
      },
      prepareAllSpaces: () => { throw new Error('Recent chat must not boot unrelated Spaces') },
    },
    externalLinkDeliveryQueue: { enqueue: (_id: number, task: () => Promise<void>) => { pending = pending.then(task); return pending } },
    spaceForWindow: () => ({ id: 'target-space' }),
    selectBrowserSpace: async (from: unknown, id: string) => {
      assert.equal(from, other); assert.equal(id, 'target-space'); calls.push('select'); active = runtime
    },
    profileSpaceIsClosing: () => closed,
    showWindowRespectingActivationMode: (window: unknown) => calls.push(window === host ? 'show-host' : 'show-runtime'),
    windowActivationSuppressed: () => suppressed,
    sendOpenChatFromHistory: (window: unknown, entry: { conversationId: string }) => {
      assert.equal(window, runtime); calls.push(`deliver-${entry.conversationId}`)
    },
  })
  const open = vm.runInContext(`${code}\nopenRecentChatFromApplicationMenu`, context)
  return { calls, open: (id = 'chat') => open({ profileId: 'profile', conversationId: id }),
    settle: async () => { await pending.catch(() => {}); await Promise.resolve() } }
}

test('Recent Chats restores and focuses only the physical host while delivering to its runtime', async () => {
  const f = fixture(); f.open(); await f.settle()
  assert.deepEqual(f.calls, ['document-ready', 'chrome-ready', 'target-ready', 'restore-host', 'show-host', 'focus-host', 'deliver-chat'])
})

test('an inactive profile Space is selected through the native handoff before delivering its chat', async () => {
  const f = fixture({ inactive: true }); f.open(); await f.settle()
  assert.deepEqual(f.calls.slice(-5), ['select', 'restore-host', 'show-host', 'focus-host', 'deliver-chat'])
})

test('activation suppression still reveals the host without stealing focus', async () => {
  const f = fixture({ suppressed: true }); f.open(); await f.settle()
  assert(f.calls.includes('show-host')); assert(!f.calls.some(value => value.startsWith('focus-')))
})

test('a cold Recent Chat waits only for its target page instead of preparing the complete catalog', async () => {
  const f = fixture({ created: true }); f.open(); await f.settle()
  assert.deepEqual(f.calls.slice(0, 5), ['create-profile', 'document-ready', 'chrome-ready', 'target-ready', 'restore-host'])
})

test('closing during preparation never shows a hidden runtime or delivers a chat', async () => {
  const f = fixture({ closeWhilePreparing: true }); f.open(); await f.settle()
  assert.equal(f.calls.at(-1), 'error')
  assert(!f.calls.some(value => value.startsWith('show-') || value.startsWith('deliver-')))
})

test('multiple Recent Chat intents serialize presentation and preserve every delivery', async () => {
  const f = fixture({ inactive: true }); f.open('one'); f.open('two'); await f.settle()
  assert.deepEqual(f.calls.filter(value => value.startsWith('deliver-')), ['deliver-one', 'deliver-two'])
  assert.equal(f.calls.filter(value => value === 'select').length, 1)
  assert(!f.calls.includes('show-runtime'))
})

test('a Profile with zero Spaces falls back to the active Space instead of creating a window', async () => {
  const f = fixture({ created: true, profileHasSpaces: false }); f.open(); await f.settle()
  assert.equal(f.calls[0], 'find-host')
  assert(!f.calls.some(value => value.startsWith('create-')))
  assert.equal(f.calls.at(-1), 'deliver-chat')
})
