import assert from 'node:assert/strict'
import { readFile, readdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { createCodexRuntimeExtension } from '../../src/main/extensions/agent-harnesses/codex/index.ts'
import { createExternalProcessRuntimeExtension } from '../../src/main/lib/agent-runtime/extensions/external-process-adapter.ts'
import { ExternalAgentHarnessProcessManager } from '../../src/main/lib/agent-runtime/extensions/external-process-manager.ts'
import { RuntimeManagedAgentExtensionRegistry } from '../../src/main/lib/agent-runtime/extensions/registry.ts'
import { parseAppHtmlGenerateParams, parseAppHtmlOutput, unwrapAppHtmlResult } from '../../src/main/lib/agent-runtime/extensions/app-html.ts'
import type { AgentHarnessExtensionDescriptor } from '../../src/main/lib/agent-runtime/extensions/plugin-types.ts'
import type { RuntimeAgentAppHtmlInput, RuntimeAgentTurnStartInput } from '../../src/main/lib/agent-runtime/extensions/types.ts'

const require = createRequire(import.meta.url)
// esbuild is supplied by the existing workspace toolchain, not a new Radius dependency.
const build = require('esbuild').build as (options: Record<string, unknown>) => Promise<{ outputFiles: Array<{ text: string }> }>
interface FixtureBuilder {
  onResolve(options: { filter: RegExp }, callback: (args: { path: string; kind: string }) => { path: string; namespace: string } | undefined): void
  onLoad(options: { filter: RegExp; namespace: string }, callback: (args: { path: string }) => { loader: string; contents: string }): void
}
const radius = resolve(import.meta.dirname, '../..')
const HTML = '<!doctype html><html><body>Fixture brief</body></html>'

// Runs the actual worker and Codex extension. Only provider/native execution and unrelated
// harness implementations are replaced. No Electron, native CLI, config/auth or network access.
const nativeFixture = `
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
export async function checkCodexRestrictedHtmlGeneration(policy) {
  if (policy.authentication !== 'subscription') throw Object.assign(new Error('Fixture only'), {code:'RUN_FAILED'});
}
export async function runCodexRestrictedHtmlGeneration(input, nativeContext) {
  const { signal, ...wire } = input;
  const log = (event) => appendFile(join(input.scratchDirectory, 'events.jsonl'), JSON.stringify({event, ...wire, envMarker: process.env.RADIUS_APP_HTML_TEST_MARKER ?? null}) + '\\n');
  await log('started');
  try {
    if (input.prompt === 'baseline') {
      // Only booleans about fixed fixture values are recorded, never environment contents.
      await appendFile(join(input.scratchDirectory, 'baseline.jsonl'), JSON.stringify({
        baselineHome: nativeContext?.sourceEnv.CODEX_HOME === '/fixture/baseline-home',
        baselineCredential: nativeContext?.sourceEnv.CODEX_API_KEY === 'fixture-baseline-key',
        liveChatHome: process.env.CODEX_HOME === '/fixture/chat-home',
        liveChatCredential: process.env.CODEX_API_KEY === 'fixture-chat-key',
        frozen: Object.isFrozen(nativeContext?.sourceEnv),
        inputKeys: Object.keys(input).sort(),
      }) + '\\n');
    }
    if (input.prompt === 'capability') throw Object.assign(new Error('/private/auth.json SECRET'), {code: 'CAPABILITY_UNAVAILABLE'});
    if (input.prompt === 'failed') throw new Error('/private/auth.json SECRET');
    if (input.prompt === 'budget-unavailable') throw Object.assign(new Error('/private/auth.json SECRET'), {code: 'CAPABILITY_UNAVAILABLE', reason: 'NATIVE_USAGE_BUDGET_UNSUPPORTED'});
    if (input.prompt === 'unknown-cleanup') {
      await new Promise(resolve => { signal.addEventListener('abort', resolve, {once: true}); if (signal.aborted) resolve(); });
      throw Object.assign(new Error('/private/auth.json SECRET'), {code: 'EFFECT_UNKNOWN'});
    }
    if (input.prompt === 'crash') process.exit(41);
    if (input.prompt === 'oversize') return {html: 'x'.repeat(2 * 1024 * 1024 + 1)};
    if (input.prompt === 'block' || input.prompt === 'slow-cleanup') await new Promise((resolve, reject) => {
      const abort = () => reject(Object.assign(new Error('cancelled'), {name: 'AbortError'}));
      signal.addEventListener('abort', abort, {once: true});
      if (signal.aborted) abort();
    });
    return {html: ${JSON.stringify(HTML)}, title: input.appId};
  } finally {
    await new Promise(resolve => setTimeout(resolve, input.prompt === 'slow-cleanup' ? 1300 : 15));
    await log('cleaned');
  }
}
`

const bundledWorker = build({
  entryPoints: [join(radius, 'src/main/lib/agent-runtime/extensions/agent-harness-worker.ts')],
  bundle: true, write: false, platform: 'node', format: 'cjs', target: 'node22',
  tsconfig: join(radius, 'tsconfig.test.json'), logLevel: 'silent',
  plugins: [{ name: 'hermetic-native-boundary', setup(builder: FixtureBuilder) {
    builder.onResolve({ filter: /restricted-html-runner\.ts$/ }, () => ({ path: 'native-fixture', namespace: 'fixture' }))
    builder.onResolve({ filter: /codex-bridge-runner\.ts$/ }, () => ({ path: 'chat-fixture', namespace: 'fixture' }))
    builder.onResolve({ filter: /agent-harnesses\/(cursor|claude-code)\/index\.ts$/ }, (args) => ({
      path: args.path.includes('/cursor/') ? 'cursor' : 'claude', namespace: 'fixture',
    }))
    builder.onResolve({ filter: /harness-debug-log|first-turn-timing|browser-use\/skill-reference|agent-runtime\/open-path/ }, () => ({ path: 'host-stubs', namespace: 'fixture' }))
    builder.onResolve({ filter: /.*/ }, (args) => {
      if (args.kind === 'dynamic-import') return { path: 'unrelated-dynamic-import', namespace: 'fixture' }
      return undefined
    })
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
      loader: 'js', contents: args.path === 'native-fixture' ? nativeFixture
        : args.path === 'chat-fixture' ? `
          import { readFile } from 'node:fs/promises';
          import { setTimeout as delay } from 'node:timers/promises';
          export async function runCodexBridgeChat(input) {
            const releaseFile = process.env.RADIUS_APP_HTML_TEST_CHAT_RELEASE;
            if (!releaseFile) throw new Error('Missing chat fixture release file');
            input.sink.emitEvent({type: 'fixture', marker: process.env.RADIUS_APP_HTML_TEST_MARKER}, 'fixture');
            // Only an explicit release completes the chat; the deadline fails a stuck fixture.
            const deadline = Date.now() + 5000;
            for (;;) {
              try { await readFile(releaseFile); break; }
              catch (error) { if (error.code !== 'ENOENT') throw error; }
              if (Date.now() >= deadline) throw new Error('Chat fixture was not released');
              await delay(10);
            }
            input.sink.end({ok: true, reason: 'completed'});
          }
          export function abortCodexBridgeRun() { throw new Error('App must not abort chat') }
          export async function steerCodexBridgeRun() {}
        `
        : args.path === 'cursor' ? 'export function createCursorRuntimeExtension() { throw new Error("Unexpected Cursor activation") }'
          : args.path === 'claude' ? 'export function createClaudeCodeRuntimeExtension() { throw new Error("Unexpected Claude activation") }'
            : args.path === 'host-stubs' ? `
              export const logFirstTurnTiming = () => {};
              export const debugHarnessRuntime = () => {};
              export const warnHarnessRuntime = () => {};
              export const redactHarnessLogText = value => value;
              export const redactHarnessLogValue = value => value;
              export const radiusBrowserUseSkillInstruction = () => '';
              export const openPathInDefaultApp = () => { throw new Error('Unexpected UI access') };
            ` : 'export const unavailable = true;',
    }))
  } }],
}).then((result) => {
  assert.ok(result.outputFiles?.[0])
  return result.outputFiles[0].text
})

