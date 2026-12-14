import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

// Run after electron-vite build. This executes the shipped worker/chunks, not
// an alternate test implementation, and never touches the user's RADIUS_HOME.
test('built storage worker persists ordered history, restores after restart, and leaves the parent responsive under a DB lock', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'radius-chat-storage-'))
  let worker
  t.after(async () => { await worker?.terminate(); await rm(dir, { recursive: true, force: true }) })
  function start() {
    worker = new Worker(new URL('../../out/main/chat-storage-worker.js', import.meta.url), {
      env: { ...process.env, RADIUS_HOME: dir }, execArgv: [],
    })
    let id = 0
    const pending = new Map()
    worker.on('message', reply => {
      const request = pending.get(reply.id)
      if (!request) return
      pending.delete(reply.id)
      clearTimeout(request.timer)
      if (reply.ok) request.resolve(reply.value)
      else request.reject(Error(reply.error))
    })
    worker.on('error', error => {
      for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error) }
      pending.clear()
    })
    return (method, ...args) => new Promise((resolve, reject) => {
      const next = ++id
      const timer = setTimeout(() => reject(Error('Worker request timed out: ' + method)), 15000)
      pending.set(next, { resolve, reject, timer })
      worker.postMessage({ id: next, method, args })
    })
  }
  let call = start()
  assert.deepEqual(await call('listRecent', 45), [])
  const identity = { scopeId: 'no-project:profile:chat', sessionId: 'worker-chat', persistenceRootPath: 'worker-chat' }
  const entry = { ...identity, conversationId: 'worker-chat', label: 'Worker persistence',
    createdAt: 1, updatedAt: 2, lastUsedAt: 2, workspaceKind: 'no-project', profileId: 'profile' }
  const messages = [{ id: 'user-one', role: 'user', parts: [{ type: 'text', text: 'durable worker input' }] }]
  await call('upsertConversations', { conversations: [entry] })
  // Deliberately do not await the write before sending the read.
  const save = call('saveHistory', { ...identity, state: { messages } })
  const loaded = call('loadHistory', identity)
  await save
  assert.deepEqual((await loaded).messages, messages)
  assert.equal((await call('lookupConversation', 'worker-chat')).label, entry.label)
  await assert.rejects(call('saveVisualization', { conversationId: 'worker-chat', artifactId: 'a'.repeat(64) }), /does not belong/)
  assert.equal((await call('listRecent', 45))[0].conversationId, 'worker-chat')

  const attachment = { kind: 'link', key: 'https://example.org/', target: 'https://example.org/', label: 'Reference', createdAt: 1 }
  const inspectorState = {
    attachments: [attachment], preferences: { primary: null, dismissed: ['ignored-pr'] },
    syncedThread: 'native-thread', owedRemovals: [],
  }
  await call('saveInspectorSnapshot', 'worker-chat', [attachment], inspectorState.syncedThread)
  await call('setInspectorPreferences', 'worker-chat', null, inspectorState.preferences.dismissed)
  assert.deepEqual(await call('readInspectorState', 'worker-chat'), inspectorState)

  const db = new DatabaseSync(join(dir, 'state', 'agent-chat.sqlite'))
  const visualization = { conversationId: 'worker-chat', sourceId: 'completed-run', path: join(dir, 'fragment.html') }
  try {
    db.prepare('INSERT INTO chat_visualizations (id, conversation_id, source_id, path, html, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('b'.repeat(64), visualization.conversationId, visualization.sourceId, visualization.path, '<button>Saved artifact</button>', 1)
    assert.equal((await call('loadVisualization', visualization)).html, '<button>Saved artifact</button>')
    await call('saveVisualization', { conversationId: 'worker-chat', artifactId: 'b'.repeat(64), designState: { note: 'retained' } })
    await assert.rejects(call('saveVisualization', { conversationId: 'other', artifactId: 'b'.repeat(64) }), /does not belong/)
    db.exec('BEGIN IMMEDIATE')
    let parentTimerRan = false
    const release = setTimeout(() => { parentTimerRan = true; db.exec('COMMIT') }, 100)
    try { await call('upsertConversations', { conversations: [{ ...entry, label: 'Saved after lock' }] }) }
    finally { clearTimeout(release) }
    assert.equal(parentTimerRan, true, 'Main event loop must release the lock while worker SQLite is waiting')
  } finally { db.close() }
  let exit = once(worker, 'exit')
  await call('close')
  assert.equal((await exit)[0], 0)
  call = start()
  assert.equal((await call('lookupConversation', 'worker-chat')).label, 'Saved after lock')
  assert.deepEqual((await call('loadHistory', identity)).messages, messages)
  assert.deepEqual((await call('loadVisualization', visualization)).designState, { note: 'retained' })
  assert.deepEqual(await call('readInspectorState', 'worker-chat'), inspectorState)
  await call('deleteInspectorAttachments', 'worker-chat')
  assert.deepEqual(await call('readInspectorState', 'worker-chat'), {
    attachments: [], preferences: { primary: null, dismissed: [] }, syncedThread: null, owedRemovals: [],
  })
  exit = once(worker, 'exit')
  await call('close')
  assert.equal((await exit)[0], 0)
})
