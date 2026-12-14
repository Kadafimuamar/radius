import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { CodexAppServerClient } from '../../src/main/lib/codex/app-server-client.ts'
import { buildRemoteCodexCommand, CODEX_REMOTE_HOME, type CodexRemoteSpawn } from '../../src/main/lib/codex/remote-spawn.ts'
import { lendCodexSignIn, chatgptAccountOfToken } from '../../src/main/lib/codex/remote-auth.ts'
import {
  CODEX_REMOTE_API_KEY_MESSAGE,
  codexConfiguredDefaultsForOtherMac,
  codexRemoteOwnProviderMessage,
  codexRemoteSignInProblem,
  prepareCodexAppServerNativeConfig,
  registerCodexBridgeNativeConfigHandlers,
  type CodexBridgeResolvedNativeConfig,
} from '../../src/main/lib/codex/native-config.ts'
import { CODEX_REMOTE_AUTH_MISSING_MESSAGE } from '../../src/main/lib/codex/remote-auth.ts'
import { prepareCodexRemote } from '../../src/main/lib/codex/remote-runtime.ts'
import { getCodexBridgeThreadStore } from '../../src/main/lib/codex/thread-map.ts'
import { abortCodexBridgeRun, codexThreadLocationAtStart, runCodexBridgeChat } from '../../src/main/lib/codex/codex-bridge-runner.ts'
import { ensureRemoteProjectFolder, remoteProjectLabel, remoteProjectOf, remoteProjectPath, remoteProjectsRoot } from '../../src/main/lib/remote-macs/remote-project.ts'
import { listFoldersOnHost } from '../../src/main/lib/remote-macs/destination.ts'
import { FolderBrowser } from '../../src/main/lib/remote-macs/folder-browser.ts'
import { FOLDERS_IN_LIMIT, foldersIn, type RemoteHost } from '../../src/main/lib/remote-macs/host.ts'

const skip = process.platform !== 'darwin'
const pinned: CodexRemoteSpawn['pinned'] = {
  version: '0.171.0',
  executable: { arm64: 'package/vendor/aarch64-apple-darwin/bin/codex', x64: 'package/vendor/x86_64-apple-darwin/bin/codex' },
}

/**
 * A stand-in "other Mac": ssh is replaced by a script that runs the remote
 * command line on this Mac with HOME pointing at a separate folder. Its Codex
 * is a small program that answers `initialize` with where and how it runs.
 */