function descriptor(script: string): AgentHarnessExtensionDescriptor {
  return {
    manifest: {
      schemaVersion: 1, id: 'codex', kind: 'agent-harness', version: '0.1.0', entry: './index.ts',
      runtime: { provider: 'codex-bridge', rawAdapter: 'codex' },
      activation: { type: 'external-process', command: process.execPath, args: [script, '--provider', 'codex-bridge', '--extension-id', 'codex'] },
    },
    sourceLabel: 'app-html-test', trustLevel: 'dev', activationMode: 'external-process-required', packageSource: 'dev',
  }
}

async function fixture(t: TestContext, source?: string) {
  const root = await mkdtemp(join(tmpdir(), 'radius-app-html-worker-'))
  const script = join(root, 'worker.cjs')
  await writeFile(script, source ?? await bundledWorker)
  const processErrors: string[] = []
  const extension = createExternalProcessRuntimeExtension({ descriptor: descriptor(script), onProcessError: (message) => { processErrors.push(message) } })
  const registry = new RuntimeManagedAgentExtensionRegistry([extension])
  t.after(async () => { await extension.shutdownExternalProcess(); await rm(root, { recursive: true, force: true }) })
  const input = (runId = 'run-1', prompt = 'generate'): RuntimeAgentAppHtmlInput => ({
    runId, appId: 'morning-brief', prompt, untrustedContext: 'Provided context only',
    scratchDirectory: root, usageBudget: { maxTotalTokens: 4000 }, signal: new AbortController().signal,
  })
  const events = async (): Promise<Array<{ event: string; runId: string; [key: string]: unknown }>> => {
    try { return (await readFile(join(root, 'events.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  }
  return { root, script, extension, registry, input, events, processErrors }
}

async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + 5000
  while (!await check()) { assert.ok(Date.now() < deadline, 'Fixture did not settle'); await delay(10) }
}

function chatGate(root: string, requestId: string) {
  const releaseFile = join(root, `${requestId}.chat-release`)
  return {
    environment: { RADIUS_APP_HTML_TEST_CHAT_RELEASE: releaseFile },
    release: () => writeFile(releaseFile, ''),
  }
}

function chatRequest(root: string, requestId: string): RuntimeAgentTurnStartInput['request'] {
  // The actual worker reads this envelope for recording/replay before the chat stub runs.
  return {
    requestId, conversationId: 'chat', sessionId: 'chat',
    context: {
      identity: { browserTabId: 1, conversationId: 'chat', sessionId: 'chat', scopeId: 'fixture', persistenceRootPath: root },
      runtime: { provider: 'codex-bridge', model: 'fixture-model', intelligenceLevel: 'low', speed: 'standard', agentExecutionMode: 'project' },
      openBrowserTabs: [],
    },
    request: { scopeId: 'fixture', model: 'fixture-model', messages: [{ id: 'user', role: 'user', parts: [{ type: 'text', text: 'Fixture chat only' }] }] },
  }
}

test('registry → external adapter/worker → Codex appHtml returns HTML without chat authority', async (t) => {
  const f = await fixture(t)
  assert.equal(f.registry.getByProvider('codex-bridge')?.appHtml?.version, 1)
  const first = await f.registry.getByProvider('codex-bridge')!.appHtml!.generate(f.input())
  assert.deepEqual(first, { html: HTML, title: 'morning-brief' })
  assert.deepEqual(await f.extension.appHtml!.generate(f.input('run-2')), first)
  const events = await f.events()
  assert.deepEqual(events.map((e) => `${e.event}:${e.runId}`), ['started:run-1', 'cleaned:run-1', 'started:run-2', 'cleaned:run-2'])
  assert.deepEqual(Object.keys(events[0]).sort(), ['appId', 'envMarker', 'event', 'prompt', 'runId', 'scratchDirectory', 'untrustedContext', 'usageBudget'])
  f.registry.unregisterProvider('codex-bridge')
  assert.equal(f.registry.getByProvider('codex-bridge'), null)
})

test('subscription policy traverses the actual worker without a budget or credential envelope', async t => {
  const f = await fixture(t)
  await f.extension.appHtml!.check!({ authentication: 'subscription' })
  const { usageBudget, ...input } = f.input()
  assert.ok(usageBudget)
  assert.deepEqual(await f.extension.appHtml!.generate({ ...input, authentication: 'subscription' }), { html: HTML, title: 'morning-brief' })
  const events = await f.events()
  assert.equal(events[0].authentication, 'subscription')
  assert.equal(Object.hasOwn(events[0], 'usageBudget'), false)
  assert.equal(Object.hasOwn(events[0], 'secretValues'), false)
})

for (const [prompt, code] of [['capability', 'CAPABILITY_UNAVAILABLE'], ['failed', 'RUN_FAILED'], ['oversize', 'RUN_FAILED']] as const) {
  test(`worker preserves ${code} and strips native diagnostics (${prompt})`, async (t) => {
    const f = await fixture(t)
    await assert.rejects(f.extension.appHtml!.generate(f.input('run-1', prompt)), (error: unknown) => {
      assert.equal((error as { code: string }).code, code)
      assert.doesNotMatch(String(error), /SECRET|auth\.json/)
      return true
    })
    assert.equal((await f.events()).at(-1)?.event, 'cleaned')
  })
}

test('cancel is run-scoped, waits for cleanup, and never cancels the sibling run', async (t) => {
  const f = await fixture(t)
  const a = new AbortController()
  const b = new AbortController()
  const runA = f.extension.appHtml!.generate({ ...f.input('run-a', 'block'), signal: a.signal })
  const rejectedA = assert.rejects(runA, { code: 'CANCELLED', name: 'AbortError' })
  const runB = f.extension.appHtml!.generate({ ...f.input('run-b', 'block'), signal: b.signal })
  const rejectedB = assert.rejects(runB, { code: 'CANCELLED', name: 'AbortError' })
  await until(async () => (await f.events()).filter((e) => e.event === 'started').length === 2)
  await assert.rejects(f.extension.appHtml!.generate(f.input('run-a')), { code: 'RUN_CONFLICT' })
  await assert.rejects(f.extension.appHtml!.generate(f.input('run-c')), { code: 'RUN_CONFLICT' })
  a.abort()
  await rejectedA
  const events = await f.events()
  assert.ok(events.some((e) => e.runId === 'run-a' && e.event === 'cleaned'))
  assert.equal(events.some((e) => e.runId === 'run-b' && e.event === 'cleaned'), false)
  b.abort()
  await rejectedB
})

test('worker shutdown drains native app cleanup before exiting', async (t) => {
  const f = await fixture(t)
  const running = f.extension.appHtml!.generate(f.input('run-1', 'block'))
  const rejected = assert.rejects(running)
  await until(async () => (await f.events()).some((e) => e.event === 'started'))
  await f.extension.shutdownExternalProcess()
  await rejected
  assert.equal((await f.events()).at(-1)?.event, 'cleaned')
})

test('worker shutdown does not preempt a 1.3-second native cleanup tail', { timeout: 5000 }, async (t) => {
  const f = await fixture(t)
  const running = f.extension.appHtml!.generate(f.input('run-1', 'slow-cleanup'))
  const rejected = assert.rejects(running)
  await until(async () => (await f.events()).some((e) => e.event === 'started'))
  await f.extension.shutdownExternalProcess()
  await rejected
  assert.equal((await f.events()).at(-1)?.event, 'cleaned')
})

test('app cancellation and generation environment are isolated from a live chat worker', async (t) => {
  const f = await fixture(t)
  const gate = chatGate(f.root, 'same-id')
  const controller = new AbortController()
  let cancelled: Promise<void> | undefined
  const chatEvents: unknown[] = []
  let chatEnded = false
  const chat = f.extension.turn.start({
    requestId: 'same-id', chatId: 'chat', cwd: f.root,
    request: chatRequest(f.root, 'same-id'),
    environment: { ...gate.environment, RADIUS_APP_HTML_TEST_MARKER: 'chat-only' },
    sink: {
      emitEvent: (event) => { chatEvents.push(event) },
      authFallback: () => assert.fail('Unexpected auth fallback'),
      end: (result) => { assert.equal(result.ok, true); chatEnded = true },
    },
  })
  try {
    await Promise.race([chat, until(async () => chatEvents.length > 0)])
    assert.equal(chatEvents.length, 1, 'Chat must start before app generation')
    const app = f.extension.appHtml!.generate({ ...f.input('same-id', 'block'), signal: controller.signal })
    cancelled = assert.rejects(app, { code: 'CANCELLED' })
    await until(async () => (await f.events()).some((e) => e.event === 'started'))
    assert.equal((await f.events())[0].envMarker, null)
    controller.abort()
    await cancelled
    assert.equal(chatEnded, false)
  } finally {
    controller.abort()
    await gate.release()
    await Promise.all([chat, cancelled])
  }
  assert.deepEqual(chatEvents, [{ type: 'fixture', marker: 'chat-only' }])
  assert.equal(chatEnded, true)
})

test('same-worker lazy native generation receives startup env despite overlapping chat overrides', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'radius-app-html-baseline-'))
  const script = join(root, 'worker.cjs')
  // Set known fake credentials before the actual Codex extension module initializes.
  await writeFile(script, `process.env.CODEX_HOME = '/fixture/baseline-home';
process.env.CODEX_API_KEY = 'fixture-baseline-key';
${await bundledWorker}`)
  const manager = new ExternalAgentHarnessProcessManager({ descriptor: descriptor(script) })
  t.after(async () => { await manager.shutdown(); await rm(root, { recursive: true, force: true }) })
  for (const run of [1, 2]) {
    const gate = chatGate(root, `chat-${run}`)
    let chatStarted = false
    let chatEnded = false
    const chat = manager.startTurn({
      requestId: `chat-${run}`, chatId: 'chat', cwd: root,
      request: chatRequest(root, `chat-${run}`),
      secrets: { env: { ...gate.environment, CODEX_HOME: '/fixture/chat-home', CODEX_API_KEY: 'fixture-chat-key' } },
    }, {
      emitEvent: () => { chatStarted = true },
      authFallback: () => assert.fail('Unexpected auth fallback'),
      end: (result) => { assert.equal(result.ok, true); chatEnded = true },
    })
    try {
      await Promise.race([chat, until(async () => chatStarted)])
      assert.equal(chatStarted, true)
      // Deliberately use the SAME manager/worker: the production adapter's separate
      // app worker cannot hide the lazy-import + applyScopedEnv race in this test.
      assert.deepEqual(await manager.generateAppHtml({
        runId: `app-${run}`, appId: 'brief', prompt: 'baseline', untrustedContext: '',
        scratchDirectory: root, usageBudget: { maxTotalTokens: 4000 }, signal: new AbortController().signal,
      }), { html: HTML, title: 'brief' })
      assert.equal(chatEnded, false)
    } finally {
      await gate.release()
      await chat
    }
  }
  const observations = (await readFile(join(root, 'baseline.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(observations, [1, 2].map(() => ({
    baselineHome: true, baselineCredential: true, liveChatHome: true, liveChatCredential: true, frozen: true,
    inputKeys: ['appId', 'prompt', 'runId', 'scratchDirectory', 'signal', 'untrustedContext', 'usageBudget'],
  })))
})

