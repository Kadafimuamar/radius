import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { BrowserShellChatEndPayload, BrowserShellChatStartRequest } from '../../src/shared/chat/contracts.ts'
import { runCodexBridgeChat } from '../../src/main/lib/codex/codex-bridge-runner.ts'
import { codexVendorTriple } from '../../src/main/lib/codex/app-server-client.ts'
import { CodexBridgeThreadStore, getCodexBridgeThreadStore } from '../../src/main/lib/codex/thread-map.ts'
import { openAgentChatDatabase } from '../../src/main/lib/chat/chat-sqlite.ts'
import { CodexRecoveryImageStore } from '../../src/main/lib/codex/recovery-images.ts'
import { CodexRecoveryHistoryStore, MAX_RECOVERY_SEED_CHARACTERS } from '../../src/main/lib/codex/recovery-history-store.ts'
import { isInvalidEncryptedContent, readCodexRecoveryHistory, readCodexStagedRecoveryHistory } from '../../src/main/lib/codex/thread-recovery.ts'

let root: string
const previousHome = process.env.RADIUS_HOME
const previousCodexHome = process.env.CODEX_HOME
const previousResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'radius-thread-recovery-'))
  process.env.RADIUS_HOME = join(root, 'radius-home')
  process.env.CODEX_HOME = join(root, 'codex-home')
})
after(async () => {
  if (previousHome === undefined) delete process.env.RADIUS_HOME
  else process.env.RADIUS_HOME = previousHome
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME
  else process.env.CODEX_HOME = previousCodexHome
  if (previousResources) Object.defineProperty(process, 'resourcesPath', previousResources)
  else Reflect.deleteProperty(process, 'resourcesPath')
  await rm(root, { recursive: true, force: true })
})