function otherMac(t: test.TestContext, options: { runtime?: boolean } = {}): { host: RemoteHost; home: string; work: string; ran: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'radius-remote-codex-')))
  const home = join(root, 'remote-home')
  const work = join(home, 'work')
  const ran = join(root, 'codex-ran')
  mkdirSync(work, { recursive: true })
  const ssh = join(root, 'fake-ssh')
  writeFileSync(ssh, `#!/bin/sh\nfor last; do :; done\nHOME=${JSON.stringify(home)} exec /bin/sh -c "$last"\n`)
  chmodSync(ssh, 0o755)
  if (options.runtime !== false) {
    const executable = join(home, '.radius/agent-runtimes/codex', pinned.version, `darwin-${process.arch}`, pinned.executable[process.arch as 'arm64' | 'x64'])
    mkdirSync(dirname(executable), { recursive: true })
    const program = join(root, 'fake-codex.mjs')
    writeFileSync(program, [
      "import { createInterface } from 'node:readline'",
      "import { writeFileSync } from 'node:fs'",
      `writeFileSync(${JSON.stringify(ran)}, 'ran')`,
      "createInterface({ input: process.stdin }).on('line', (line) => {",
      '  const message = JSON.parse(line)',
      "  if (message.method === 'initialize') process.stdout.write(JSON.stringify({ id: message.id, result: { codexHome: process.env.CODEX_HOME, cwd: process.cwd(), argv: process.argv.slice(2) } }) + '\\n')",
      '})',
    ].join('\n'))
    writeFileSync(executable, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${JSON.stringify(process.execPath)} ${JSON.stringify(program)} "$@"\n`)
    chmodSync(executable, 0o755)
  }
  const previous = process.env.RADIUS_SSH
  process.env.RADIUS_SSH = ssh
  t.after(() => {
    if (previous === undefined) delete process.env.RADIUS_SSH
    else process.env.RADIUS_SSH = previous
    rmSync(root, { recursive: true, force: true })
  })
  return { host: { name: 'mini', target: 'mini' }, home, work, ran }
}

function remoteClient(t: test.TestContext, remote: CodexRemoteSpawn): CodexAppServerClient {
  const client = new CodexAppServerClient({ remote })
  client.on('error', () => {})
  t.after(() => client.close())
  return client
}

test('Codex starts on the other Mac from the pinned runtime, in a home of its own and the folder asked for', { skip }, async (t) => {
  const { host, home, work } = otherMac(t)
  const client = remoteClient(t, { host, cwd: work, pinned })
  const started = await client.initialize() as { codexHome: string; cwd: string; argv: string[] }
  assert.equal(started.codexHome, join(home, CODEX_REMOTE_HOME))
  assert.equal(started.cwd, work)
  assert.deepEqual(started.argv.slice(0, 2), ['app-server', '--stdio'])
  // The person's own ~/.codex there is not what it uses, and its home is private to them.
  assert.equal(statSync(join(home, CODEX_REMOTE_HOME)).mode & 0o777, 0o700)
  assert.equal(existsSync(join(home, '.codex')), false)
})

test('a different Mac at the same address is sent nothing, and the reason reaches the caller', { skip }, async (t) => {
  const { host, work, ran } = otherMac(t)
  const client = remoteClient(t, { host: { ...host, machineId: `m_${'0'.repeat(32)}` }, cwd: work, pinned })
  await assert.rejects(() => client.initialize(), /Codex could not start on mini: radius: a different Mac now answers here/)
  assert.equal(existsSync(ran), false, 'Codex was not started there')
})

test('a missing folder or runtime on the other Mac is said in words', { skip }, async (t) => {
  const there = otherMac(t)
  await assert.rejects(
    () => remoteClient(t, { host: there.host, cwd: join(there.home, 'nope'), pinned }).initialize(),
    /Codex could not start on mini: radius-remote-codex: no such folder on this Mac: .*nope/,
  )
  const bare = otherMac(t, { runtime: false })
  await assert.rejects(
    () => remoteClient(t, { host: bare.host, cwd: bare.work, pinned }).initialize(),
    /Codex could not start on mini: radius-remote-codex: Radius's Codex 0\.171\.0 is not installed on this Mac/,
  )
})

test('what becomes part of a command line on the other Mac is held to plain path characters', () => {
  const host: RemoteHost = { name: 'mini', target: 'mini' }
  assert.throws(() => buildRemoteCodexCommand({ host, cwd: 'work', pinned }, []), /not an absolute path/)
  assert.throws(() => buildRemoteCodexCommand({ host, cwd: '/w', pinned: { ...pinned, version: '1; rm -rf ~' } }, []), /not a runtime version/)
  assert.throws(
    () => buildRemoteCodexCommand({ host, cwd: '/w', pinned: { ...pinned, executable: { ...pinned.executable, arm64: '../../bin/sh' } } }, []),
    /not a path inside a runtime/,
  )
  // A folder name with a quote in it travels as one argument.
  const command = buildRemoteCodexCommand({ host, cwd: "/Users/dev/it's here", pinned }, ['app-server'])
  assert.match(command.args.at(-1) ?? '', /'\/Users\/dev\/it'\\''s here'/)
})

function token(claims: Record<string, unknown>): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'none' })}.${part(claims)}.signature`
}

test('the sign-in lent to another Mac is the current access token of the one kept here, with its account', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'radius-codex-lend-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const requests: Array<{ method: string; params: unknown; home: string | undefined }> = []
  const lent = token({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1', chatgpt_plan_type: 'pro' } })
  const clientFor = (status: unknown) => (options: { env?: NodeJS.ProcessEnv }) => ({
    initialize: async () => ({}),
    request: async <T>(method: string, params?: unknown) => {
      requests.push({ method, params, home: options.env?.CODEX_HOME })
      return status as T
    },
    close: () => {},
  })
  const env = { HOME: root, RADIUS_HOME: join(root, '.radius'), PATH: '/usr/bin:/bin' }
  assert.deepEqual(
    await lendCodexSignIn({ env, clientFactory: clientFor({ authMethod: 'chatgpt', authToken: lent }) }),
    { accessToken: lent, chatgptAccountId: 'acct-1', chatgptPlanType: 'pro' },
  )
  // Asked of the home kept for other Macs, with a renewal when one is due; the chats' own sign-ins are not touched.
  assert.deepEqual(requests, [{
    method: 'getAuthStatus',
    params: { includeToken: true, refreshToken: true },
    home: join(root, '.radius/agents/codex/other-macs'),
  }])
  // Nobody has signed in, an API key is not a ChatGPT sign-in, and a token that names no account cannot be lent.
  assert.equal(await lendCodexSignIn({ env, clientFactory: clientFor({ authMethod: null, authToken: null }) }), null)
  assert.equal(await lendCodexSignIn({ env, clientFactory: clientFor({ authMethod: 'apikey', authToken: 'sk-x' }) }), null)
  assert.equal(await lendCodexSignIn({ env, clientFactory: clientFor({ authMethod: 'chatgpt', authToken: token({}) }) }), null)
  assert.equal(chatgptAccountOfToken('not-a-token'), null)
})

test('a turn on another Mac signs Codex in there with the lent token, and renews it when asked', async () => {
  const host: RemoteHost = { name: 'mini', target: 'mini' }
  const remote: CodexRemoteSpawn = { host, cwd: '/Users/dev', pinned }
  const lent = { accessToken: 'token-1', chatgptAccountId: 'acct-1', chatgptPlanType: 'pro' }
  const fakeClient = () => {
    const requests: Array<{ method: string; params: unknown }> = []
    const handlers = new Map<string, (params: unknown) => unknown>()
    const client = {
      request: async (method: string, params: unknown) => { requests.push({ method, params }); return {} },
      onServerRequest: (method: string, handler: (params: unknown) => unknown) => { handlers.set(method, handler) },
    } as unknown as CodexAppServerClient
    return { client, requests, handlers }
  }
  const chatgpt = { configMode: 'radius-chatgpt' } as CodexBridgeResolvedNativeConfig

  const there = fakeClient()
  registerCodexBridgeNativeConfigHandlers(there.client, chatgpt, remote, { lend: async () => ({ ...lent, accessToken: 'token-2' }) })
  assert.deepEqual(await prepareCodexAppServerNativeConfig(there.client, chatgpt, remote, { lend: async () => lent }), { ok: true })
  assert.deepEqual(there.requests, [{ method: 'account/login/start', params: { type: 'chatgptAuthTokens', ...lent } }])
  // Codex there found its token refused: it gets the current one from here.
  assert.deepEqual(
    await there.handlers.get('account/chatgptAuthTokens/refresh')?.({ reason: 'unauthorized' }),
    { ...lent, accessToken: 'token-2' },
  )

  // Nobody signed in for other Macs: the turn is told how to fix that, and nothing is sent.
  const signedOut = fakeClient()
  assert.deepEqual(
    await prepareCodexAppServerNativeConfig(signedOut.client, chatgpt, remote, { lend: async () => null }),
    { ok: false, message: CODEX_REMOTE_AUTH_MISSING_MESSAGE },
  )
  assert.deepEqual(signedOut.requests, [])

  // A chat on the person's own Codex setup, on OpenAI's own models, is lent the same sign-in.
  const own = fakeClient()
  const ownSetup = { configMode: 'user', providerId: 'openai', providerLabel: 'openai' } as CodexBridgeResolvedNativeConfig
  assert.deepEqual(await prepareCodexAppServerNativeConfig(own.client, ownSetup, remote, { lend: async () => lent }), { ok: true })
  assert.deepEqual(own.requests, [{ method: 'account/login/start', params: { type: 'chatgptAuthTokens', ...lent } }])

  // A saved API key, or a model provider of the person's own, has no sign-in that can be lent.
  const refusals = [
    [{ configMode: 'radius-api-key', providerId: 'openai', providerLabel: 'openai' }, CODEX_REMOTE_API_KEY_MESSAGE],
    [{ configMode: 'user', providerId: 'azure-openai', providerLabel: 'Azure OpenAI' }, codexRemoteOwnProviderMessage('Azure OpenAI')],
  ] as const
  for (const [nativeConfig, message] of refusals) {
    const other = fakeClient()
    assert.deepEqual(
      await prepareCodexAppServerNativeConfig(other.client, nativeConfig as CodexBridgeResolvedNativeConfig, remote, { lend: async () => lent }),
      { ok: false, message },
    )
    assert.deepEqual(other.requests, [])
  }

  // An address of its own under the built-in name is some other service: not ours to sign in to.
  assert.equal(
    codexRemoteSignInProblem({ configMode: 'user', providerId: 'openai', providerLabel: 'Proxy', providerBaseUrl: 'https://proxy.example/v1' }),
    codexRemoteOwnProviderMessage('Proxy'),
  )
  // What the person's config.toml names goes along only for a chat on their own setup.
  const named = { configuredModel: 'gpt-6-sol', configuredReasoningEffort: 'high' }
  assert.deepEqual(codexConfiguredDefaultsForOtherMac({ configMode: 'user', ...named }), { model: 'gpt-6-sol', reasoningEffort: 'high' })
  assert.deepEqual(codexConfiguredDefaultsForOtherMac({ configMode: 'user', configuredModel: 'gpt-6-sol' }), { model: 'gpt-6-sol' })
  assert.equal(codexConfiguredDefaultsForOtherMac({ configMode: 'user', configuredReasoningEffort: 'high' }), undefined)
  assert.equal(codexConfiguredDefaultsForOtherMac({ configMode: 'radius-chatgpt', ...named }), undefined)

  // On this Mac nothing changes: no sign-in is sent and no handler is added.
  const here = fakeClient()
  registerCodexBridgeNativeConfigHandlers(here.client, chatgpt)
  assert.deepEqual(await prepareCodexAppServerNativeConfig(here.client, chatgpt), { ok: true })
  assert.deepEqual(here.requests, [])
  assert.equal(here.handlers.size, 0)
})

test('where a Codex turn runs is a Mac that was added and a folder there', async () => {
  const host: RemoteHost = { name: 'mini', target: 'mini', machineId: `m_${'a'.repeat(32)}` }
  const prepared: Array<{ host: string; agentId: string; label: string; version: string }> = []
  const dependencies = {
    findHost: (name: string) => (name === 'mini' ? host : null),
    prepareHost: async (at: RemoteHost, plan: { agentId: string; label: string; version: string }) => {
      prepared.push({ host: at.name, agentId: plan.agentId, label: plan.label, version: plan.version })
      return { home: '/Users/dev', arch: 'arm64', installed: false }
    },
    pinnedPlan: () => ({ plan: { agentId: 'codex', label: 'Codex', version: pinned.version, executable: pinned.executable.arm64, downloads: {} }, pinned }),
  }
  assert.deepEqual(await prepareCodexRemote({ host: 'mini', cwd: '/Users/dev/app' }, dependencies), { host, cwd: '/Users/dev/app', pinned })
  assert.deepEqual(prepared, [{ host: 'mini', agentId: 'codex', label: 'Codex', version: '0.171.0' }])
  await assert.rejects(
    () => prepareCodexRemote({ host: 'studio', cwd: '/x' }, dependencies),
    /"studio" is not one of this Mac's other Macs\. Add it with: radius machine add <ssh-target>/,
  )
})

type RunOptions = Parameters<typeof runCodexBridgeChat>[0]

function chatRequest(root: string, id: string): RunOptions['request'] {
  return {
    requestId: `request-${id}`,
    conversationId: `conversation-${id}-${Date.now()}`,
    sessionId: `chat-${id}`,
    context: {
      identity: { browserTabId: 1, conversationId: `conversation-${id}`, sessionId: `chat-${id}`, scopeId: `scope-${id}`, projectPath: root, persistenceRootPath: join(root, 'persist') },
      runtime: { provider: 'codex-bridge', model: 'codex-bridge/gpt-5.5', intelligenceLevel: 'medium', speed: 'standard', agentExecutionMode: 'project', chatMode: 'agent', permissionMode: 'ask' },
      openBrowserTabs: [],
    },
    request: { scopeId: `scope-${id}`, messages: [{ id: `user-${id}`, role: 'user', parts: [{ type: 'text', text: 'hello' }] }] },
  } as unknown as RunOptions['request']
}

/** A turn that is to run on a Mac reached through `ssh` (a script here), and what its sink was told. */
function remoteTurn(t: test.TestContext, id: string, sshScript: string): { run: () => Promise<void>; ends: Array<{ ok: boolean; reason?: string; message?: string }>; requestId: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'radius-remote-codex-turn-')))
  const ssh = join(root, 'fake-ssh')
  writeFileSync(ssh, sshScript)
  chmodSync(ssh, 0o755)
  const previous = { ssh: process.env.RADIUS_SSH, hosts: process.env.RADIUS_CLAUDE_REMOTE_HOSTS, home: process.env.RADIUS_HOME }
  process.env.RADIUS_SSH = ssh
  process.env.RADIUS_HOME = join(root, 'radius-home')
  process.env.RADIUS_CLAUDE_REMOTE_HOSTS = 'slowmac=slowmac'
  t.after(() => {
    for (const [name, value] of [['RADIUS_SSH', previous.ssh], ['RADIUS_CLAUDE_REMOTE_HOSTS', previous.hosts], ['RADIUS_HOME', previous.home]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  const request = chatRequest(root, id)
  // The conversation moved to that Mac in an earlier turn.
  getCodexBridgeThreadStore().setLocation(request.conversationId, { host: 'slowmac', cwd: '/Users/dev/app', rolloutPath: '/Users/dev/.radius/remote-codex/home/sessions/r.jsonl', homeRolloutPath: null })
  const ends: Array<{ ok: boolean; reason?: string; message?: string }> = []
  const run = (): Promise<void> => runCodexBridgeChat({
    requestId: request.requestId,
    chatId: request.sessionId,
    cwd: root,
    request,
    sink: {
      emitCanonicalEvents: () => {},
      end: (payload: { ok: boolean; reason?: string; message?: string }) => { ends.push({ ok: payload.ok, reason: payload.reason, message: payload.message }) },
    },
  } as unknown as RunOptions)
  return { run, ends, requestId: request.requestId }
}

test('a Mac that cannot be got ready ends the turn with the reason, before anything is started', { skip }, async (t) => {
  const turn = remoteTurn(t, 'unreachable', '#!/bin/sh\necho "ssh: connect to host slowmac port 22: Connection refused" >&2\nexit 255\n')
  await turn.run()
  assert.equal(turn.ends.length, 1)
  assert.equal(turn.ends[0].ok, false)
  assert.equal(turn.ends[0].reason, 'error')
  assert.match(turn.ends[0].message ?? '', /Could not get slowmac ready for Codex .*Connection refused/s)
})

test('Stop pressed while the other Mac is being got ready ends the turn as stopped, and Codex is not started', { skip }, async (t) => {
  // The check of the Mac takes a while and then succeeds without the runtime being there: were the
  // turn to go on, it would start Codex. It must not.
  const started = join(tmpdir(), `radius-remote-codex-started-${process.pid}-${Date.now()}`)
  t.after(() => rmSync(started, { force: true }))
  const turn = remoteTurn(t, 'stopped', [
    '#!/bin/sh',
    'for last; do :; done',
    `case "$last" in *radius-remote-codex*) : > ${JSON.stringify(started)}; exit 1 ;; esac`,
    'sleep 1',
    'echo "home=/Users/dev"; echo "arch=arm64"; echo "runtime=present"',
    '',
  ].join('\n'))
  const running = turn.run()
  await new Promise((resolve) => setTimeout(resolve, 300))
  abortCodexBridgeRun(turn.requestId)
  await running
  assert.deepEqual(turn.ends, [{ ok: false, reason: 'aborted', message: undefined }])
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(existsSync(started), false, 'nothing was started on the other Mac after the stop')
})

test('a launcher that never says it is ready is given up on, with what it did say', { skip }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'radius-remote-codex-stall-')))
  const ssh = join(root, 'fake-ssh')
  // Connects, says something, then hangs before the launcher reports that it may be written to.
  writeFileSync(ssh, '#!/bin/sh\necho "loading a very slow profile" >&2\nexec sleep 30\n')
  chmodSync(ssh, 0o755)
  const previous = process.env.RADIUS_SSH
  process.env.RADIUS_SSH = ssh
  t.after(() => {
    if (previous === undefined) delete process.env.RADIUS_SSH
    else process.env.RADIUS_SSH = previous
    rmSync(root, { recursive: true, force: true })
  })
  const client = new CodexAppServerClient({ remote: { host: { name: 'mini', target: 'mini' }, cwd: '/Users/dev', pinned }, remoteReadyTimeoutMs: 300 })
  client.on('error', () => {})
  t.after(() => client.close())
  const startedAt = Date.now()
  await assert.rejects(() => client.initialize(), /Codex could not start on mini: it did not answer in time \(loading a very slow profile\)\./)
  assert.ok(Date.now() - startedAt < 5_000, 'the wait has its own deadline')
})

