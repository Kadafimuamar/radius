import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { execFileSync, spawn } from 'node:child_process'
import { resolveAgentRuntimeVersion, verifyAgentRuntimeExecutableContract } from '../../src/main/lib/agent-runtime/binary-installer.ts'
import { codexRestrictedHtmlSandbox } from '../../src/main/lib/codex/restricted-html-policy.ts'
import { createRadiusAppAgentRunner, createRadiusAppAgentClient, radiusAppAgentNativeConfig, RADIUS_APP_PERMISSION_PROFILE, type RadiusAppAgentLaunch } from '../../src/main/lib/codex/restricted-html-runner.ts'

// Candidate evidence only, NOT production qualification. This intentionally
// does not use preparation's reviewed-version gate or change its allowlist.
// It exercises the real pinned executable and production preflight checks in
// a fresh empty home, with kernel-denied networking and no inference request.
const options = { skip: !process.env.RADIUS_APPS_CANDIDATE_PROBE, timeout: 20_000 }

async function candidate(t: TestContext) {
  assert.equal(process.platform, 'darwin')
  const version = resolveAgentRuntimeVersion({ agentId: 'codex' })
  const command = await verifyAgentRuntimeExecutableContract(process.env.RADIUS_APPS_CANDIDATE_PROBE!, version, { agentId: 'codex' })
  const root = await realpath(await mkdtemp(join(tmpdir(), 'radius-app-candidate-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'native'), state = join(root, 'state'), cwd = join(state, 'work')
  await mkdir(home); await mkdir(cwd, { recursive: true })
  await writeFile(join(home, 'config.toml'), '')
  const launch: RadiusAppAgentLaunch = { command, cwd,
    env: { CODEX_HOME: home, HOME: state, TMPDIR: state, PATH: '', LANG: 'en_US.UTF-8' },
    config: { ...radiusAppAgentNativeConfig(), log_dir: state, sqlite_home: state },
    sandboxProfile: codexRestrictedHtmlSandbox({ executable: command, nativeHome: home, stateDirectory: state }) + '\n(deny network*)',
    cleanup: async () => {},
  }
  return { version, launch, root, home, state }
}

test('candidate pinned runtime attests restricted configuration before rejecting empty subscription auth', options, async t => {
  const { version, launch, state } = await candidate(t)
  const methods: string[] = []
  let diagnostics = ''
  const runner = createRadiusAppAgentRunner({ preflightOnly: true, timeoutMs: 12_000,
    prepare: async () => launch,
    createClient: launch => {
      const client = createRadiusAppAgentClient(launch, ((...args: Parameters<typeof spawn>) => {
        const child = spawn(...args)
        child.stderr?.on('data', chunk => { diagnostics = (diagnostics + String(chunk)).slice(-6000) })
        return child
      }) as typeof spawn)
      const request = client.request.bind(client)
      client.request = (method, params) => {
        methods.push(method)
        assert.ok(['initialize', 'config/read', 'permissionProfile/list', 'account/read'].includes(method), `Forbidden candidate request: ${method}`)
        return request(method, params)
      }
      return client
    },
  })
  await assert.rejects(runner({ runId: 'candidate', appId: 'candidate', prompt: 'Never sent.', untrustedContext: '',
    scratchDirectory: state, authentication: 'subscription', signal: new AbortController().signal }), error => {
      assert.equal((error as { code: string }).code, 'AUTH_REQUIRED', `version=${version}; methods=${methods.join(',')}; error=${String(error)}\n${diagnostics}`)
      return true
    })
  assert.deepEqual(methods, ['initialize', 'config/read', 'permissionProfile/list', 'account/read'])
})

test('candidate creates only an ephemeral deny-root thread with no ambient instructions or workspace', options, async t => {
  const { launch, home } = await candidate(t)
  // Plant test-only ambient context. Nothing under the user's home is used.
  await mkdir(join(home, 'skills'))
  await writeFile(join(home, 'AGENTS.md'), 'Forbidden ambient candidate instructions.')
  await writeFile(join(home, 'skills', 'SKILL.md'), 'Forbidden ambient skill.')
  const client = createRadiusAppAgentClient(launch)
  t.after(() => client.close())
  let transportError: unknown
  client.on('error', () => { transportError = new Error('Candidate transport failed') })
  client.on('exit', () => {})
  const request = async (method: string, params: unknown): Promise<Record<string, unknown>> => {
    // Thread creation is metadata-only. This probe must never start a turn.
    assert.ok(['initialize', 'model/list', 'thread/start'].includes(method))
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const response = await Promise.race([client.request(method, params), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Candidate ${method} timed out`)), 8000)
      })])
      if (transportError) throw transportError
      return response as Record<string, unknown>
    } finally { clearTimeout(timer) }
  }
  try {
    await request('initialize', { clientInfo: { name: 'radius_apps_offline_probe', version: '1' }, capabilities: { experimentalApi: true } })
    client.notify('initialized', {})
    const models = await request('model/list', { includeHidden: true, limit: 100 })
    const model = (models.data as Array<{ model: string; isDefault: boolean }>).find(entry => entry.isDefault)
    assert.ok(model?.model)
    const started = await request('thread/start', {
      cwd: launch.cwd, model: model.model, allowProviderModelFallback: false, ephemeral: true,
      approvalPolicy: 'never', permissions: RADIUS_APP_PERMISSION_PROFILE,
      runtimeWorkspaceRoots: [], dynamicTools: [], selectedCapabilityRoots: [], environments: [],
      baseInstructions: 'Offline candidate probe. Never start inference.', developerInstructions: 'No tools.',
      config: launch.config, serviceName: 'radius-app-generator',
    })
    assert.equal((started.thread as { ephemeral: boolean }).ephemeral, true)
    assert.equal(started.cwd, launch.cwd)
    assert.equal(started.approvalPolicy, 'never')
    assert.equal(started.modelProvider, 'openai')
    assert.equal((started.sandbox as { type: string }).type, 'readOnly')
    assert.equal((started.sandbox as { networkAccess?: boolean }).networkAccess ?? false, false)
    assert.equal((started.activePermissionProfile as { id: string }).id, RADIUS_APP_PERMISSION_PROFILE)
    assert.ok(!(started.activePermissionProfile as { extends?: string }).extends)
    assert.deepEqual(started.instructionSources ?? [], [])
    assert.deepEqual(started.runtimeWorkspaceRoots ?? [], [])
  } finally { await client.close() }
})

test('candidate process boundary allows its fixture config but denies ambient data and instruction reads', options, async t => {
  const { launch, root, home } = await candidate(t)
  const outside = join(root, 'outside.txt')
  const instructions = join(home, 'AGENTS.md')
  await writeFile(outside, 'fixture-only private data')
  await writeFile(instructions, 'fixture-only instructions')
  const read = (file: string) => execFileSync('/usr/bin/sandbox-exec', ['-p', launch.sandboxProfile!, '/bin/cat', file], {
    env: launch.env, cwd: launch.cwd, timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
  })
  assert.equal(read(join(home, 'config.toml')), '')
  for (const file of [outside, instructions]) assert.throws(() => read(file), /Operation not permitted|Permission denied/)
})