async function fixture(extraItems: unknown[] = []) {
  const dir = await mkdtemp(join(root, 'case-'))
  const statePath = join(dir, 'state.json')
  const controlPath = join(dir, 'control.json')
  const capturePath = join(dir, 'capture.jsonl')
  const conversationId = dir
  await writeFile(statePath, JSON.stringify({ counter: 0, threads: { source: [
    { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'Original request' }] },
    { type: 'agentMessage', id: 'a', text: 'Original answer' },
    { type: 'commandExecution', id: 'tool', command: 'create-file', aggregatedOutput: 'Already created', exitCode: 0 },
    { type: 'reasoning', id: 'r', encrypted_content: 'DO_NOT_REPLAY' },
    ...extraItems,
  ] } }))
  const binary = join(dir, 'resources', 'codex', `${process.platform}-${process.arch}`, 'vendor', codexVendorTriple(process.platform, process.arch)!, 'bin', 'codex')
  await mkdir(dirname(binary), { recursive: true })
  await writeFile(binary, `#!/usr/bin/env node
import readline from 'node:readline';
import {readFileSync,writeFileSync,appendFileSync} from 'node:fs';
const statePath=${JSON.stringify(statePath)}, controlPath=${JSON.stringify(controlPath)}, capture=${JSON.stringify(capturePath)};
const state=JSON.parse(readFileSync(statePath)), control=JSON.parse(readFileSync(controlPath));
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
const save=()=>writeFileSync(statePath,JSON.stringify(state));
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line); if(!m.id)return;
 appendFileSync(capture,JSON.stringify({method:m.method,params:m.params})+'\\n');
 if(m.method==='thread/read'){
   if(control.missingReplacement && m.params.threadId==='replacement-1'){send({id:m.id,error:{code:-32600,message:'thread not loaded: '+m.params.threadId}});return;}
   if(control.badHistory){send({id:m.id,result:{}});return;}
   send({id:m.id,result:{thread:{id:m.params.threadId,turns:[{id:'history',items:state.threads[m.params.threadId]||[]}]}}});return;
 }
 if(m.method==='thread/resume'){
   if(control.missingReplacement && m.params.threadId==='replacement-1'){send({id:m.id,error:{code:-32600,message:'no rollout found for thread id '+m.params.threadId}});return;}
   if(control.resumeError){send({id:m.id,error:{code:-1,message:control.resumeError,data:control.errorCode?{code:control.errorCode}:undefined}});return;}
   send({id:m.id,result:{thread:{id:m.params.threadId}}});return;
 }
 if(m.method==='thread/start'){
   const id='replacement-'+(++state.counter);state.threads[id]=[];save();
   send({id:m.id,result:{thread:{id}}});return;
 }
 if(m.method==='turn/start'){
   if(control.startError){send({id:m.id,error:{code:-1,message:control.startError,data:control.errorCode?{code:control.errorCode}:undefined}});return;}
   if(control.exit==='before-seed'){process.exit(7);return;}
   state.threads[m.params.threadId].push({type:'userMessage',id:'seed',clientId:m.params.clientUserMessageId,content:m.params.input});save();
   send({id:m.id,result:{turn:{id:'turn',status:'running'}}});
   setTimeout(()=>{
     if(control.exit==='after-seed'){process.exit(8);return;}
     if(control.legacy){send({method:'turn/failed',params:{error:{message:control.error,code:control.errorCode}}});return;}
     send({method:'turn/completed',params:{threadId:m.params.threadId,turn:{id:'turn',status:control.error?'failed':'completed',error:control.error?{message:control.error,code:control.errorCode}:null}}});
   },5);return;
 }
 send({id:m.id,result:{}});
});
`, { mode: 0o755 })
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: join(dir, 'resources') })
  const store = getCodexBridgeThreadStore()
  store.setCodexThreadId(conversationId, 'source')
  let sequence = 0
  return {
    store, conversationId,
    protocol: async () => (await readFile(capturePath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)),
    run: async (control: Record<string, unknown> = {}) => {
      await writeFile(controlPath, JSON.stringify(control))
      const requestId = `test-${++sequence}`
      const request: BrowserShellChatStartRequest = {
        requestId: `nested-${requestId}`, conversationId, sessionId: 'test', context: {
          identity: { browserTabId: 1, conversationId, sessionId: 'test', scopeId: 'test', projectPath: dir, persistenceRootPath: join(dir, 'persist') },
          runtime: { provider: 'codex-bridge', model: 'codex-bridge/gpt-5.6-sol', intelligenceLevel: 'medium', speed: 'standard', agentExecutionMode: 'project', permissionMode: 'ask' },
          openBrowserTabs: [],
        },
        request: { scopeId: 'test', messages: [{ id: requestId, role: 'user',
          metadata: control.recover ? { codexContextRecovery: 'image-limit' } : undefined,
          parts: [{ type: 'text', text: `Current request ${sequence}` }] }] },
      }
      const ends: BrowserShellChatEndPayload[] = []
      const notices: unknown[] = []
      await runCodexBridgeChat({ requestId, chatId: 'test', cwd: dir, request,
        sink: { end: (payload) => ends.push(payload), emitCanonicalEvents: (events) => notices.push(...events.filter((e) => e.kind === 'system.notice')) },
      })
      assert.equal(ends.length, 1)
      return { end: ends[0], notices }
    },
  }
}

test('real bridge quarantines rejected context, recovers readable history once, and resumes the replacement', async () => {
  const h = await fixture()
  const first = await h.run({ error: 'invalid_encrypted_content: rejected' })
  assert.equal(first.end.ok, false)
  assert.equal(h.store.getRecovery(h.conversationId)?.sourceThreadId, 'source')
  const retry = await h.run()
  assert.equal(retry.end.ok, true)
  assert.equal(retry.notices.length, 1)
  assert.equal(h.store.getCodexThreadId(h.conversationId), 'replacement-1')
  assert.equal(h.store.getRecovery(h.conversationId), null)
  assert.equal((await h.run()).end.ok, true)
  const protocol = await h.protocol()
  const starts = protocol.filter((m) => m.method === 'turn/start')
  assert.equal(starts.length, 3, 'one user-triggered start per run; never replay a failed turn automatically')
  const recovered = starts[1].params.input[0].text
  for (const text of ['Original request', 'Original answer', 'create-file', 'Already created']) assert.ok(recovered.includes(text))
  assert.ok(!recovered.includes('DO_NOT_REPLAY'))
  assert.equal(starts[2].params.input.length, 1, 'normal continuation does not resend the history seed')
})

