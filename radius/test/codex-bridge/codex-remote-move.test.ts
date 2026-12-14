import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  CODEX_REMOTE_API_KEY_MESSAGE,
  codexRemoteOwnProviderMessage,
  prepareCodexAppServerNativeConfig,
  registerCodexBridgeNativeConfigHandlers,
  type CodexBridgeResolvedNativeConfig,
} from '../../src/main/lib/codex/native-config.ts'
import type { CodexAppServerClient } from '../../src/main/lib/codex/app-server-client.ts'
import { BrowserHarnessRpcServer } from '../../src/main/features/browser-harness/rpc/browser-harness-rpc-core.ts'
import {
  hostCommand,
  isCloudMacsAvailable,
  listRemoteHosts,
  type RemoteHost,
} from '../../src/main/lib/remote-macs/host.ts'
import { buildRemoteCodexCommand, GUEST_CODEX_EGRESS_PROXY_CJS } from '../../src/main/lib/codex/remote-spawn.ts'
import {
  resetWorkerCloudHostBridgeForTests,
  syncWorkerCloudHostBridge,
} from '../../src/main/lib/remote-macs/worker-cloud-bridge.ts'
import { CodexOtherMacsSignIn } from '../../src/main/lib/codex/other-macs-sign-in.ts'
import { CODEX_REMOTE_AUTH_MISSING_MESSAGE } from '../../src/main/lib/codex/remote-auth.ts'
import {
  carryCodexThread,
  createCodexWorkspaceTool,
  describeCodexPlace,
  otherMacsEnabled,
  resolveCodexMove,
  rolloutPathOnHost,
  type ResolveCodexMoveDependencies,
} from '../../src/main/lib/codex/remote-move.ts'
import { CodexBridgeThreadStore } from '../../src/main/lib/codex/thread-map.ts'
import { codexWorkspaceMoveRow } from '../../src/main/lib/codex/codex-canonical-events.ts'
import { openAgentChatDatabase } from '../../src/main/lib/chat/chat-sqlite.ts'

function scratch(t: test.TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'radius-codex-move-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('the Codex runner reads the Other Macs switch where Radius keeps it, and the environment wins', (t) => {
  const home = scratch(t)
  const env = (extra: Record<string, string> = {}) => ({ RADIUS_HOME: home, ...extra })
  // No config file yet: never turned on.
  assert.equal(otherMacsEnabled(env()), false)
  writeFileSync(join(home, 'config.toml'), 'version = 1\n\n[preferences]\nclaude_code_other_macs = true\n')
  assert.equal(otherMacsEnabled(env()), true)
  assert.equal(otherMacsEnabled(env({ RADIUS_CLAUDE_REMOTE_WORKSPACES: '0' })), false)
  writeFileSync(join(home, 'config.toml'), 'version = 1\n\n[preferences]\nclaude_code_other_macs = false\n')
  assert.equal(otherMacsEnabled(env()), false)
  assert.equal(otherMacsEnabled(env({ RADIUS_CLAUDE_REMOTE_WORKSPACES: '1' })), true)
  writeFileSync(join(home, 'config.toml'), 'this is = not [toml')
  assert.equal(otherMacsEnabled(env()), false)

  // `~` in RADIUS_HOME means the same folder here as it does where Settings writes the switch.
  const previousHome = process.env.HOME
  process.env.HOME = home
  t.after(() => { process.env.HOME = previousHome })
  mkdirSync(join(home, 'radius-dev'))
  writeFileSync(join(home, 'radius-dev', 'config.toml'), '[preferences]\nclaude_code_other_macs = true\n')
  assert.equal(otherMacsEnabled({ RADIUS_HOME: '~/radius-dev' }), true)
})

const mini: RemoteHost = { name: 'mini', target: 'mini', user: 'm6' }

function moveDependencies(overrides: Partial<ResolveCodexMoveDependencies> = {}): ResolveCodexMoveDependencies {
  return {
    env: { RADIUS_CLAUDE_REMOTE_WORKSPACES: '1' },
    findHost: (name) => (name === 'mini' ? mini : null),
    prepareHost: async () => ({ home: '/Users/dev', arch: 'arm64', installed: false }),
    pinnedPlan: () => ({
      plan: { agentId: 'codex', label: 'Codex', version: '0.171.0', executable: 'package/vendor/aarch64-apple-darwin/bin/codex', downloads: {} },
      pinned: { version: '0.171.0', executable: { arm64: 'a', x64: 'b' } },
    }),
    folderExists: async (_place, folder) => folder === '/Users/dev' || folder === '/Users/dev/app',
    foldersNear: async (_place, _folder, home) => ({ folder: home, names: ['app'] }),
    signedIn: async () => true,
    ...overrides,
  }
}