for (const mode of ['recording', 'replay'] as const) {
  test(`restricted app HTML bypasses chat ${mode}, cancellation and scoped env`, async (t) => {
    const f = await fixture(t)
    // Replay keeps its real recorded timeline; only the live recording fixture uses this gate.
    const gate = chatGate(f.root, 'same-id')
    const recordDir = join(f.root, 'recordings')
    const replayPath = join(f.root, 'chat-replay.jsonl')
    if (mode === 'replay') {
      await writeFile(replayPath, [
        { format: 'radius.chat-turn-recording', version: 1, recordedAt: '2026-11-20T00:00:00.000Z' },
        { at: 0, call: 'turn.start', extensionId: 'codex', provider: 'codex-bridge', modelId: 'fixture-model', userText: 'Fixture chat only' },
        { at: 0, call: 'emitEvent', modelId: 'fixture-model', event: { type: 'fixture', marker: 'replayed-chat' } },
        { at: 350, call: 'end', payload: { ok: true, reason: 'completed' } },
      ].map((entry) => JSON.stringify(entry)).join('\n') + '\n')
    }
    // Both actual workers see the evaluation settings. Keep the real interceptor;
    // only the native generation/chat boundaries are the hermetic fixtures above.
    await writeFile(f.script, `Object.assign(process.env, ${JSON.stringify({
      INSPECTOR_AGENT_HARNESS: '1', RADIUS_CHAT_TURN_RECORD_DIR: recordDir,
      RADIUS_CHAT_TURN_REPLAY: mode === 'replay' ? replayPath : '', RADIUS_CHAT_TURN_REPLAY_SPEED: '1',
    })});\n${await bundledWorker}`)

    assert.deepEqual(await f.extension.appHtml!.generate(f.input('before-chat')), { html: HTML, title: 'morning-brief' })
    await assert.rejects(readdir(recordDir), { code: 'ENOENT' })
    const controller = new AbortController()
    let cancelled: Promise<void> | undefined
    const chatEvents: unknown[] = []
    let chatEnded = false
    const chat = f.extension.turn.start({
      requestId: 'same-id', chatId: 'chat', cwd: f.root, request: chatRequest(f.root, 'same-id'),
      environment: { ...gate.environment, RADIUS_APP_HTML_TEST_MARKER: 'chat-only' },
      sink: {
        emitEvent: (event) => { chatEvents.push(event) },
        authFallback: () => assert.fail('Unexpected auth fallback'),
        end: (result) => { assert.equal(result.ok, true); chatEnded = true },
      },
    })
    try {
      await Promise.race([chat, until(async () => chatEvents.length > 0)])
      assert.equal(chatEvents.length, 1, 'Chat must start before app generation')
      cancelled = assert.rejects(f.extension.appHtml!.generate({
        ...f.input('same-id', 'block'), signal: controller.signal,
      }), { code: 'CANCELLED' })
      await until(async () => (await f.events()).some((event) => event.runId === 'same-id' && event.event === 'started'))
      controller.abort()
      await cancelled
      assert.equal(chatEnded, false, 'App cancellation must not end a live or replayed chat')
    } finally {
      controller.abort()
      await gate.release()
      await Promise.all([chat, cancelled])
    }
    assert.deepEqual(chatEvents, [{ type: 'fixture', marker: mode === 'replay' ? 'replayed-chat' : 'chat-only' }])
    assert.deepEqual((await f.events()).map(({ event, runId, envMarker }) => ({ event, runId, envMarker })), [
      { event: 'started', runId: 'before-chat', envMarker: null },
      { event: 'cleaned', runId: 'before-chat', envMarker: null },
      { event: 'started', runId: 'same-id', envMarker: null },
      { event: 'cleaned', runId: 'same-id', envMarker: null },
    ])
    if (mode === 'recording') {
      assert.deepEqual(await readdir(recordDir), ['chat.codex.jsonl'])
      const entries = (await readFile(join(recordDir, 'chat.codex.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
      assert.deepEqual(entries.slice(1).map((entry) => entry.call), ['turn.start', 'emitEvent', 'end'])
      assert.equal(entries[1].modelId, 'fixture-model')
      assert.equal(entries[1].userText, 'Fixture chat only')
    } else {
      await assert.rejects(readdir(recordDir), { code: 'ENOENT' })
    }
  })
}

test('worker exit rejects without replaying generation', async (t) => {
  const f = await fixture(t)
  await assert.rejects(f.extension.appHtml!.generate(f.input('run-1', 'crash')), { code: 'EFFECT_UNKNOWN' })
  assert.equal((await f.events()).filter((e) => e.event === 'started').length, 1)
  assert.deepEqual(f.processErrors, [], 'App worker failure must not mark the chat harness unavailable')
})

test('specific native budget unavailability survives manager/worker boundaries', async (t) => {
  const f = await fixture(t)
  await assert.rejects(f.extension.appHtml!.generate(f.input('run', 'budget-unavailable')), (error: unknown) => {
    assert.equal((error as { code: string }).code, 'CAPABILITY_UNAVAILABLE')
    assert.equal((error as { reason: string }).reason, 'NATIVE_USAGE_BUDGET_UNSUPPORTED')
    assert.match(String(error), /in-flight inference/)
    assert.doesNotMatch(String(error), /SECRET|auth\.json/)
    return true
  })
})

test('cancellation cannot turn unknown native cleanup into confirmed CANCELLED', async (t) => {
  const f = await fixture(t)
  const controller = new AbortController()
  const running = f.extension.appHtml!.generate({ ...f.input('unknown', 'unknown-cleanup'), signal: controller.signal })
  const rejected = assert.rejects(running, { code: 'EFFECT_UNKNOWN' })
  await until(async () => (await f.events()).some((event) => event.event === 'started'))
  controller.abort()
  await rejected
  await assert.rejects(f.extension.shutdownExternalProcess(), { code: 'EFFECT_UNKNOWN' })
})

test('dedicated app worker rejects interactive APIs and retains the app facet', async (t) => {
  const f = await fixture(t)
  const manager = new ExternalAgentHarnessProcessManager({ descriptor: descriptor(f.script), appHtmlOnly: true })
  t.after(() => manager.shutdown())
  await assert.rejects(manager.getSettingsStatus(), /reserved for restricted app generation/)
  assert.deepEqual(await manager.generateAppHtml(f.input()), { html: HTML, title: 'morning-brief' })
})

test('app worker launch and restart use the captured parent environment', async (t) => {
  const f = await fixture(t)
  const d = descriptor(f.script)
  assert.equal(d.manifest.activation?.type, 'external-process')
  if (d.manifest.activation?.type !== 'external-process') return
  d.manifest.activation.envAllowlist = ['RADIUS_APP_HTML_TEST_MARKER']
  const previous = process.env.RADIUS_APP_HTML_TEST_MARKER
  process.env.RADIUS_APP_HTML_TEST_MARKER = 'captured-parent'
  const manager = new ExternalAgentHarnessProcessManager({ descriptor: d, appHtmlOnly: true })
  t.after(() => manager.shutdown())
  try {
    process.env.RADIUS_APP_HTML_TEST_MARKER = 'later-interactive-value'
    await manager.generateAppHtml(f.input('one'))
    await assert.rejects(manager.generateAppHtml(f.input('crash', 'crash')), { code: 'EFFECT_UNKNOWN' })
    await manager.generateAppHtml(f.input('two'))
    assert.ok((await f.events()).every((event) => event.envMarker === 'captured-parent'))
  } finally {
    if (previous === undefined) delete process.env.RADIUS_APP_HTML_TEST_MARKER
    else process.env.RADIUS_APP_HTML_TEST_MARKER = previous
  }
})

test('forced app worker termination rejects active calls with an unknown outcome', async (t) => {
  const f = await fixture(t)
  const manager = new ExternalAgentHarnessProcessManager({ descriptor: descriptor(f.script), appHtmlOnly: true })
  t.after(() => manager.shutdown())
  const running = manager.generateAppHtml(f.input('killed', 'block'))
  const rejected = assert.rejects(running, { code: 'EFFECT_UNKNOWN' })
  await until(async () => (await f.events()).some((event) => event.event === 'started'))
  manager.kill()
  await rejected
  // Fixture's native finally still runs on parent-pipe close, even though the
  // host could not get its terminal acknowledgement and therefore reports unknown.
  await until(async () => (await f.events()).some((event) => event.event === 'cleaned'))
})

test('shutdown during app worker initialization prevents generation dispatch', async (t) => {
  const f = await fixture(t)
  const running = f.extension.appHtml!.generate(f.input())
  const rejected = assert.rejects(running, { code: 'CAPABILITY_UNAVAILABLE' })
  await f.extension.shutdownExternalProcess()
  await rejected
  assert.deepEqual(await f.events(), [])
})

function oldWorker(version?: number, identity = 'codex') {
  return `
    const readline = require('node:readline');
    const send = (id, result) => process.stdout.write(JSON.stringify({id, result}) + '\\n');
    readline.createInterface({input: process.stdin}).on('line', line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') send(m.id, {ok: true, extensionId: ${JSON.stringify(identity)}, provider: 'codex-bridge', protocolVersion: 1, capabilities: ${JSON.stringify(version === undefined ? {} : { appHtml: { version, usageBudget: 'required' } })}});
      else if (m.method === 'models/list') send(m.id, {provider: 'codex-bridge', models: []});
      else if (m.method === 'shutdown') {send(m.id, null); process.exit(0)}
      else throw new Error('Generation must not reach an unsupported worker: ' + m.method);
    });`
}

for (const version of [undefined, 0, 2]) {
  test(`unsupported appHtml negotiation (${String(version)}) leaves existing worker APIs usable`, async (t) => {
    const f = await fixture(t, oldWorker(version))
    await assert.rejects(f.extension.appHtml!.generate(f.input()), { code: 'CAPABILITY_UNAVAILABLE' })
    assert.equal((await f.extension.models!.fetch!())?.provider, 'codex-bridge')
  })
}

test('wrong worker identity cannot acknowledge appHtml v1', async (t) => {
  const f = await fixture(t, oldWorker(1, 'other'))
  await assert.rejects(f.extension.appHtml!.generate(f.input()), { code: 'CAPABILITY_UNAVAILABLE' })
})

test('legacy v1 without usage-budget negotiation cannot receive app input', async (t) => {
  const f = await fixture(t, oldWorker(1).replace(',"usageBudget":"required"', ''))
  await assert.rejects(f.extension.appHtml!.generate(f.input()), { code: 'CAPABILITY_UNAVAILABLE', reason: 'WORKER_PROTOCOL_UNSUPPORTED' })
})

test('legacy v1 without readiness negotiation cannot advertise authenticated generation', async t => {
  const f = await fixture(t, oldWorker(1))
  await assert.rejects(f.extension.appHtml!.check!({ maxTotalTokens: 4000 }), { code: 'CAPABILITY_UNAVAILABLE', reason: 'WORKER_PROTOCOL_UNSUPPORTED' })
  assert.deepEqual(await f.events(), [])
})

test('budget-only workers reject subscription readiness and generation before receiving prompts', async t => {
  const f = await fixture(t, oldWorker(1).replace('"usageBudget":"required"', '"usageBudget":"required","availabilityCheck":true'))
  await assert.rejects(f.extension.appHtml!.check!({ authentication: 'subscription' }), { reason: 'WORKER_PROTOCOL_UNSUPPORTED' })
  const { usageBudget, ...input } = f.input()
  assert.ok(usageBudget)
  await assert.rejects(f.extension.appHtml!.generate({ ...input, authentication: 'subscription' }), { reason: 'WORKER_PROTOCOL_UNSUPPORTED' })
  assert.deepEqual(await f.events(), [])
})

test('readiness RPC sends only budgets and sanitizes authentication failures', async t => {
  const source = oldWorker(1)
    .replace('"usageBudget":"required"', '"usageBudget":"required","availabilityCheck":true')
    .replace("else if (m.method === 'models/list')", `else if (m.method === 'app/html/check') {
      const keys = Object.keys(m.params).sort().join(',');
      if (keys !== 'maxCostUsd,maxTotalTokens') throw new Error('Unexpected authority in readiness');
      send(m.id, m.params.maxTotalTokens === 4000 ? {ok:true} : {ok:false,error:{code:'CAPABILITY_UNAVAILABLE',reason:'NATIVE_AUTH_REQUIRED',message:'SECRET /auth.json'}});
    } else if (m.method === 'models/list')`)
  const f = await fixture(t, source)
  await f.extension.appHtml!.check!({ maxTotalTokens: 4000, maxCostUsd: 1 })
  await assert.rejects(f.extension.appHtml!.check!({ maxTotalTokens: 4001, maxCostUsd: 1 }), error => {
    assert.equal((error as { reason: string }).reason, 'NATIVE_AUTH_REQUIRED')
    assert.doesNotMatch(String(error), /SECRET|auth.json/)
    return true
  })
  assert.deepEqual(await f.events(), [])
})

test('actual worker readiness failure never reaches generation or chat', async t => {
  const f = await fixture(t)
  // The native/credential boundary is deliberately unavailable in this fixture.
  await assert.rejects(f.extension.appHtml!.check!({ maxTotalTokens: 4000 }), { code: 'RUN_FAILED' })
  assert.deepEqual(await f.events(), [])
})

test('non-object worker protocol output cannot throw into the main process', async (t) => {
  const source = oldWorker(1).replace(
    "else if (m.method === 'models/list')",
    "else if (m.method === 'app/html/generate') process.stdout.write('null\\n'); else if (m.method === 'models/list')",
  )
  const f = await fixture(t, source)
  await assert.rejects(f.extension.appHtml!.generate(f.input()), { code: 'EFFECT_UNKNOWN' })
})

test('pre-cancelled app never initializes a worker; malformed input never reaches it', async (t) => {
  const f = await fixture(t, "throw new Error('Must not launch')")
  const controller = new AbortController(); controller.abort()
  await assert.rejects(f.extension.appHtml!.generate({ ...f.input(), signal: controller.signal }), { name: 'AbortError' })
  await assert.rejects(f.extension.appHtml!.generate({ ...f.input(), scratchDirectory: 'relative' }), { code: 'INVALID_REQUEST' })
  // Never discard an explicit legacy budget while projecting subscription input.
  await assert.rejects(f.extension.appHtml!.generate({ ...f.input(), authentication: 'subscription' }), { code: 'INVALID_REQUEST' })
  const { usageBudget: _budget, ...unbudgeted } = f.input()
  assert.ok(_budget)
  await assert.rejects(f.extension.appHtml!.generate(unbudgeted), { code: 'INVALID_REQUEST' })
})

test('Codex app facet is independent of chat permissions, env and event sinks', async () => {
  const calls: string[] = []
  const extension = createCodexRuntimeExtension({
    generateAppHtml: async (input) => { calls.push(`app:${input.runId}`); return { html: HTML } },
    startTurn: async (input) => { calls.push(`chat:${input.requestId}`); input.sink.end({ ok: true }) },
    abortTurn: () => { calls.push('abort-chat') }, steerTurn: () => {},
    getAuthStatus: async () => { throw new Error('Unexpected auth-status access') },
    saveApiKey: async () => {}, runLogin: async () => {}, openConfig: async () => {},
  }, undefined, { requireCapability: (capability) => { calls.push(capability) } })
  const env = JSON.stringify(process.env)
  const signal = new AbortController().signal
  await extension.appHtml!.generate({ runId: 'run', appId: 'app', prompt: 'prompt', untrustedContext: '', scratchDirectory: radius, usageBudget: { maxTotalTokens: 4000 }, signal })
  assert.deepEqual(calls, ['app:run'])
  assert.ok(JSON.stringify(process.env) === env, 'App generation changed the process environment')
})

test('Codex extensions without a generator do not expose the optional facet', () => {
  const extension = createCodexRuntimeExtension({
    startTurn: async () => {}, abortTurn: () => {}, steerTurn: () => {},
    getAuthStatus: async () => ({ connected: false, credentialSource: 'none', credentialType: 'none' }),
    saveApiKey: async () => {}, runLogin: async () => {}, openConfig: async () => {},
  })
  assert.equal(extension.appHtml, undefined)
})

test('app wire validators reject control fields, oversized inputs/outputs, and malformed results', () => {
  const params = { runId: 'run', appId: 'app', prompt: 'prompt', untrustedContext: '', scratchDirectory: radius, usageBudget: { maxTotalTokens: 4000 } }
  for (const forbidden of ['config', 'environment', 'sourceEnv', 'nativeContext', 'secretValues', 'signal', 'browserHarnessRpc', 'radiusProductSkillPaths']) {
    assert.throws(() => parseAppHtmlGenerateParams({ ...params, [forbidden]: {} }), { code: 'INVALID_REQUEST' })
  }
  assert.throws(() => parseAppHtmlGenerateParams({ ...params, prompt: '🙂'.repeat(70_000) }), { code: 'INVALID_REQUEST' })
  assert.throws(() => parseAppHtmlOutput({ html: '🙂'.repeat(530_000) }), { code: 'RUN_FAILED' })
  assert.throws(() => unwrapAppHtmlResult({ ok: true, output: { html: HTML, secret: 'secret' } }), { code: 'RUN_FAILED' })
  assert.throws(() => unwrapAppHtmlResult({ ok: false, error: { code: 'invented' } }), { code: 'RUN_FAILED' })
})