const IMAGE_LIMIT = 'Exceeded maximum number of images (50) allowed in the request.'
const IMAGE_LIMIT_JSON = JSON.stringify({ error: { message: IMAGE_LIMIT, type: 'invalid_request_error', param: 'input', code: null } })

test('image-limit retry keeps the exact error, original history, and completed work in a fresh thread', async () => {
  const h = await fixture([{ type: 'imageView', id: 'image', path: '/saved/screenshot.png' }])
  const first = await h.run({ error: IMAGE_LIMIT_JSON })
  assert.equal(first.end.message, IMAGE_LIMIT_JSON, 'actual provider error remains available to UI and Sentry')
  assert.equal(h.store.getRecovery(h.conversationId)?.reason, 'image-limit')
  assert.equal((await h.protocol()).filter((m) => m.method === 'turn/start').length, 1, 'no automatic replay')
  const retry = await h.run({ recover: true })
  assert.equal(retry.end.ok, true)
  assert.match(JSON.stringify(retry.notices), /image-limit/)
  assert.doesNotMatch(JSON.stringify(retry.notices), /encrypted/)
  assert.equal(h.store.getCodexThreadId(h.conversationId), 'replacement-1')
  assert.equal((await h.run()).end.ok, true)
  const protocol = await h.protocol()
  const starts = protocol.filter((m) => m.method === 'turn/start')
  const seed = starts[1].params.input[0].text
  for (const text of ['Original request', 'Original answer', 'Already created', '/saved/screenshot.png']) assert.ok(seed.includes(text))
  assert.match(seed, /before repeating any action/)
  assert.equal(starts[2].params.input.length, 1, 'recovery history is seeded once')
  assert.ok(protocol.every((m) => !['thread/rollback', 'thread/revert', 'thread/compact/start'].includes(m.method)))
})

test('explicit image recovery handles a failure from an older build without a stored rejection', async () => {
  const h = await fixture()
  assert.equal(h.store.getRecovery(h.conversationId), null)
  assert.equal((await h.run({ recover: true })).end.ok, true)
  assert.equal(h.store.getCodexThreadId(h.conversationId), 'replacement-1')
})

for (const exit of ['before-seed', 'after-seed']) {
  test(`image recovery survives restart ${exit} and preserves the accepted seed`, async () => {
    const h = await fixture()
    await h.run({ error: IMAGE_LIMIT_JSON })
    assert.equal((await h.run({ recover: true, exit })).end.ok, false)
    assert.equal(h.store.getRecovery(h.conversationId)?.reason, 'image-limit')
    assert.equal((await h.run({ recover: true })).end.ok, true)
    const protocol = await h.protocol()
    assert.equal(protocol.filter((m) => m.method === 'thread/start').length, 1)
    const last = protocol.filter((m) => m.method === 'turn/start').at(-1)
    assert.equal(last.params.input.length, exit === 'before-seed' ? 2 : 1)
  })
}