test('a project on another Mac is a folder of Radius\'s own here, and names the Mac and the folder there', (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'radius-remote-project-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { RADIUS_HOME: join(home, 'radius-home') }
  const project = { host: 'mini', cwd: '/Users/dev/code/app' }

  const folder = ensureRemoteProjectFolder(project, env)
  assert.equal(folder, join(remoteProjectsRoot(env), 'mini', 'Users', 'dev', 'code', 'app'))
  assert.equal(existsSync(folder), true)
  assert.equal(ensureRemoteProjectFolder(project, env), folder, 'adding the same project again finds the same folder')
  assert.deepEqual(remoteProjectOf(folder, env), project)
  assert.deepEqual(remoteProjectOf(`${folder}/`, env), project)
  assert.equal(remoteProjectLabel(project), 'app (mini)')
  // That Mac's home folder, and the top of its disk.
  assert.deepEqual(remoteProjectOf(remoteProjectPath({ host: 'mini', cwd: '/Users/dev' }, env), env), { host: 'mini', cwd: '/Users/dev' })
  assert.deepEqual(remoteProjectOf(remoteProjectPath({ host: 'mini', cwd: '/' }, env), env), { host: 'mini', cwd: '/' })
  assert.equal(remoteProjectLabel({ host: 'mini', cwd: '/' }), '/ (mini)')

  // Every other folder is a folder on this Mac.
  for (const path of [home, remoteProjectsRoot(env), join(home, 'radius-home'), '/Users/me/app', '', null, undefined, 'relative/path']) {
    assert.equal(remoteProjectOf(path, env), null, String(path))
  }
  // A name or a path that would reach outside the folder kept for these is refused.
  assert.throws(() => remoteProjectPath({ host: '../elsewhere', cwd: '/Users/dev' }, env), /cannot be used as the name of a Mac/)
  assert.throws(() => remoteProjectPath({ host: 'mini', cwd: '/Users/dev/../../etc' }, env), /not an absolute path/)
  assert.throws(() => remoteProjectPath({ host: 'mini', cwd: 'app' }, env), /not an absolute path/)
})

