import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { parseAgentHarnessManifest } from '../../src/main/lib/agent-runtime/extensions/loader.ts'
import { ExternalAgentHarnessProcessManager } from '../../src/main/lib/agent-runtime/extensions/external-process-manager.ts'
import type { AgentHarnessExtensionDescriptor } from '../../src/main/lib/agent-runtime/extensions/plugin-types.ts'
import type { RuntimeAgentTurnSink } from '../../src/main/lib/agent-runtime/extensions/types.ts'

function descriptorFor(scriptPath: string, provider = 'fake-process'): AgentHarnessExtensionDescriptor {
  const manifest = parseAgentHarnessManifest([
    'schemaVersion: 1',
    'id: fake-process',
    'kind: agent-harness',
    'version: 0.1.0',
    'entry: ./index.js',
    'activation:',
    '  type: external-process',
    `  command: ${JSON.stringify(process.execPath)}`,
    '  args:',
    `    - ${JSON.stringify(scriptPath)}`,
    '  catalogSource: rpc',
    'runtime:',
    `  provider: ${provider}`,
    '  rawAdapter: fake',
    '  label: Fake Process',
    '',
  ].join('\n'), 'fake-process-manifest')
  return {
    manifest,
    sourceLabel: 'fake-process-manifest',
    trustLevel: 'dev',
    activationMode: 'external-process-required',
    packageSource: 'dev',
  }
}