test('image recovery files inline pixels before applying the readable-history size bound', async () => {
  const data = Buffer.alloc(1_600_000, 7).toString('base64')
  const item = { type: 'dynamicToolCall', id: 'browser', contentItems: [
    { type: 'image', data, mimeType: 'image/png' },
    { type: 'inputImage', imageUrl: `data:image/png;base64,${data}` },
    { type: 'text', text: 'Screenshot of the completed action' },
  ] }
  const client = { request: async () => ({ thread: { id: 'source', turns: [{ items: [item] }] } }) } as Parameters<typeof readCodexRecoveryHistory>[0]
  const recovered = await readCodexRecoveryHistory(client, 'source', {
    conversationId: 'images', archiveImages: true, imageStore: new CodexRecoveryImageStore(join(root, 'images')),
  })
  assert.ok(recovered.text.length < 2000)
  assert.ok(!recovered.text.includes('data:image/') && !recovered.text.includes(data))
  const restored = JSON.parse(recovered.text)
  assert.equal(restored.contentItems[0].data, restored.contentItems[1].imageUrl, 'identical images share an archive path')
  assert.equal((await readFile(restored.contentItems[0].data)).toString('base64'), data)
  assert.equal(item.contentItems[0].data, data, 'native source is never mutated')
  const blocked = join(root, 'not-a-directory')
  await writeFile(blocked, 'blocked')
  await assert.rejects(readCodexRecoveryHistory(client, 'source', {
    conversationId: 'images', archiveImages: true, imageStore: new CodexRecoveryImageStore(blocked),
  }), (error: Error) => {
    assert.match(error.message, /could not save an earlier image/)
    assert.ok(error.cause instanceof Error)
    assert.ok(error.message.includes(error.cause.message), 'the message sent to UI and Sentry keeps the actual filesystem error')
    return true
  })
})

test('existing recovery records migrate with their encrypted-context reason and staged seed intact', () => {
  const db = openAgentChatDatabase({ dbPath: ':memory:' })
  db.exec(`CREATE TABLE codex_bridge_thread_recoveries (
    conversation_id TEXT PRIMARY KEY, source_thread_id TEXT NOT NULL,
    replacement_thread_id TEXT, seed_message_id TEXT
  ); INSERT INTO codex_bridge_thread_recoveries VALUES ('chat', 'source', 'replacement', 'seed');`)
  const store = new CodexBridgeThreadStore(db)
  assert.deepEqual({ ...store.getRecovery('chat') }, {
    sourceThreadId: 'source', replacementThreadId: 'replacement', seedMessageId: 'seed', reason: 'invalid-encrypted-content',
  })
})

test('generic resume failure retains the mapping and does not silently start an empty thread', async () => {
  const h = await fixture()
  assert.equal((await h.run({ resumeError: 'transport unavailable' })).end.ok, false)
  assert.equal(h.store.getCodexThreadId(h.conversationId), 'source')
  assert.equal(h.store.getRecovery(h.conversationId), null)
  assert.ok((await h.protocol()).every((m) => m.method !== 'thread/start'))
})

for (const exit of ['before-seed', 'after-seed']) {
  test(`recovery survives app-server exit ${exit} without losing the source or duplicating its seed`, async () => {
    const h = await fixture()
    await h.run({ error: 'invalid_encrypted_content' })
    const failed = await h.run({ exit })
    assert.equal(failed.end.ok, false)
    assert.match(failed.end.message ?? '', /code [78]/)
    assert.equal(h.store.getCodexThreadId(h.conversationId), 'source')
    assert.equal(h.store.getRecovery(h.conversationId)?.replacementThreadId, 'replacement-1')
    assert.equal((await h.run()).end.ok, true)
    assert.equal(h.store.getRecovery(h.conversationId), null)
    assert.equal(h.store.getCodexThreadId(h.conversationId), 'replacement-1')
    const protocol = await h.protocol()
    assert.equal(protocol.filter((m) => m.method === 'thread/start').length, 1)
    const last = protocol.filter((m) => m.method === 'turn/start').at(-1)
    assert.equal(last.params.input.length, exit === 'before-seed' ? 2 : 1)
  })
}

test('unreadable source history fails without starting a replacement or discarding the old mapping', async () => {
  const h = await fixture()
  await h.run({ error: 'invalid_encrypted_content' })
  assert.equal((await h.run({ badHistory: true })).end.ok, false)
  assert.equal(h.store.getCodexThreadId(h.conversationId), 'source')
  assert.ok((await h.protocol()).every((m) => m.method !== 'thread/start'))
})

test('late rejection cannot quarantine a newer conversation mapping', async () => {
  const h = await fixture()
  h.store.setCodexThreadId(h.conversationId, 'newer')
  h.store.markRejected(h.conversationId, 'source')
  assert.equal(h.store.getRecovery(h.conversationId), null)
})