test('a chat in a project on another Mac starts its thread there, once', (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'radius-remote-project-thread-')))
  const previous = process.env.RADIUS_HOME
  process.env.RADIUS_HOME = join(home, 'radius-home')
  t.after(() => {
    if (previous === undefined) delete process.env.RADIUS_HOME
    else process.env.RADIUS_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  const store = getCodexBridgeThreadStore()
  const folder = ensureRemoteProjectFolder({ host: 'mini', cwd: '/Users/dev/app' })
  const id = (name: string): string => `remote-project-${name}-${process.pid}-${Date.now()}`

  // No thread yet: that Mac and folder, and no history file to resume from.
  const fresh = id('fresh')
  const started = { host: 'mini', cwd: '/Users/dev/app', rolloutPath: '', homeRolloutPath: null }
  assert.deepEqual(codexThreadLocationAtStart(fresh, folder), started)
  assert.deepEqual(store.getLocation(fresh), started, 'recorded, so a turn that failed before Codex started is tried there again')
  // Codex there named the thread's history file: later turns resume from it.
  store.setLocation(fresh, { ...started, rolloutPath: '/Users/dev/.radius/remote-codex/home/sessions/r.jsonl' })
  store.setCodexThreadId(fresh, 'thread-fresh')
  assert.equal(codexThreadLocationAtStart(fresh, folder)?.rolloutPath, '/Users/dev/.radius/remote-codex/home/sessions/r.jsonl')

  // A thread that came home stays home: the project does not send it back.
  const home_ = id('home')
  store.setCodexThreadId(home_, 'thread-home')
  assert.equal(codexThreadLocationAtStart(home_, folder), null)
  assert.equal(store.getLocation(home_), null)

  // A chat in a folder on this Mac is not touched.
  const local = id('local')
  assert.equal(codexThreadLocationAtStart(local, home), null)
  assert.equal(store.getLocation(local), null)
})

