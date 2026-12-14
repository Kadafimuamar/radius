import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createProfileSessionStorage, type ProfileWindowWriteRequest } from '../../src/main/features/tabs/profile-session-storage'
import { createProfileSessionWriter } from '../../src/main/features/tabs/profile-session-writer'

function fixture(t: test.TestContext) {
  const storagePath = mkdtempSync(join(tmpdir(), 'radius-profile-worker-'))
  const storage = createProfileSessionStorage()
  t.after(() => { storage.close(); rmSync(storagePath, { recursive: true, force: true }) })
  const request = (sessionId = 'window-1'): ProfileWindowWriteRequest => ({
    storagePath, sessionId, windowState: { bounds: { x: 1, y: 2, width: 800, height: 600 } },
    active: true, skipPreparedEmpty: false, excludedTabIds: [],
    capture: { modelRevision: '1', layoutRevision: '1', presentationRevision: '1', windowId: 1, flags: 0, warnings: 0,
      sessionJSON: JSON.stringify({ schemaVersion: 1, window: {
        tabs: [{ id: 'tab-1', browserTabId: 10, url: 'https://example.test/', restoreDisposition: 'eager',
          navigationHistory: { activeIndex: 0, entries: [{ url: 'https://example.test/', pageState: 'YWJj', hasPostData: true, postId: '123' }] } }],
        groups: [], activeTabId: 'tab-1',
        layout: { slots: [{ id: 'slot', root: { kind: 'leaf', id: 'cell', tabId: 'tab-1' } }], activeSlotId: 'slot', focusedCellId: 'cell' },
      } }) },
  })
  const client = { prepareWindow: async (r: ProfileWindowWriteRequest) => storage.prepareWindow(r),
    discardWindow: async (token: string) => storage.discardWindow(token) }
  const file = join(storagePath, 'BrowserTabSession.json')
  const read = () => JSON.parse(readFileSync(file, 'utf8'))
  return { storagePath, storage, request, client, file, read }
}

test('worker prepares without touching primary; main commits with private permissions and native history intact', async t => {
  const f = fixture(t)
  const prepared = f.storage.prepareWindow(f.request())
  assert.equal(readdirSync(f.storagePath).length, 1)
  assert.match(readdirSync(f.storagePath)[0], /\.tmp$/)
  f.storage.discardWindow(prepared.token)
  const write = createProfileSessionWriter(f.client)
  assert.equal(await write(f.request(), () => true), 'written')
  assert.equal(statSync(f.file).mode & 0o777, 0o600)
  const entry = f.read().windows[0].tabs[0].navigationHistory.entries[0]
  assert.deepEqual(entry, { url: 'https://example.test/', pageState: 'YWJj', hasPostData: true, postId: '123' })
  assert.deepEqual(readdirSync(f.storagePath), ['BrowserTabSession.json'])
})

test('concurrent windows serialize preparation and preserve every durable window', async t => {
  const f = fixture(t), write = createProfileSessionWriter(f.client)
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => write(f.request('window-' + i), () => true)))
  assert.ok(results.every(value => value === 'written'))
  assert.equal(f.read().windows.length, 12)
  assert.equal(new Set(f.read().windows.map((w: { id: string }) => w.id)).size, 12)
})

test('policy/native changes during preparation discard temp without a primary write', async t => {
  const f = fixture(t)
  let current = true
  const write = createProfileSessionWriter({ ...f.client, prepareWindow: async r => {
    const receipt = f.storage.prepareWindow(r); current = false; return receipt
  } })
  assert.equal(await write(f.request(), () => current), 'stale')
  assert.deepEqual(readdirSync(f.storagePath), [])
})

test('legacy main writer overtaking preparation wins; its bytes are never overwritten', async t => {
  const f = fixture(t)
  const write = createProfileSessionWriter({ ...f.client, prepareWindow: async r => {
    const receipt = f.storage.prepareWindow(r)
    writeFileSync(f.file, 'concurrent writer')
    return receipt
  } })
  assert.equal(await write(f.request(), () => true), 'stale')
  assert.equal(readFileSync(f.file, 'utf8'), 'concurrent writer')
  assert.deepEqual(readdirSync(f.storagePath), ['BrowserTabSession.json'])
})

test('corrupt existing profiles fail closed; queue recovers after failure', async t => {
  const f = fixture(t), write = createProfileSessionWriter(f.client)
  writeFileSync(f.file, '{broken')
  await assert.rejects(write(f.request(), () => true))
  assert.equal(readFileSync(f.file, 'utf8'), '{broken')
  rmSync(f.file)
  assert.equal(await write(f.request(), () => true), 'written')
})

test('worker shutdown discards outstanding preparations without modifying primary', t => {
  const f = fixture(t)
  f.storage.prepareWindow(f.request())
  f.storage.close()
  assert.deepEqual(readdirSync(f.storagePath), [])
})

test('native project-group IDs normalize to durable aliases before readback comparison', async t => {
  const f = fixture(t), write = createProfileSessionWriter(f.client)
  const request = f.request(), payload = JSON.parse(request.capture.sessionJSON)
  payload.window.groups.push({ id: 'native-group-1', nativeGroupId: 7, title: 'Project', collapsed: false,
    preserveWhenEmpty: true, tabIds: [], orderIndex: 0,
    metadataJSON: JSON.stringify({ radius: { group: {
      id: 'project-chat:/isolated/project', kind: 'project-chat', projectId: '/isolated/project', createdAt: 17,
    } } }) })
  request.capture.sessionJSON = JSON.stringify(payload)
  assert.equal(await write(request, () => true), 'written')
  assert.equal(f.read().windows[0].groups[0].id, 'project-chat:/isolated/project')
  assert.deepEqual(f.read().windows[0].groups[0].tabIds, [])
})

test('prepared Space with only excluded tabs skips before normalization and keeps the last session', async t => {
  const f = fixture(t), write = createProfileSessionWriter(f.client)
  await write(f.request(), () => true)
  const before = readFileSync(f.file)
  const request = { ...f.request(), skipPreparedEmpty: true, excludedTabIds: [10] }
  assert.equal(await write(request, () => true), 'skipped')
  assert.deepEqual(readFileSync(f.file), before)
  assert.deepEqual(readdirSync(f.storagePath), ['BrowserTabSession.json'])
  await assert.rejects(write({ ...request, skipPreparedEmpty: false }, () => true), /empty snapshot/)
  assert.deepEqual(readFileSync(f.file), before)
})