test('encrypted failure detection is narrow and supports structured RPC errors', () => {
  assert.ok(isInvalidEncryptedContent({ data: { error: { code: 'invalid_encrypted_content' } } }))
  assert.ok(!isInvalidEncryptedContent('could not decrypt an unrelated file'))
  assert.ok(!isInvalidEncryptedContent('DeploymentNotFound'))
})

test('paginated history requests every page and rejects unsupported items', async () => {
  const calls: unknown[] = []
  const client = { request: async (method: string, params: { cursor?: string }) => {
    calls.push(params)
    if (method === 'thread/read') return { thread: { id: 'source', historyMode: 'paginated', turns: [] } }
    return params.cursor ? { data: [{ item: { type: 'agentMessage', text: 'last' } }], nextCursor: null }
      : { data: [{ item: { type: 'userMessage', content: [{ type: 'text', text: 'first' }] } }], nextCursor: 'next' }
  } } as Parameters<typeof readCodexRecoveryHistory>[0]
  assert.equal((await readCodexRecoveryHistory(client, 'source')).items.length, 2)
  assert.equal(calls.length, 3)
  const bad = { request: async () => ({ thread: { id: 'source', turns: [{ items: [{ type: 'futureItem' }] }] } }) } as Parameters<typeof readCodexRecoveryHistory>[0]
  await assert.rejects(readCodexRecoveryHistory(bad, 'source'), /unsupported/)
})

test('large paginated history archives every complete item and seeds bounded recent work and messages', async () => {
  const history = [
    { type: 'userMessage', id: 'request', content: [{ type: 'text', text: 'Keep the completed edits' }] },
    ...Array.from({ length: 604 }, (_, i) => ({ type: 'commandExecution', id: `cmd-${i}`, command: `completed-command-${i}`,
      aggregatedOutput: `result-${i}: ${'x'.repeat(8_000)}`, exitCode: 0 })),
    { type: 'agentMessage', id: 'answer', text: 'The file is already saved; continue verification.' },
  ]
  const original = JSON.stringify(history)
  let pages = 0
  const client = { request: async (method: string, params: { cursor?: string }) => {
    if (method === 'thread/read') return { thread: { id: 'source', historyMode: 'paginated', turns: [] } }
    pages++
    const offset = Number(params.cursor ?? 0)
    return { data: history.slice(offset, offset + 100).map(item => ({ item })),
      nextCursor: offset + 100 < history.length ? String(offset + 100) : null }
  } } as Parameters<typeof readCodexRecoveryHistory>[0]
  const result = await readCodexRecoveryHistory(client, 'source', { conversationId: 'large-history' })
  assert.equal(pages, 7)
  assert.equal(result.items.length, history.length)
  assert.ok(result.text.length <= MAX_RECOVERY_SEED_CHARACTERS)
  const [header, ...excerpt] = result.text.split('\n').map(line => JSON.parse(line))
  assert.equal(header.totalItems, history.length)
  assert.equal(header.includedItems, excerpt.length)
  assert.match(header.note, /before repeating any earlier action/)
  const archived = await readFile(header.path, 'utf8')
  assert.equal(archived, history.map(item => JSON.stringify(item)).join('\n'))
  assert.equal(JSON.stringify(history), original)
  assert.match(result.text, /Keep the completed edits/)
  assert.match(result.text, /already saved/)
  assert.match(result.text, /completed-command-603/)
  assert.deepEqual(excerpt.map(item => item.archiveLine), excerpt.map(item => item.archiveLine).sort((a, b) => a - b))
  assert.equal((await stat(header.path)).mode & 0o777, 0o600)
  assert.equal((await stat(dirname(header.path))).mode & 0o777, 0o700)
  const again = await readCodexRecoveryHistory(client, 'source', { conversationId: 'large-history' })
  assert.equal(again.text, result.text, 'retries reuse the immutable content-addressed archive')
})