test('the folders on another Mac are listed for choosing one: as they are really named, hidden ones left out', { skip }, async (t) => {
  const { host, home, work } = otherMac(t, { runtime: false })
  for (const name of ['app2', 'app10', 'Zed', '.hidden']) mkdirSync(join(home, name))
  mkdirSync(join(work, 'my app'))
  writeFileSync(join(home, 'notes.txt'), '')
  symlinkSync(work, join(home, 'link'))

  // Nothing asked for is the home folder there. Files and hidden folders are not listed; names sort as a person reads them.
  assert.deepEqual(await listFoldersOnHost(host, ''), { ok: true, path: home, names: ['app2', 'app10', 'link', 'work', 'Zed'] })
  assert.deepEqual(await listFoldersOnHost(host, '~'), { ok: true, path: home, names: ['app2', 'app10', 'link', 'work', 'Zed'] })
  assert.deepEqual(await listFoldersOnHost(host, ' ~/work '), { ok: true, path: work, names: ['my app'] })
  assert.deepEqual(await listFoldersOnHost(host, join(work, 'my app')), { ok: true, path: join(work, 'my app'), names: [] })
  // A link is answered with the folder it leads to, so the folder above what is shown is the one its path reads as.
  assert.deepEqual(await listFoldersOnHost(host, '~/link'), { ok: true, path: work, names: ['my app'] })
  assert.deepEqual(await listFoldersOnHost(host, '~/link/..'), { ok: true, path: home, names: ['app2', 'app10', 'link', 'work', 'Zed'] })

  assert.deepEqual(await listFoldersOnHost(host, '~/nope'), { ok: false, message: 'There is no folder ~/nope on mini that can be opened.' })
  assert.deepEqual(await listFoldersOnHost(host, '~/notes.txt'), { ok: false, message: 'There is no folder ~/notes.txt on mini that can be opened.' })
  // A folder may be called anything: what the answer is marked with, a name with a line break in it.
  const odd = join(home, 'odd')
  for (const name of ['radius-folders-in', 'two\nlines', ' spaced ', 'plain']) mkdirSync(join(odd, name), { recursive: true })
  assert.deepEqual(await listFoldersOnHost(host, odd), { ok: true, path: odd, names: [' spaced ', 'plain', 'radius-folders-in', 'two\nlines'] })
  assert.deepEqual(await listFoldersOnHost(host, join(odd, 'two\nlines')), { ok: true, path: join(odd, 'two\nlines'), names: [] })
  assert.deepEqual(await listFoldersOnHost(host, join(odd, 'radius-folders-in')), { ok: true, path: join(odd, 'radius-folders-in'), names: [] })

  // No more than the limit is read out of a folder with more in it: the other Mac stops there, it is not cut down here.
  const crowded = join(home, 'crowded')
  mkdirSync(crowded)
  for (let index = 0; index < FOLDERS_IN_LIMIT + 25; index += 1) mkdirSync(join(crowded, `f${String(index).padStart(5, '0')}`))
  const many = await foldersIn(host, crowded)
  assert.equal(many?.names.length, FOLDERS_IN_LIMIT)
  assert.deepEqual([many?.names[0], many?.names.at(-1)], ['f00000', `f${String(FOLDERS_IN_LIMIT - 1).padStart(5, '0')}`])

  // A path that starts nowhere is not guessed at, and that Mac is not asked.
  let asked = 0
  const counted = { foldersIn: async () => { asked += 1; return null } }
  assert.deepEqual(await listFoldersOnHost(host, 'code/app', counted), { ok: false, message: 'Write the whole path of "code/app" on mini, starting with / or ~.' })
  assert.equal(asked, 0)
})