async function writeFakeHarnessScript(
  root: string,
  crash = false,
  options: {
    blockSettingsExecuteUntilCanceled?: boolean
    idOnlySettingsExecuteResponse?: boolean
    stderrChunks?: number[][]
  } = {},
): Promise<string> {
  await mkdir(root, { recursive: true })
  const scriptPath = join(root, crash ? 'fake-crash-harness.mjs' : 'fake-harness.mjs')
  await writeFile(scriptPath, `
const catalog = {
  provider: 'fake-process',
  harnessId: 'fake-process',
  label: 'Fake Process',
  shortLabel: 'Fake',
  defaultModel: 'fake-model',
  models: [{ id: 'fake-model', label: 'Fake Model' }],
}
function send(value) {
  process.stdout.write(JSON.stringify(value) + '\\n')
}
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index = buffer.indexOf('\\n')
  while (index >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line) handle(JSON.parse(line))
    index = buffer.indexOf('\\n')
  }
})
function response(id, result) {
  send({ jsonrpc: '2.0', id, result })
}
function errorResponse(id, message) {
  send({ jsonrpc: '2.0', id, error: { code: -32000, message } })
}
const pendingSettingsExecute = new Map()
function handle(message) {
  if (message.method === 'initialize') response(message.id, { ok: true, extensionId: 'fake-process', provider: 'fake-process', protocolVersion: 1 })
  else if (message.method === 'models/list') {
    const chunks = ${JSON.stringify(options.stderrChunks ?? [])}
    if (chunks.length === 0) response(message.id, catalog)
    else void (async () => {
      for (const chunk of chunks) {
        await new Promise((resolve) => process.stderr.write(Buffer.from(chunk), () => setTimeout(resolve, 20)))
      }
      process.stderr.end(() => response(message.id, catalog))
    })()
  }
  else if (message.method === 'settings/status') response(message.id, {
    connected: false,
    credentialSource: 'none',
    credentialType: 'api-key',
    description: 'Fake setup',
    providerLabel: 'Fake Process',
    authLabel: 'API key',
    canClear: true,
  })
  else if (message.method === 'settings/submit') {
    if (message.params.values.apiKey !== undefined) errorResponse(message.id, 'secret leaked into settings values')
    else if (message.params.secretValues?.apiKey !== 'secret') errorResponse(message.id, 'ephemeral secret missing')
    else response(message.id, {
      modelCatalog: {
        ...catalog,
        defaultModel: 'submitted-model',
        models: [{ id: 'submitted-model', label: 'Submitted Model' }],
      },
    })
  }
  else if (message.method === 'settings/clear') response(message.id, { ok: true })
  else if (message.method === 'settings/execute') {
    if (Object.prototype.hasOwnProperty.call(message.params, 'signal')) {
      errorResponse(message.id, 'settings signal leaked across JSON transport')
    } else if (!message.params.operationId) {
      errorResponse(message.id, 'settings operation id missing')
    } else if (${options.blockSettingsExecuteUntilCanceled === true}) {
      pendingSettingsExecute.set(message.params.operationId, message.id)
    } else {
      ${options.idOnlySettingsExecuteResponse ? "send({ jsonrpc: '2.0', id: message.id })" : "response(message.id, { ok: true })"}
    }
  }
  else if (message.method === 'settings/cancel') {
    const executeId = pendingSettingsExecute.get(message.params.operationId)
    pendingSettingsExecute.delete(message.params.operationId)
    response(message.id, { canceled: executeId !== undefined })
    if (executeId !== undefined) errorResponse(executeId, 'settings action canceled')
  }
  else if (message.method === 'permission/respond') response(message.id, { handled: true })
  else if (message.method === 'plan/respond') response(message.id, {
    ok: true,
    resolution: message.params.actionId === 'revise' ? 'revision-requested' : 'accepted',
    continuation: { kind: 'next-turn', chatMode: 'agent', message: 'Harness continuation' },
  })
  else if (message.method === 'turn/start') {
    ${crash ? "process.exit(42)" : ""}
    if (message.params.secretValues?.apiKey !== 'turn-secret') {
      errorResponse(message.id, 'ephemeral turn secret missing')
      return
    }
    if (JSON.stringify(message.params.radiusProductSkillPaths) !== JSON.stringify(['/opt/radius/skills/radius-introduction/SKILL.md'])) {
      errorResponse(message.id, 'Radius product skill paths missing')
      return
    }
    if (JSON.stringify(message.params.radiusProductSkillPluginPaths) !== JSON.stringify(['/opt/radius/skills/radius-introduction'])) {
      errorResponse(message.id, 'Radius product skill plugin paths missing')
      return
    }
    response(message.id, { ok: true })
    send({ jsonrpc: '2.0', method: 'turn/steer-ready', params: { requestId: 'unrelated-request' } })
    send({ jsonrpc: '2.0', method: 'turn/steer-ready', params: { requestId: message.params.requestId } })
    send({ jsonrpc: '2.0', method: 'events/canonical', params: { requestId: message.params.requestId, modelId: 'fake-model', events: [{ kind: 'system.notice', payload: { message: 'hello' } }] } })
    send({ jsonrpc: '2.0', method: 'conversation/title', params: { requestId: message.params.requestId, title: 'Fake process title', source: 'harness-generated', replacePolicy: 'if-generic' } })
    send({ jsonrpc: '2.0', method: 'turn/end', params: { requestId: message.params.requestId, payload: { ok: true, reason: 'completed' } } })
  } else if (message.method === 'turn/steer' || message.method === 'turn/abort' || message.method === 'shutdown') {
    response(message.id, { ok: true })
    if (message.method === 'shutdown') process.exit(0)
  }
}
`, { mode: 0o755 })
  await chmod(scriptPath, 0o755)
  return scriptPath
}

function minimalStartParams() {
  return {
    requestId: 'request-1',
    chatId: 'chat-1',
    cwd: process.cwd(),
    request: {
      requestId: 'request-1',
      conversationId: 'conversation-1',
      sessionId: 'chat-1',
      context: {
        identity: {
          scopeId: 'scope-1',
          sessionId: 'chat-1',
          persistenceRootPath: process.cwd(),
        },
        runtime: {
          provider: 'fake-process',
          model: 'fake-model',
        },
      },
      request: {
        model: 'fake-model',
        messages: [],
      },
    },
    secretValues: { apiKey: 'turn-secret' },
    radiusProductSkillPaths: ['/opt/radius/skills/radius-introduction/SKILL.md'],
    radiusProductSkillPluginPaths: ['/opt/radius/skills/radius-introduction'],
  } as never
}