test('a move is checked before anything is stopped, and each refusal is a sentence the model can repeat', async () => {
  const signIn = { configMode: 'radius-chatgpt' as const, providerId: 'openai', providerLabel: 'openai' }
  const chatgpt = { localCwd: '/Users/me/app', signIn }
  const message = async (...args: Parameters<typeof resolveCodexMove>): Promise<string> => {
    const resolved = await resolveCodexMove(...args)
    return resolved.ok ? '' : resolved.message
  }
  // No folder named: that Mac's home folder, with the home it was found under for placing the history file.
  assert.deepEqual(await resolveCodexMove({ host: 'mini', cwd: null }, null, chatgpt, moveDependencies()), { ok: true, to: { host: 'mini', cwd: '/Users/dev' }, home: '/Users/dev' })
  assert.deepEqual(await resolveCodexMove({ host: 'mini', cwd: '~/app/' }, null, chatgpt, moveDependencies()), { ok: true, to: { host: 'mini', cwd: '/Users/dev/app' }, home: '/Users/dev' })

  assert.equal(
    await message({ host: 'mini', cwd: '/Users/me/app' }, null, chatgpt, moveDependencies()),
    'There is no folder /Users/me/app on mini. The home folder there is /Users/dev; it has these folders: app. Leave the path out to start in the home folder.',
  )
  assert.match(await message({ host: 'mini', cwd: 'app' }, null, chatgpt, moveDependencies()), /^"app" is not an absolute path\./)
  assert.match(await message({ host: 'studio', cwd: null }, null, chatgpt, moveDependencies()), /^"studio" is not one of this Mac's other Macs\./)
  assert.equal(
    await message({ host: 'mini', cwd: null }, null, chatgpt, moveDependencies({ env: { RADIUS_CLAUDE_REMOTE_WORKSPACES: '0' } })),
    'Working on other Macs is turned off. Tell the person they can turn it on in Radius Settings, AI, Other Macs.',
  )
  assert.equal(await message({ host: 'mini', cwd: null }, null, chatgpt, moveDependencies({ signedIn: async () => false })), CODEX_REMOTE_AUTH_MISSING_MESSAGE)
  // A chat on the person's own Codex setup goes too when that is on OpenAI's own models: it uses the sign-in for other Macs.
  assert.deepEqual(
    await resolveCodexMove({ host: 'mini', cwd: null }, null, { ...chatgpt, signIn: { ...signIn, configMode: 'user' } }, moveDependencies()),
    { ok: true, to: { host: 'mini', cwd: '/Users/dev' }, home: '/Users/dev' },
  )
  assert.equal(
    await message({ host: 'mini', cwd: null }, null, { ...chatgpt, signIn: { ...signIn, configMode: 'user' } }, moveDependencies({ signedIn: async () => false })),
    CODEX_REMOTE_AUTH_MISSING_MESSAGE,
  )
  // A saved API key, or a model provider of the person's own, has no sign-in that can be lent: said before the Mac is touched.
  let prepared = 0
  const refusals = [
    [{ ...signIn, configMode: 'radius-api-key' as const }, CODEX_REMOTE_API_KEY_MESSAGE],
    [{ configMode: 'user' as const, providerId: 'azure-openai', providerLabel: 'Azure OpenAI' }, codexRemoteOwnProviderMessage('Azure OpenAI')],
  ] as const
  for (const [refusedSignIn, expected] of refusals) {
    assert.equal(
      await message({ host: 'mini', cwd: null }, null, { ...chatgpt, signIn: refusedSignIn }, moveDependencies({ prepareHost: async () => { prepared += 1; return { home: '/Users/dev', arch: 'arm64', installed: false } } })),
      expected,
    )
  }
  assert.equal(prepared, 0)
  assert.match(
    await message({ host: 'mini', cwd: null }, null, chatgpt, moveDependencies({ prepareHost: async () => { throw new Error('Could not get mini ready for Codex 0.171.0: Connection refused') } })),
    /Connection refused/,
  )

  // Already there, with or without a folder named; and home is where it is when it never left.
  const onMini = { host: 'mini', cwd: '/Users/dev/app' }
  assert.equal(await message({ host: 'mini', cwd: null }, onMini, chatgpt, moveDependencies()), 'This session is already on mini:/Users/dev/app.')
  assert.equal(await message({ host: 'mini', cwd: '/Users/dev/app' }, onMini, chatgpt, moveDependencies()), 'This session is already on mini:/Users/dev/app.')
  assert.equal(await message(null, null, chatgpt, moveDependencies()), 'This session is already on this Mac:/Users/me/app.')
  // Coming home needs neither the switch nor a sign-in.
  assert.deepEqual(
    await resolveCodexMove(null, onMini, chatgpt, moveDependencies({ env: { RADIUS_CLAUDE_REMOTE_WORKSPACES: '0' }, signedIn: async () => false })),
    { ok: true, to: null },
  )
  assert.equal(describeCodexPlace(null, '/Users/me/app'), 'this Mac:/Users/me/app')
})

test('the tool names the Macs and their accounts, and hands the model\'s request on as asked', async () => {
  const asked: unknown[] = []
  const tool = createCodexWorkspaceTool({
    hosts: [mini, { name: 'studio', target: 'studio' }],
    requestMove: async (to, toolCallId) => {
      asked.push({ to, toolCallId })
      return to ? { ok: true, message: 'scheduled' } : { ok: false, message: 'already here' }
    },
  })
  assert.equal(tool.name, 'switch_workspace')
  assert.match(tool.description, /Machines: "local" \(the Mac Radius runs on\), "mini" \(account m6\), "studio"\./)
  // Codex keeps a thread's tools as they were made, so the description does not say where the session is.
  assert.doesNotMatch(tool.description, /This session is now on/)
  assert.deepEqual((tool.parameters as { required?: string[] }).required, ['machine'])

  const run = async (input: unknown) => tool.execute('call-1', tool.prepareArguments(input))
  assert.deepEqual(await run({ machine: ' mini ' }), { content: [{ type: 'text', text: 'scheduled' }], isError: false })
  assert.deepEqual(await run({ machine: 'mini', path: '~/app' }), { content: [{ type: 'text', text: 'scheduled' }], isError: false })
  assert.deepEqual(await run({ machine: 'local', path: '/ignored' }), { content: [{ type: 'text', text: 'already here' }], isError: true })
  assert.deepEqual(await run({}), { content: [{ type: 'text', text: 'Name the machine to move to.' }], isError: true })
  assert.deepEqual(asked, [
    { to: { host: 'mini', cwd: null }, toolCallId: 'call-1' },
    { to: { host: 'mini', cwd: '~/app' }, toolCallId: 'call-1' },
    { to: null, toolCallId: 'call-1' },
  ])
})

test('a thread\'s history file keeps its place by date under Radius\'s Codex home on the other Mac', async () => {
  assert.equal(
    rolloutPathOnHost('/Users/dev', '/Users/me/.radius/agents/codex/chatgpt/sessions/2026/11/21/rollout-a.jsonl'),
    '/Users/dev/.radius/remote-codex/home/sessions/2026/11/21/rollout-a.jsonl',
  )
  // From one other Mac to another, the same place again.
  assert.equal(
    rolloutPathOnHost('/Users/studio', '/Users/dev/.radius/remote-codex/home/sessions/2026/11/21/rollout-a.jsonl'),
    '/Users/studio/.radius/remote-codex/home/sessions/2026/11/21/rollout-a.jsonl',
  )
  assert.equal(rolloutPathOnHost('/Users/dev', '/odd/place/rollout-a.jsonl'), '/Users/dev/.radius/remote-codex/home/sessions/rollout-a.jsonl')

  const copies: unknown[] = []
  await carryCodexThread({ place: null, rolloutPath: '/here/r.jsonl' }, { place: mini, rolloutPath: '/there/r.jsonl' }, async (from, to, what) => { copies.push({ from, to, what }) })
  assert.deepEqual(copies, [{ from: { place: null, path: '/here/r.jsonl' }, to: { place: mini, path: '/there/r.jsonl' }, what: 'the conversation' }])
})

test('where a thread runs is kept with the thread, with the history files a move needs', (t) => {
  const root = scratch(t)
  const store = new CodexBridgeThreadStore(openAgentChatDatabase({ dbPath: join(root, 'chat.sqlite') }))
  assert.equal(store.getLocation('c1'), null)
  const away = { host: 'mini', cwd: '/Users/dev', rolloutPath: '/Users/dev/.radius/remote-codex/home/sessions/r.jsonl', homeRolloutPath: '/Users/me/.codex/sessions/r.jsonl' }
  store.setLocation('c1', away)
  assert.deepEqual(store.getLocation('c1'), away)
  store.setLocation('c1', { ...away, cwd: '/Users/dev/app', homeRolloutPath: null })
  assert.deepEqual(store.getLocation('c1'), { ...away, cwd: '/Users/dev/app', homeRolloutPath: null })
  assert.equal(store.getLocation('c2'), null)
  store.setLocation('c1', null)
  assert.equal(store.getLocation('c1'), null)
})

test('the move row is live while the thread is on its way, then says where it went or why it did not go', () => {
  const args = { machine: 'mini' }
  const moving = codexWorkspaceMoveRow('call-1', args, { state: 'moving' })
  assert.deepEqual([moving.kind, moving.status, moving.payload?.toolId, moving.payload?.toolName, moving.payload?.args], ['tool.started', 'running', 'call-1', 'switch_workspace', args])
  const moved = codexWorkspaceMoveRow('call-1', args, { state: 'moved', text: 'From here\nTo there\nTook 1.0 s' })
  assert.deepEqual([moved.kind, moved.status, moved.payload?.result], ['tool.completed', 'completed', { success: { text: 'From here\nTo there\nTook 1.0 s', move: { state: 'moved' } } }])
  const failed = codexWorkspaceMoveRow('call-1', args, { state: 'failed', text: 'disk full' })
  assert.deepEqual([failed.kind, failed.status, failed.payload?.result], ['tool.completed', 'failed', { error: { message: 'disk full' } }])
})

test('the Codex sign-in for other Macs is Codex\'s own sign-in in a home kept for it', async (t) => {
  const radiusHome = scratch(t)
  const env = { HOME: radiusHome, RADIUS_HOME: radiusHome, PATH: '/usr/bin:/bin' }
  const authPath = join(radiusHome, 'agents/codex/other-macs/auth.json')
  const writeAuth = (auth: unknown): void => {
    mkdirSync(join(radiusHome, 'agents/codex/other-macs'), { recursive: true })
    writeFileSync(authPath, JSON.stringify(auth))
  }
  let release: () => void = () => {}
  let logouts = 0
  const signIn = new CodexOtherMacsSignIn({
    env,
    login: (signal) => new Promise<void>((resolve, reject) => {
      release = () => { writeAuth({ auth_mode: 'chatgpt', tokens: { refresh_token: 'r', access_token: 'a' } }); resolve() }
      signal.addEventListener('abort', () => reject(new Error('Codex login canceled.')))
    }),
    logout: async () => { logouts += 1 },
  })
  assert.deepEqual(await signIn.status(), { state: 'signed-out' })

  const first = signIn.signIn()
  assert.deepEqual(await signIn.status(), { state: 'signing-in' })
  assert.deepEqual(await signIn.signIn(), { ok: false, message: 'A sign-in is already under way.' })
  release()
  assert.deepEqual(await first, { ok: true })
  assert.deepEqual(await signIn.status(), { state: 'signed-in' })

  // Signing out goes through Codex, and the file is gone afterwards whatever Codex did with it.
  await signIn.signOut()
  assert.equal(logouts, 1)
  assert.deepEqual(await signIn.status(), { state: 'signed-out' })
  assert.throws(() => readFileSync(authPath))

  // A canceled sign-in is told apart from a failed one, and an API key in that home is not a sign-in to lend.
  const canceled = signIn.signIn()
  signIn.cancel()
  assert.deepEqual(await canceled, { ok: false, canceled: true })
  writeAuth({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-x' })
  assert.deepEqual(await signIn.status(), { state: 'signed-out' })
  const failing = new CodexOtherMacsSignIn({ env, login: async () => { throw new Error('Codex login timed out.') } })
  assert.deepEqual(await failing.signIn(), { ok: false, message: 'Codex login timed out.' })
})

// --- the whole move, against a stand-in Mac -------------------------------------

import { createHash } from 'node:crypto'
import { chmodSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'

import { abortCodexBridgeRun, runCodexBridgeChat } from '../../src/main/lib/codex/codex-bridge-runner.ts'
import { codexVendorTriple } from '../../src/main/lib/codex/binary.ts'
import { getCodexBridgeThreadStore } from '../../src/main/lib/codex/thread-map.ts'

type RunOptions = Parameters<typeof runCodexBridgeChat>[0]

/**
 * A Codex that speaks just enough of the app-server protocol: it keeps a
 * history file per thread, asks Radius to move when told to, and says where
 * it is running once it has been moved. Every request it gets is logged with
 * the Codex home it ran in.
 */
function fakeCodexSource(logPath: string, lentToken: string): string {
  return `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')
const home = process.env.CODEX_HOME
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
const log = (entry) => fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ home, cwd: process.cwd(), ...entry }) + '\\n')
const rolloutFor = (id) => path.join(home, 'sessions', '2026', '11', '21', 'rollout-' + id + '.jsonl')
const pending = new Map()
let rollout = null
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id !== undefined && !message.method) {
    const done = pending.get(message.id); pending.delete(message.id); if (done) done(message.result)
    return
  }
  if (message.id === undefined) return
  const { id, method, params } = message
  log({ method, params: method === 'turn/start' ? { text: params.input.map((item) => item.text).join(' ') } : params })
  if (method === 'getAuthStatus') return send({ id, result: { authMethod: 'chatgpt', authToken: ${JSON.stringify(lentToken)}, requiresOpenaiAuth: true } })
  if (method === 'account/login/start') return send({ id, result: { type: params.type } })
  if (method === 'thread/start') {
    rollout = rolloutFor('thread-1')
    fs.mkdirSync(path.dirname(rollout), { recursive: true })
    fs.writeFileSync(rollout, JSON.stringify({ started: home }) + '\\n')
    return send({ id, result: { thread: { id: 'thread-1', path: rollout }, model: 'gpt-test' } })
  }
  if (method === 'thread/resume') {
    rollout = params.path || rolloutFor(params.threadId)
    if (!fs.existsSync(rollout)) return send({ id, error: { code: -32000, message: 'no rollout found at ' + rollout } })
    if (fs.existsSync(path.join(process.env.HOME, 'refuse-resume'))) return send({ id, error: { code: -32000, message: 'the thread cannot be opened here' } })
    return send({ id, result: { thread: { id: params.threadId, path: rollout }, model: 'gpt-test' } })
  }
  if (method === 'turn/start') {
    const text = params.input.map((item) => item.text).join(' ')
    const turn = { threadId: params.threadId, turnId: 'turn-' + Date.now() }
    send({ id, result: { turn: { id: turn.turnId } } })
    fs.appendFileSync(rollout, JSON.stringify({ turnAt: home, text }) + '\\n')
    const finish = (reply) => {
      send({ method: 'item/completed', params: { ...turn, item: { id: 'msg-' + Date.now(), type: 'agentMessage', text: reply } } })
      send({ method: 'turn/completed', params: { ...turn, turn: { id: turn.turnId, status: 'completed' } } })
    }
    if (text.includes('[Radius]')) return finish('arrived: ' + process.cwd())
    const machine = text.includes('come home') ? 'local' : 'mini'
    const call = { id: 'call-' + machine, type: 'dynamicToolCall', tool: 'switch_workspace', arguments: { machine } }
    send({ method: 'item/started', params: { ...turn, item: { ...call, status: 'inProgress' } } })
    pending.set(77, (result) => {
      send({ method: 'item/completed', params: { ...turn, item: { ...call, status: result.success ? 'completed' : 'failed', contentItems: result.contentItems } } })
      finish('moving')
    })
    return send({ id: 77, method: 'item/tool/call', params: { ...turn, callId: call.id, tool: call.tool, arguments: call.arguments } })
  }
  send({ id, result: {} })
})
`
}

type Sent = { ends: Array<{ ok: boolean; reason?: string; message?: string }>; events: Array<{ kind: string; status?: string; payload?: Record<string, any> }> }

/**
 * This Mac with a stand-in Codex, and another Mac behind a stand-in ssh with
 * the same Codex pinned in Radius's runtime folder. `sshPrelude` is shell run
 * by the stand-in ssh before each remote command line (in `$last`).
 */
function twoMacs(t: test.TestContext, options: { sshPrelude?: string } = {}) {
  const root = scratch(t)
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const triple = codexVendorTriple('darwin', arch) ?? ''
  const executablePath = `package/vendor/${triple}/bin/codex`
  const logPath = join(root, 'codex-requests.jsonl')
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  const lentToken = `${part({ alg: 'none' })}.${part({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1', chatgpt_plan_type: 'pro' } })}.sig`
  const source = fakeCodexSource(logPath, lentToken)

  // This Mac: the bundled Codex, and a runtime manifest that pins the stand-in so the other Mac's copy checks out.
  const resources = join(root, 'resources')
  const bundled = join(resources, 'codex', `darwin-${arch}`, 'vendor', triple, 'bin', 'codex')
  mkdirSync(dirname(bundled), { recursive: true })
  writeFileSync(bundled, source, { mode: 0o755 })
  const integrity = `sha512-${createHash('sha512').update(source).digest('base64')}`
  mkdirSync(join(resources, 'agent-runtimes'), { recursive: true })
  writeFileSync(join(resources, 'agent-runtimes', 'manifest.yaml'), [
    'schemaVersion: 1', '', 'agents:', '  codex:', '    source: npm', '    package: "@openai/codex"', '    version: "9.9.9"', '    outputResource: codex', '    platforms:',
    `      darwin-${arch}:`, `        package: "@openai/codex-darwin-${arch}"`, `        vendorTriple: ${triple}`, '        binaryPath: bin/codex',
    '        download:',
    // Never fetched: the runtime is already on the stand-in Mac. The manifest only accepts the npm registry.
    `          url: https://registry.npmjs.org/@openai/codex/-/codex-9.9.9-darwin-${arch}.tgz`,
    '          integrity: sha512-AAAA',
    `          executablePath: ${executablePath}`, '          fileIntegrities:', `            ${executablePath}: ${integrity}`, '',
  ].join('\n'))

  // The other Mac: its own home folder behind a stand-in ssh, with the pinned Codex in Radius's runtime folder.
  const remoteHome = join(root, 'remote-home')
  const remoteRuntime = join(remoteHome, '.radius/agent-runtimes/codex/9.9.9', `darwin-${arch}`, executablePath)
  mkdirSync(dirname(remoteRuntime), { recursive: true })
  writeFileSync(remoteRuntime, source, { mode: 0o755 })
  const ssh = join(root, 'fake-ssh')
  writeFileSync(ssh, `#!/bin/sh\nfor last; do :; done\n${options.sshPrelude ?? ''}\nHOME=${JSON.stringify(remoteHome)} exec /bin/sh -c "$last"\n`)
  chmodSync(ssh, 0o755)

  const radiusHome = join(root, 'radius-home')
  const names = ['RADIUS_SSH', 'RADIUS_HOME', 'RADIUS_CLAUDE_REMOTE_HOSTS', 'RADIUS_CLAUDE_REMOTE_WORKSPACES', 'BROWSER_SHELL_RADIUS_CODEX_HOME'] as const
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]))
  Object.assign(process.env, { RADIUS_SSH: ssh, RADIUS_HOME: radiusHome, RADIUS_CLAUDE_REMOTE_HOSTS: 'mini=mini', RADIUS_CLAUDE_REMOTE_WORKSPACES: '1' })
  delete process.env.BROWSER_SHELL_RADIUS_CODEX_HOME
  const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resources })
  t.after(() => {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name]
      else process.env[name] = previous[name]
    }
    if (resourcesDescriptor) Object.defineProperty(process, 'resourcesPath', resourcesDescriptor)
    else delete (process as { resourcesPath?: string }).resourcesPath
  })

  const project = join(root, 'project')
  mkdirSync(project)
  const conversationId = `conversation-move-${Date.now()}-${Math.random().toString(36).slice(2)}`
  let lastRequestId = ''
  const send = async (text: string): Promise<Sent> => {
    const requestId = `request-${Math.random().toString(36).slice(2)}`
    lastRequestId = requestId
    const ends: Sent['ends'] = []
    const events: Sent['events'] = []
    await runCodexBridgeChat({
      requestId, chatId: 'chat-move', cwd: project,
      request: {
        requestId, conversationId, sessionId: 'chat-move',
        context: {
          identity: { browserTabId: 1, conversationId, sessionId: 'chat-move', scopeId: 'scope-move', projectPath: project, persistenceRootPath: join(project, '.persist') },
          runtime: { provider: 'codex-bridge', model: 'codex-bridge/configured', credentialSource: 'codex-chatgpt', intelligenceLevel: 'medium', speed: 'standard', agentExecutionMode: 'project', chatMode: 'agent', permissionMode: 'auto-approve' },
          openBrowserTabs: [],
        },
        request: { scopeId: 'scope-move', messages: [{ id: `user-${requestId}`, role: 'user', parts: [{ type: 'text', text }] }] },
      },
      sink: {
        emitCanonicalEvents: (batch: Sent['events']) => { events.push(...batch) },
        end: (payload: { ok: boolean; reason?: string; message?: string }) => { ends.push({ ok: payload.ok, reason: payload.reason, message: payload.message }) },
      },
    } as unknown as RunOptions)
    return { ends, events }
  }
  const requests = (): Array<{ home: string; cwd: string; method: string; params: any }> => (existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [])
  const moveRows = (events: Sent['events']) => events.filter((event) => event.payload?.toolName === 'switch_workspace')
  return {
    root, project, remoteHome, radiusHome, conversationId, lentToken, send, requests, moveRows,
    lastRequestId: () => lastRequestId,
    remoteCodexHome: join(remoteHome, '.radius/remote-codex/home'),
    localCodexHome: join(radiusHome, 'agents/codex/chatgpt'),
  }
}