test('walking the folders of another Mac uses one connection kept open, and answers each step as the one-shot reading does', { skip }, async (t) => {
  const { host, home, work } = otherMac(t, { runtime: false })
  for (const name of ['app2', 'app10', '.hidden']) mkdirSync(join(home, name))
  mkdirSync(join(work, 'two\nlines'))
  mkdirSync(join(work, 'radius-folders'))
  symlinkSync(work, join(home, 'link'))
  // The stand-in ssh says each time it is run: one run however many folders are read.
  const runs = join(home, '..', 'ssh-runs')
  const ssh = process.env.RADIUS_SSH as string
  writeFileSync(ssh, readFileSync(ssh, 'utf8').replace('#!/bin/sh\n', `#!/bin/sh\necho run >> ${JSON.stringify(runs)}\n`))

  const browser = new FolderBrowser(host)
  t.after(() => browser.close())
  assert.deepEqual(await browser.list(''), { folder: home, names: ['app2', 'app10', 'link', 'work'] })
  assert.deepEqual(await browser.list('~'), { folder: home, names: ['app2', 'app10', 'link', 'work'] })
  // Names may hold anything, the reader's own marker and a line break included; a link is answered as the folder it leads to.
  assert.deepEqual(await browser.list('~/link'), { folder: work, names: ['radius-folders', 'two\nlines'] })
  assert.deepEqual(await browser.list(join(work, 'two\nlines')), { folder: join(work, 'two\nlines'), names: [] })
  assert.deepEqual(await browser.list('~/link/..'), { folder: home, names: ['app2', 'app10', 'link', 'work'] })
  assert.equal(await browser.list('~/nope'), null)
  // Asked for at once, answered in the order asked.
  assert.deepEqual((await Promise.all([browser.list('~/work'), browser.list('~/nope'), browser.list('~/app2')])).map((listed) => listed?.folder ?? null), [work, null, join(home, 'app2')])
  assert.equal(readFileSync(runs, 'utf8').trim().split('\n').length, 1, 'one ssh connection for every folder that was read')
  // The same answers as the lister that connects each time.
  assert.deepEqual(await listFoldersOnHost(host, '~/link', { foldersIn: (_place, folder) => browser.list(folder) }), await listFoldersOnHost(host, '~/link'))

  // Closed: whoever asks now is told so, and nothing is left running.
  browser.close()
  await assert.rejects(browser.list(''), /the card is closed/u)
})