test('external harness process lists models and streams turn notifications', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-process-'))
  const scriptPath = await writeFakeHarnessScript(root)
  const manager = new ExternalAgentHarnessProcessManager({ descriptor: descriptorFor(scriptPath) })
  const catalog = await manager.listModels({})
  assert.equal(catalog?.provider, 'fake-process')
  assert.equal(catalog?.defaultModel, 'fake-model')
  const status = await manager.getSettingsStatus({ setupLaneId: 'fake-api-key' })
  assert.equal(status?.credentialType, 'api-key')
  assert.equal(status?.providerLabel, 'Fake Process')
  const submitResult = await manager.submitSettings({
    setupLaneId: 'fake-api-key',
    values: {},
    secretValues: { apiKey: 'secret' },
  })
  assert.equal(submitResult?.modelCatalog?.defaultModel, 'submitted-model')
  await manager.clearSettings({ setupLaneId: 'fake-api-key' })
  await manager.executeSettingsAction({ setupLaneId: 'fake-cli', actionId: 'fake.login' })

  const canonicalKinds: string[] = []
  const titleUpdates: unknown[] = []
  let endPayload: unknown
  let readyCount = 0
  const sink: RuntimeAgentTurnSink = {
    readyForSteer: () => { readyCount++ },
    emitEvent: () => {},
    emitCanonicalEvents: (events) => {
      canonicalKinds.push(...events.map((event) => event.kind))
    },
    updateConversationTitle: (update) => {
      titleUpdates.push(update)
    },
    end: (payload) => {
      endPayload = payload
    },
  }
  await manager.startTurn(minimalStartParams(), sink)
  await manager.steerTurn({ requestId: 'request-1', message: 'continue' })
  await manager.abortTurn({ requestId: 'request-1' })
  const permissionHandled = await manager.respondToPermission({
    requestId: 'request-1',
    permissionId: 'permission-1',
    decision: 'allow_once',
    answers: { layout: 'Editorial' },
  })
  const planResponse = await manager.respondToPlan({
    proposalId: 'proposal-1',
    requestId: 'request-1',
    conversationId: 'conversation-1',
    provider: 'fake-process',
    actionId: 'implement',
    markdown: '# Plan',
  })
  await manager.shutdown()

  assert.deepEqual(canonicalKinds, ['system.notice'])
  assert.equal(readyCount, 1)
  assert.deepEqual(titleUpdates, [{
    title: 'Fake process title',
    source: 'harness-generated',
    replacePolicy: 'if-generic',
  }])
  assert.deepEqual(endPayload, { ok: true, reason: 'completed' })
  assert.equal(permissionHandled, true)
  assert.deepEqual(planResponse, {
    ok: true,
    resolution: 'accepted',
    continuation: { kind: 'next-turn', chatMode: 'agent', message: 'Harness continuation' },
  })
})

test('external harness settings action resolves id-only responses', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-process-id-only-'))
  const scriptPath = await writeFakeHarnessScript(root, false, {
    idOnlySettingsExecuteResponse: true,
  })
  const manager = new ExternalAgentHarnessProcessManager({ descriptor: descriptorFor(scriptPath) })

  await manager.executeSettingsAction({ setupLaneId: 'fake-cli', actionId: 'fake.login' })
  await manager.shutdown()
})

test('external harness preserves split UTF-8 diagnostics, batched lines, and the final unterminated line', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-stderr-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const captured: { args: unknown[] }[] = []
  t.mock.method(console, 'info', (...args: unknown[]) => captured.push({ args }))
  t.mock.method(console, 'warn', (...args: unknown[]) => captured.push({ args }))
  const diagnostic = (message: string) => '[radius-diagnostic] ' + JSON.stringify({
    source: 'codex-app-server', category: 'log.error', level: 'error',
    requestId: 'request-1', message,
  })
  const first = Buffer.from(diagnostic('request timed out café Authorization: Bearer split-sensitive-value') + '\n')
  const unicodeAt = first.indexOf(Buffer.from('é')) + 1
  const valueAt = first.indexOf(Buffer.from('split-sensitive-value')) + 6
  const chunks = [
    first.subarray(0, 8), first.subarray(8, unicodeAt), first.subarray(unicodeAt, valueAt), first.subarray(valueAt),
    Buffer.from(diagnostic('second diagnostic') + '\r\nplain stderr line\n' + diagnostic('final diagnostic')),
  ]
  const scriptPath = await writeFakeHarnessScript(root, false, { stderrChunks: chunks.map((chunk) => [...chunk]) })
  const manager = new ExternalAgentHarnessProcessManager({ descriptor: descriptorFor(scriptPath) })
  t.after(() => manager.shutdown())
  await manager.listModels()
  // stderr's EOF and the RPC reply travel on different pipes.
  const deadline = Date.now() + 1_000
  const diagnostics = () => captured.filter(({ args }) => String(args[0]).endsWith(' diagnostic'))
  while (diagnostics().length < 3 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.deepEqual(diagnostics().map(({ args }) => args[2]), [
    'request timed out café Authorization: Bearer [redacted]',
    'second diagnostic',
    'final diagnostic',
  ])
  assert.doesNotMatch(JSON.stringify(captured), /split-sensitive-value|sensitive-value|�/)
  assert.ok(captured.some(({ args }) => args[1] === 'plain stderr line'))
})

