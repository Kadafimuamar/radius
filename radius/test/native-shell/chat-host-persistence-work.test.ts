import assert from 'node:assert/strict'
import test from 'node:test'
import { createEmptyChatConversationsState, loadInitialChatConversationsState, persistChatConversationsState, type ChatConversationsState } from '../../src/renderer/features/chat/context/chat-conversations-state'
import { buildChatConversationIndexEntries } from '../../src/renderer/features/chat/host/chat-conversation-index-sync'
import { createInitialBrowserShellChatHostState } from '../../src/renderer/features/chat/host/browser-shell-chat-host-state'
import { RendererChatHostStore } from '../../src/renderer/features/chat/host/renderer-chat-host-store'
import type { BrowserShellTabExtrasState } from '../../src/renderer/features/tabs/state/tab-extras-store'

test('conversation indexing scans tab extras once, preserving first native-id-ordered binding', () => {
  const state = createEmptyChatConversationsState()
  const extras: BrowserShellTabExtrasState = {}
  let reads = 0
  state.conversationsByScopeId.scope = Array.from({ length: 500 }, (_, index) => ({
    id: `chat:${index}`, label: `Chat ${index}`, createdAt: 1, lastUsedAt: 1,
  }))
  for (let index = 0; index < 500; index++) extras[index + 1] = {
    get activeConversationId() { reads++; return `chat:${index}` }, profileId: `profile:${index}`,
  }
  extras[999] = { activeConversationId: 'chat:0', profileId: 'later-duplicate' }
  const entries = buildChatConversationIndexEntries(state, extras)
  assert.equal(entries.length, 500)
  assert.equal(entries[0].profileId, 'profile:0')
  assert.equal(entries[499].profileId, 'profile:499')
  assert.equal(reads, 500, 'Do not enumerate all tab extras again for every conversation')
})

test('persisted chat schema excludes transient host data and reports storage failure', t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, 'window', descriptor); else Reflect.deleteProperty(globalThis, 'window') })
  let saved = '', fail = false, transientReads = 0
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: {
    setItem: (_key: string, value: string) => { if (fail) throw Error('quota'); saved = value },
    getItem: () => saved,
  } } })
  const durable = createEmptyChatConversationsState()
  durable.conversationsByScopeId.scope = [{ id: 'draft', label: 'Draft', createdAt: 1, lastUsedAt: 1,
    inputState: { inputValue: 'keep this draft' } }]
  const extended = { ...durable, get pendingSeedImageAttachmentsByBrowserTabId() { transientReads++; throw Error('Do not serialize transient attachments') } }
  assert.equal(persistChatConversationsState(extended), true)
  assert.equal(transientReads, 0)
  assert.deepEqual(JSON.parse(saved), durable)
  assert.equal(loadInitialChatConversationsState().conversationsByScopeId.scope[0].inputState?.inputValue, 'keep this draft')
  fail = true
  assert.equal(persistChatConversationsState(durable), false)
})

function fixture() {
  const state = createInitialBrowserShellChatHostState()
  let labelReads = 0, writes = 0, succeeds = true, extrasChanged = () => {}, indexCalls = 0, indexFails = false
  let extras: BrowserShellTabExtrasState = {}
  state.conversationsByScopeId.scope = [{ id: 'chat:one', get label() { labelReads++; return 'Chat' }, createdAt: 1, lastUsedAt: 1 }]
  const store = new RendererChatHostStore(state, undefined, { subscribe: () => () => {} }, {
    getSnapshot: () => extras, subscribe: changed => { extrasChanged = changed; return () => {} }, pruneExtras: (_expected, _ids, commit) => commit(),
  }, {
    persist: () => { writes++; return succeeds },
    publishConversationIndex: async () => { indexCalls++; if (indexFails) throw Error('temporary index failure') },
  }, async () => ({ ids: [], persistedIds: [], windowCount: 0 }))
  return { store, counts: () => ({ labelReads, writes, indexCalls }),
    persistSucceeds: (value: boolean) => { succeeds = value }, failIndex: (value: boolean) => { indexFails = value },
    setExtras: (value: BrowserShellTabExtrasState) => { extras = value; extrasChanged() },
  }
}
const turn = () => new Promise<void>(resolve => setImmediate(resolve))

test('70 transient host/tab updates notify subscribers without persistence or index reconstruction', async () => {
  const f = fixture()
  let notifications = 0
  f.store.subscribe(() => notifications++)
  try {
    f.store.start(); await turn()
    const initial = f.counts()
    for (let i = 0; i < 70; i++) f.store.setState(previous => ({ ...previous, activeBrowserTabId: i + 1,
      browserTabs: [{ tabId: i + 1, active: true, title: `Tab ${i}`, url: 'https://fixture.test/' }],
      pendingSeedByBrowserTabId: { [i + 1]: 'pending' },
    }))
    await turn()
    assert.equal(notifications, 70)
    assert.deepEqual(f.counts(), initial)
    f.store.setState(previous => ({ ...previous, conversationsByScopeId: { scope: [{ id: 'chat:one', label: 'Renamed', createdAt: 1, lastUsedAt: 1 }] } }))
    await turn()
    assert.equal(f.counts().writes, initial.writes + 1)
    assert.equal(f.counts().indexCalls, initial.indexCalls + 1)
    f.setExtras({ 1: { activeConversationId: 'chat:one', profileId: 'changed' } })
    await turn()
    assert.equal(f.counts().writes, initial.writes + 2)
    assert.equal(f.counts().indexCalls, initial.indexCalls + 2)
  } finally { f.store.dispose() }
})

test('failed local persistence retries unchanged durable inputs and only memoizes success', async () => {
  const f = fixture()
  try {
    f.persistSucceeds(false); f.store.start(); await turn()
    assert.equal(f.counts().writes, 1)
    f.persistSucceeds(true)
    f.store.setState(previous => ({ ...previous, activeBrowserTabId: 2 }))
    assert.equal(f.counts().writes, 2)
    f.store.setState(previous => ({ ...previous, activeBrowserTabId: 3 }))
    assert.equal(f.counts().writes, 2)
    f.store.dispose(); f.store.start(); await turn()
    assert.equal(f.counts().writes, 3, 'A restarted persistence lifetime revalidates its write')
  } finally { f.store.dispose() }
})

test('failed index publication retries identical inputs on the next host event', async () => {
  const f = fixture()
  try {
    f.failIndex(true); f.store.start(); await turn()
    assert.equal(f.counts().indexCalls, 1)
    f.failIndex(false)
    f.store.setState(previous => ({ ...previous, activeBrowserTabId: 2 })); await turn()
    assert.equal(f.counts().indexCalls, 2)
    f.store.setState(previous => ({ ...previous, activeBrowserTabId: 3 })); await turn()
    assert.equal(f.counts().indexCalls, 2)
  } finally { f.store.dispose() }
})

test('every durable state container still invalidates persistence', async () => {
  const f = fixture()
  try {
    f.store.start(); await turn()
    let expected = f.counts().writes
    for (const key of Object.keys(createEmptyChatConversationsState()) as Array<keyof ChatConversationsState>) {
      // The extras source, rather than the host mirror, owns the persisted field.
      if (key === 'tabExtrasById') f.setExtras({ 1: { profileId: 'changed' } })
      else f.store.setState(previous => ({ ...previous, [key]: { ...previous[key] } }))
      assert.equal(f.counts().writes, ++expected, key)
    }
  } finally { f.store.dispose() }
})