test('a Mac that cannot be reached, or that stops answering, is said and not waited on forever', { skip }, async (t) => {
  const { host } = otherMac(t, { runtime: false })
  const ssh = process.env.RADIUS_SSH as string
  const working = readFileSync(ssh, 'utf8')
  // Refused before anything runs there.
  writeFileSync(ssh, '#!/bin/sh\necho "ssh: connect to host mini port 22: Connection refused" >&2\nexit 255\n')
  const refused = new FolderBrowser(host)
  t.after(() => refused.close())
  await assert.rejects(refused.list(''), /Could not read the folders on mini: ssh: connect to host mini port 22: Connection refused/u)
  // The next question tries again: it is reachable now.
  writeFileSync(ssh, working)
  assert.ok((await refused.list(''))?.folder.startsWith('/'))

  // Connected, and then silent: given up on, and the question after it starts over.
  writeFileSync(ssh, '#!/bin/sh\nexec sleep 30\n')
  const silent = new FolderBrowser(host, { timeoutMs: 300 })
  t.after(() => silent.close())
  await assert.rejects(silent.list(''), /did not answer in time/u)
  writeFileSync(ssh, working)
  assert.ok((await silent.list(''))?.folder.startsWith('/'))

  // A Mac that was added must first say it is that Mac. One that connects and never says so
  // (its login hangs) is given up on in the same time, not waited on for ever.
  writeFileSync(ssh, '#!/bin/sh\nexec sleep 30\n')
  const mute = new FolderBrowser({ ...host, machineId: 'm_0123456789abcdef0123456789abcdef' }, { timeoutMs: 300 })
  t.after(() => mute.close())
  const started = Date.now()
  await assert.rejects(mute.list(''), /Could not read the folders on mini: it did not answer in time/u)
  await assert.rejects(Promise.all([mute.list('~'), mute.list('/')]), /did not answer in time/u)
  assert.ok(Date.now() - started < 5_000)
})