test('external harness drops oversized stderr lines and resumes diagnostics after their delimiter', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-stderr-limit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const captured: unknown[][] = []
  t.mock.method(console, 'info', (...args: unknown[]) => captured.push(args))
  t.mock.method(console, 'warn', (...args: unknown[]) => captured.push(args))
  const diagnostic = (message: string) => '[radius-diagnostic] ' + JSON.stringify({
    source: 'codex-app-server', category: 'log.error', level: 'error', message,
  })
  const chunks = [
    Buffer.alloc(64 * 1024 - 5, 'x'),
    Buffer.from('Authorization: Bearer oversized-sensitive-marker'),
    Buffer.from(diagnostic('discarded tail') + '\r'),
    Buffer.from('\n' + diagnostic('after oversized line') + '\n'),
    Buffer.alloc(64 * 1024 + 1, 'z'),
    Buffer.from('unterminated-sensitive-marker'),
  ]
  const scriptPath = await writeFakeHarnessScript(root, false, { stderrChunks: chunks.map((chunk) => [...chunk]) })
  const manager = new ExternalAgentHarnessProcessManager({ descriptor: descriptorFor(scriptPath) })
  t.after(() => manager.shutdown())
  assert.equal((await manager.listModels())?.defaultModel, 'fake-model')
  const logs = () => captured.filter((args) => String(args[0]).startsWith('[agent-harness:fake-process]'))
  const deadline = Date.now() + 1_000
  while (logs().length < 3 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.deepEqual(logs().filter((args) => String(args[0]).endsWith(' diagnostic')).map((args) => args[2]), ['after oversized line'])
  assert.deepEqual(logs().filter((args) => String(args[0]).endsWith(' stderr:')).map((args) => args[1]), [
    'Discarded stderr line exceeding 65536 bytes.',
    'Discarded stderr line exceeding 65536 bytes.',
  ])
  assert.doesNotMatch(JSON.stringify(logs()), /sensitive-marker|discarded tail|x{100}|z{100}/)
})

test('external harness settings action sends transport-safe cancellation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-process-cancel-'))
  const scriptPath = await writeFakeHarnessScript(root, false, {
    blockSettingsExecuteUntilCanceled: true,
  })
  const manager = new ExternalAgentHarnessProcessManager({ descriptor: descriptorFor(scriptPath) })
  const controller = new AbortController()
  const action = manager.executeSettingsAction({
    setupLaneId: 'fake-cli',
    actionId: 'fake.login',
    signal: controller.signal,
  })

  setTimeout(() => controller.abort(), 25)
  await assert.rejects(
    () => action,
    (error) => error instanceof Error && error.name === 'AbortError',
  )
  await manager.shutdown()
})

test('external harness process crash ends the turn with a runtime error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-harness-process-crash-'))
  const scriptPath = await writeFakeHarnessScript(root, true)
  const manager = new ExternalAgentHarnessProcessManager({ descriptor: descriptorFor(scriptPath) })
  let endPayload: { ok: boolean; reason?: string; message?: string } | undefined
  const sink: RuntimeAgentTurnSink = {
    emitEvent: () => {},
    end: (payload) => {
      endPayload = payload
    },
  }

  await assert.rejects(
    () => manager.startTurn(minimalStartParams(), sink),
    /External agent harness fake-process exited/,
  )
  assert.equal(endPayload?.ok, false)
  assert.equal(endPayload?.reason, 'error')
})