test('one oversized message is preserved completely, with only an explicit preview in the seed', async () => {
  const item = { type: 'agentMessage', text: `first ${'界'.repeat(2_000_001)} last` }
  const client = { request: async () => ({ thread: { id: 'source', turns: [{ items: [item] }] } }) } as Parameters<typeof readCodexRecoveryHistory>[0]
  const result = await readCodexRecoveryHistory(client, 'source')
  const [header, preview] = result.text.split('\n').map(line => JSON.parse(line))
  assert.ok(result.text.length <= MAX_RECOVERY_SEED_CHARACTERS)
  assert.equal(await readFile(header.path, 'utf8'), JSON.stringify(item))
  assert.match(preview.preview, /first/)
  assert.match(preview.preview, /last/)
  assert.equal(preview.archiveLine, 1)
})

test('archive failure keeps the underlying filesystem error and does not return a partial seed', async () => {
  const blocked = join(root, 'blocked-history-archive')
  await writeFile(blocked, 'file')
  const item = { type: 'agentMessage', text: 'x'.repeat(MAX_RECOVERY_SEED_CHARACTERS) }
  const client = { request: async () => ({ thread: { id: 'source', turns: [{ items: [item] }] } }) } as Parameters<typeof readCodexRecoveryHistory>[0]
  await assert.rejects(readCodexRecoveryHistory(client, 'source', {
    conversationId: 'blocked', historyStore: new CodexRecoveryHistoryStore(blocked),
  }), (error: Error) => {
    assert.match(error.message, /could not save the complete readable history/)
    assert.ok(error.cause instanceof Error)
    assert.ok(error.message.includes(error.cause.message))
    assert.equal(item.text.length, MAX_RECOVERY_SEED_CHARACTERS)
    return true
  })
})

test('large-history bridge recovery survives restart after seed acceptance without replaying the seed', async () => {
  const h = await fixture([{ type: 'commandExecution', id: 'huge-output', command: 'completed-command',
    aggregatedOutput: 'x'.repeat(5_000_000), exitCode: 0 }])
  await h.run({ error: IMAGE_LIMIT_JSON })
  const retry = await h.run({ recover: true, exit: 'after-seed' })
  assert.equal(retry.end.ok, false)
  assert.equal((await h.run({ recover: true })).end.ok, true)
  const protocol = await h.protocol()
  const starts = protocol.filter(m => m.method === 'turn/start')
  assert.ok(starts[1].params.input[0].text.length < MAX_RECOVERY_SEED_CHARACTERS + 1_000)
  assert.match(starts[1].params.input[0].text, /recoveryHistoryArchive/)
  assert.equal(starts[2].params.input.length, 1)
  assert.equal(protocol.filter(m => m.method === 'thread/start').length, 1)
  assert.equal(h.store.getCodexThreadId(h.conversationId), 'replacement-1')
})

test('staged seed identity remains readable even when later native output is oversized', async () => {
  const items = [{ type: 'userMessage', clientId: 'accepted-seed', content: [] },
    { type: 'commandExecution', aggregatedOutput: 'x'.repeat(3_000_000) }]
  const client = { request: async () => ({ thread: { id: 'replacement', turns: [{ items }] } }) } as Parameters<typeof readCodexRecoveryHistory>[0]
  assert.equal((await readCodexStagedRecoveryHistory(client, 'replacement', {}))?.items[0].clientId, 'accepted-seed')
})

for (const failure of ['resumeError', 'startError', 'error']) {
  test(`structured encrypted rejection in ${failure} quarantines the correct thread`, async () => {
    const h = await fixture()
    const failed = await h.run({ [failure]: 'Context rejected', errorCode: 'invalid_encrypted_content' })
    assert.equal(failed.end.ok, false)
    assert.match(failed.end.message ?? '', /Send another message/)
    assert.equal(h.store.getRecovery(h.conversationId)?.sourceThreadId, 'source')
    assert.equal((await h.run()).end.ok, true)
    assert.equal(h.store.getCodexThreadId(h.conversationId), 'replacement-1')
  })
}