test('a Codex chat asked to move goes to the other Mac and carries on in the same turn, then comes home the same way', { skip: process.platform !== 'darwin' }, async (t) => {
  const { project, remoteHome, radiusHome, conversationId, lentToken, send, requests, remoteCodexHome, localCodexHome } = twoMacs(t)
  const moveRows = (events: Sent['events']) => events
    .filter((event) => event.payload?.toolName === 'switch_workspace')
    .map((event) => [event.kind, event.status])

  // --- there ---
  const there = await send('please move to the mac mini')
  assert.deepEqual(there.ends, [{ ok: true, reason: undefined, message: undefined }], 'one turn, ended once, after the session carried on there')
  // One row for the move: the call and its answer, then live again while the thread travels, then where it went.
  assert.deepEqual(moveRows(there.events), [['tool.started', 'running'], ['tool.completed', 'completed'], ['tool.started', 'running'], ['tool.completed', 'completed']])
  const rows = there.events.filter((event) => event.payload?.toolName === 'switch_workspace')
  assert.equal(new Set(rows.map((event) => event.payload?.toolId)).size, 1)
  assert.match(rows[1].payload?.result?.success?.output ?? '', /^The move to mini:.*remote-home is scheduled\./)
  assert.equal(rows[3].payload?.result?.success?.move?.state, 'moved')
  assert.match(rows[3].payload?.result?.success?.text ?? '', new RegExp(`^From this Mac:${project}\\nTo mini:${remoteHome}\\nTook \\d+\\.\\d s$`))
  // It went on in that Mac's home folder, in the same turn.
  assert.ok(there.events.some((event) => event.kind === 'message.completed' && event.payload?.text === `arrived: ${remoteHome}`))

  const remoteRollout = join(remoteCodexHome, 'sessions/2026/11/21/rollout-thread-1.jsonl')
  const localRollout = join(localCodexHome, 'sessions/2026/11/21/rollout-thread-1.jsonl')
  const log = requests()
  const onRemote = log.filter((entry) => entry.home === remoteCodexHome)
  // Signed in there with the token lent from the home kept for other Macs; nothing of it is stored there.
  assert.deepEqual(onRemote.find((entry) => entry.method === 'account/login/start')?.params, { type: 'chatgptAuthTokens', accessToken: lentToken, chatgptAccountId: 'acct-1', chatgptPlanType: 'pro' })
  assert.ok(log.some((entry) => entry.method === 'getAuthStatus' && entry.home === join(radiusHome, 'agents/codex/other-macs')))
  assert.equal(existsSync(join(remoteCodexHome, 'auth.json')), false)
  // Resumed there from the copied history file, in the folder it moved to, and told where it is.
  const resumed = onRemote.find((entry) => entry.method === 'thread/resume')
  assert.equal(resumed?.params.threadId, 'thread-1')
  assert.equal(resumed?.params.path, remoteRollout)
  assert.equal(resumed?.params.cwd, remoteHome)
  assert.equal(onRemote.find((entry) => entry.method === 'turn/start')?.cwd, remoteHome)
  assert.match(onRemote.find((entry) => entry.method === 'turn/start')?.params.text ?? '', /^\[Radius\] This session now runs on mini:/)
  assert.deepEqual(getCodexBridgeThreadStore().getLocation(conversationId), { host: 'mini', cwd: remoteHome, rolloutPath: remoteRollout, homeRolloutPath: localRollout })

  // --- and back, from a later message ---
  const back = await send('now come home')
  assert.deepEqual(back.ends, [{ ok: true, reason: undefined, message: undefined }])
  assert.deepEqual(moveRows(back.events), [['tool.started', 'running'], ['tool.completed', 'completed'], ['tool.started', 'running'], ['tool.completed', 'completed']])
  assert.ok(back.events.some((event) => event.kind === 'message.completed' && event.payload?.text === `arrived: ${project}`))
  assert.equal(getCodexBridgeThreadStore().getLocation(conversationId), null)
  // The history written on the other Mac came back to the file the thread has here.
  const history = readFileSync(localRollout, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.ok(history.some((entry) => entry.turnAt === remoteCodexHome && entry.text === 'now come home'))
  assert.equal(history.at(-1)?.turnAt, localCodexHome)
  // The message after the move started on the other Mac, resumed from its file there.
  const later = requests().filter((entry) => entry.method === 'thread/resume')
  assert.deepEqual(later.map((entry) => [entry.home, entry.params.path ?? null]), [
    [remoteCodexHome, remoteRollout],
    [remoteCodexHome, remoteRollout],
    [localCodexHome, null],
  ])
})

test('a thread that Codex never gets at the destination stays where it was, and its move row says why', { skip: process.platform !== 'darwin' }, async (t) => {
  const macs = twoMacs(t)
  // The other Mac is reachable and takes the copy, but its Codex cannot open the thread.
  writeFileSync(join(macs.remoteHome, 'refuse-resume'), '')
  const sent = await macs.send('please move to the mac mini')
  assert.equal(sent.ends.length, 1)
  assert.equal(sent.ends[0].ok, false)
  assert.equal(sent.ends[0].reason, 'error')
  // The row does not stay on "Moving": it ends as a move that did not happen, with the reason.
  const rows = macs.moveRows(sent.events)
  assert.deepEqual(rows.map((event) => [event.kind, event.status]), [['tool.started', 'running'], ['tool.completed', 'completed'], ['tool.started', 'running'], ['tool.completed', 'failed']])
  assert.match(rows[3].payload?.result?.error?.message ?? '', /^Could not move the Codex session to mini:.*remote-home\. .*the thread cannot be opened here.* This session is still on this Mac:/s)
  // The copy where it came from is still the whole conversation: the next message runs here.
  assert.equal(getCodexBridgeThreadStore().getLocation(macs.conversationId), null)
  const after = await macs.send('come home')
  assert.equal(macs.requests().filter((entry) => entry.method === 'thread/resume').at(-1)?.home, macs.localCodexHome)
  assert.match(after.ends[0].message ?? '', /already on this Mac|^$/)
})

test('Stop pressed while the conversation is being copied ends the turn there, and Codex is not started on the other Mac', { skip: process.platform !== 'darwin' }, async (t) => {
  // The copy to the other Mac takes a while.
  const macs = twoMacs(t, { sshPrelude: 'case "$last" in *radius-copy-*) sleep 1 ;; esac' })
  const sending = macs.send('please move to the mac mini')
  // Wait until the model's own step has ended and the copy is under way, then stop.
  for (let waited = 0; waited < 6_000 && !macs.requests().some((entry) => entry.method === 'turn/start'); waited += 25) await new Promise((resolve) => setTimeout(resolve, 25))
  await new Promise((resolve) => setTimeout(resolve, 600))
  abortCodexBridgeRun(macs.lastRequestId())
  const sent = await sending
  assert.deepEqual(sent.ends, [{ ok: false, reason: 'aborted', message: undefined }])
  const rows = macs.moveRows(sent.events)
  assert.deepEqual([rows.at(-1)?.kind, rows.at(-1)?.status], ['tool.completed', 'failed'])
  assert.match(rows.at(-1)?.payload?.result?.error?.message ?? '', /^The move to mini:.* was stopped\. This session is still on this Mac:/)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(macs.requests().some((entry) => entry.home === macs.remoteCodexHome), false, 'no Codex ran on the other Mac')
  assert.equal(getCodexBridgeThreadStore().getLocation(macs.conversationId), null)
})

test('Codex switch_workspace spins up a Cloud Mac on demand and skips local Codex sign-in lending', async () => {
  const calls: Array<{ createNew?: boolean; vmId?: string }> = []
  const cloudHost: RemoteHost = {
    name: 'Cloud Mac (ef56)',
    target: 'cloud:vm_11223344556677889900aabb',
    cloudVmId: 'vm_11223344556677889900aabb',
    cloudVmState: 'running',
  }
  const deps = moveDependencies({
    findHost: () => null,
    cloudMacsEnabled: () => true,
    ensureCloudHost: async (options = {}) => {
      calls.push({ createNew: options.createNew, vmId: options.vmId })
      return cloudHost
    },
    prepareHost: async () => ({ home: '/Users/xnu', arch: 'arm64', installed: false }),
    folderExists: async (_place, folder) => folder === '/Users/xnu',
    signedIn: async () => false,
  })
  const apiKeyContext = {
    localCwd: '/Users/me/app',
    signIn: { configMode: 'radius-api-key' as const, providerId: 'openai', providerLabel: 'openai' },
  }
  const resolved = await resolveCodexMove({ host: 'Cloud Mac', cwd: null }, null, apiKeyContext, deps)
  assert.deepEqual(resolved, { ok: true, to: { host: 'Cloud Mac (ef56)', cwd: '/Users/xnu' }, home: '/Users/xnu' })
  assert.deepEqual(calls, [{ createNew: false, vmId: undefined }])

  const fresh = await resolveCodexMove({ host: 'New Cloud Mac', cwd: null }, null, apiKeyContext, deps)
  assert.deepEqual(fresh, { ok: true, to: { host: 'Cloud Mac (ef56)', cwd: '/Users/xnu' }, home: '/Users/xnu' })
  assert.deepEqual(calls[1], { createNew: true, vmId: undefined })
})

test('Codex Cloud Mac startup and token-refresh handlers skip local keychain sign-in lending', async () => {
  const requests: string[] = []
  const registeredMethods: string[] = []
  const fakeClient = {
    request: async (method: string) => { requests.push(method); return {} },
    onServerRequest: (method: string) => { registeredMethods.push(method) },
  } as unknown as CodexAppServerClient
  const apiKeyNativeConfig = {
    configMode: 'radius-api-key',
    providerId: 'openai',
    providerLabel: 'openai',
    credentialSource: 'api-key',
    homePath: '/tmp/codex',
    configPath: '/tmp/codex/config.toml',
    env: {},
  } as unknown as CodexBridgeResolvedNativeConfig
  const pinned = { version: '0.171.0', executable: { arm64: 'a', x64: 'b' } }
  const cloudRemote = {
    host: {
      name: 'Cloud Mac (ef56)',
      target: 'cloud:vm_11223344556677889900aabb',
      cloudVmId: 'vm_11223344556677889900aabb',
    },
    cwd: '/Users/xnu',
    pinned,
  }
  let lendCalls = 0
  registerCodexBridgeNativeConfigHandlers(fakeClient, apiKeyNativeConfig, cloudRemote, {
    lend: async () => { lendCalls += 1; return null },
  })
  assert.deepEqual(registeredMethods, [])
  const prepared = await prepareCodexAppServerNativeConfig(fakeClient, apiKeyNativeConfig, cloudRemote, {
    lend: async () => { lendCalls += 1; return null },
  })
  assert.deepEqual(prepared, { ok: true })
  assert.equal(lendCalls, 0)
  assert.deepEqual(requests, [])

  // SSH remote hosts still register refresh and enforce sign-in lending.
  const sshRemote = { host: mini, cwd: '/Users/dev', pinned }
  registerCodexBridgeNativeConfigHandlers(fakeClient, apiKeyNativeConfig, sshRemote)
  assert.deepEqual(registeredMethods, ['account/chatgptAuthTokens/refresh'])
  const sshPrepared = await prepareCodexAppServerNativeConfig(fakeClient, apiKeyNativeConfig, sshRemote)
  assert.equal(sshPrepared.ok, false)
})

test('worker-side Cloud Mac RPC bridge exposes Cloud Macs and ensureCloudHost across processes', async (t) => {
  const provisioned: RemoteHost = {
    name: 'Cloud Mac (99aa)',
    target: 'cloud:vm_00112233445566778899aabb',
    cloudVmId: 'vm_00112233445566778899aabb',
    cloudVmState: 'running',
  }
  const stdioBridge = {
    socketPath: '/tmp/fake-cloud.sock',
    tokenPath: '/tmp/fake-cloud.tok',
    launcherPath: '/tmp/fake-cloud-launcher.sh',
  }
  const rpcCalls: Array<{ method: string; input: unknown }> = []
  const rpcServer = new BrowserHarnessRpcServer(async (payload) => {
    const input = payload.params && typeof payload.params === 'object' && 'input' in payload.params
      ? (payload.params as { input?: unknown }).input
      : payload.params
    rpcCalls.push({ method: String(payload.method), input })
    if (payload.method === 'cloud_mac.snapshot') {
      return { enabled: true, hosts: [], stdioBridge }
    }
    if (payload.method === 'cloud_mac.ensure') {
      return { host: provisioned, hosts: [provisioned], stdioBridge }
    }
    return { ok: true }
  })
  const endpoint = await rpcServer.ensureStarted()
  t.after(async () => {
    resetWorkerCloudHostBridgeForTests()
    await rpcServer.close()
  })

  await syncWorkerCloudHostBridge(endpoint)
  assert.equal(isCloudMacsAvailable(), true)
  const resolved = await resolveCodexMove(
    { host: 'Cloud Mac', cwd: null },
    null,
    { localCwd: '/Users/me/app', signIn: { configMode: 'radius-api-key', providerId: 'openai', providerLabel: 'openai' } },
    {
      env: { RADIUS_CLAUDE_REMOTE_WORKSPACES: '1' },
      prepareHost: async () => ({ home: '/Users/xnu', arch: 'arm64', installed: false }),
      pinnedPlan: moveDependencies().pinnedPlan,
      folderExists: async (_place, folder) => folder === '/Users/xnu',
      signedIn: async () => false,
    },
  )
  assert.deepEqual(resolved, { ok: true, to: { host: 'Cloud Mac (99aa)', cwd: '/Users/xnu' }, home: '/Users/xnu' })
  assert.ok(listRemoteHosts().some((h) => h.cloudVmId === provisioned.cloudVmId))
  assert.deepEqual(hostCommand(provisioned, 'echo hi'), {
    program: stdioBridge.launcherPath,
    args: [stdioBridge.socketPath, stdioBridge.tokenPath, provisioned.cloudVmId, 'echo hi'],
  })
  const cloudCodexCmd = buildRemoteCodexCommand({
    host: provisioned,
    cwd: '/Users/xnu',
    pinned: { version: '0.171.0', executable: { arm64: 'a', x64: 'b' } },
  }, ['app-server', '--stdio'])
  assert.equal(cloudCodexCmd.program, stdioBridge.launcherPath)
  assert.match(cloudCodexCmd.args[3] ?? '', /model_provider="radius-cloud"/)
  assert.match(cloudCodexCmd.args[3] ?? '', /base_url=\\"http:\/\/127\.0\.0\.1:\$\{proxy_port\}\\"/)
  assert.match(GUEST_CODEX_EGRESS_PROXY_CJS, /RADIUS_VM_TOKENS_FILE/)
  assert.match(GUEST_CODEX_EGRESS_PROXY_CJS, /timingSafeEqual/)

  const sshCodexCmd = buildRemoteCodexCommand({
    host: mini,
    cwd: '/Users/dev',
    pinned: { version: '0.171.0', executable: { arm64: 'a', x64: 'b' } },
  }, ['app-server', '--stdio'])
  assert.doesNotMatch(sshCodexCmd.args.join(' '), /radius-cloud/)
  assert.deepEqual(rpcCalls.map((c) => c.method), ['cloud_mac.snapshot', 'cloud_mac.ensure'])
})