for (const legacy of [false, true]) {
  test(`failed seeded recovery preserves its new history (legacy=${legacy})`, async () => {
    const h = await fixture()
    await h.run({ error: 'invalid_encrypted_content' })
    assert.equal((await h.run({ error: 'network disconnected', legacy })).end.ok, false)
    assert.equal(h.store.getCodexThreadId(h.conversationId), 'replacement-1')
    assert.equal(h.store.getRecovery(h.conversationId), null)
    assert.equal((await h.run()).end.ok, true)
    const starts = (await h.protocol()).filter((m) => m.method === 'turn/start')
    assert.equal(starts.at(-1).params.input.length, 1)
  })

  test(`repeated encrypted rejection recovers from the newest seeded thread (legacy=${legacy})`, async () => {
    const h = await fixture()
    await h.run({ error: 'invalid_encrypted_content' })
    await h.run({ error: 'invalid_encrypted_content', legacy })
    assert.equal(h.store.getRecovery(h.conversationId)?.sourceThreadId, 'replacement-1')
    assert.equal((await h.run()).end.ok, true)
    assert.equal(h.store.getCodexThreadId(h.conversationId), 'replacement-2')
    const starts = (await h.protocol()).filter((m) => m.method === 'turn/start')
    assert.ok(starts.at(-1).params.input[0].text.includes('Current request 2'))
  })
}

test('staging and promotion cannot overwrite a concurrently changed conversation mapping', async () => {
  const h = await fixture()
  h.store.markRejected(h.conversationId, 'source')
  assert.equal(h.store.stageRecovery(h.conversationId, 'source', 'replacement', 'seed'), true)
  h.store.markRejected(h.conversationId, 'source')
  assert.equal(h.store.getRecovery(h.conversationId)?.replacementThreadId, 'replacement', 'late duplicate rejection preserves staged recovery')
  assert.equal(h.store.stageRecovery(h.conversationId, 'source', 'competitor', 'seed'), false)
  h.store.setCodexThreadId(h.conversationId, 'newer')
  assert.equal(h.store.stageRecovery(h.conversationId, 'source', 'replacement', 'seed2', 'replacement'), false)
  assert.equal(h.store.commitRecovery(h.conversationId, 'replacement'), false)
  assert.equal(h.store.getCodexThreadId(h.conversationId), 'newer')
  h.store.markRejected(h.conversationId, 'newer')
  assert.equal(h.store.getRecovery(h.conversationId)?.sourceThreadId, 'newer')
})

test('history rejects non-advancing pagination instead of replaying partial history', async () => {
  const client = { request: async (method: string) => method === 'thread/read'
    ? { thread: { id: 'source', historyMode: 'paginated', turns: [] } }
    : { data: [], nextCursor: 'same' } } as Parameters<typeof readCodexRecoveryHistory>[0]
  await assert.rejects(readCodexRecoveryHistory(client, 'source'), /pagination did not advance/)
})

test('process exit before any rollout was persisted creates a new replacement from the original history', async () => {
  const h = await fixture()
  await h.run({ error: 'invalid_encrypted_content' })
  await h.run({ exit: 'before-seed' })
  assert.equal((await h.run({ missingReplacement: true })).end.ok, true)
  assert.equal(h.store.getCodexThreadId(h.conversationId), 'replacement-2')
  const last = (await h.protocol()).filter((m) => m.method === 'turn/start').at(-1)
  assert.ok(last.params.input[0].text.includes('Original request'))
})

test('staged recovery does not treat a transport failure as a missing rollout', async () => {
  const client = { request: async (method: string) => {
    if (method === 'thread/read') throw Object.assign(new Error('Codex request thread/read failed: thread not loaded: replacement'), { code: -32600 })
    throw new Error('transport unavailable')
  } } as Parameters<typeof readCodexRecoveryHistory>[0]
  await assert.rejects(readCodexStagedRecoveryHistory(client, 'replacement', {}), /transport unavailable/)
})
