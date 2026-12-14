import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { createRadiusAppAgentRunner, createRadiusAppAgentClient, prepareRadiusAppAgentLaunch } from '../../src/main/lib/codex/restricted-html-runner'

// Explicit offline native probe. Never reads the user's home/auth, downloads a
// runtime, contacts a provider or sends turn/start. Exact manifest hash required.
test('pinned native subscription preflight with empty auth cannot start inference', {
  skip: !process.env.RADIUS_SUBSCRIPTION_NATIVE_PROBE, timeout: 20_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'radius-subscription-native-')))
  const home = join(root, 'native'), scratch = join(root, 'scratch')
  await mkdir(home); await mkdir(scratch)
  await writeFile(join(home, 'config.toml'), '')
  const methods: string[] = []
  let diagnostics = ''
  const runner = createRadiusAppAgentRunner({ preflightOnly: true, timeoutMs: 12_000,
    prepare: request => prepareRadiusAppAgentLaunch(request, { nativeHome: home, sourceEnv: { HOME: root },
      resolveCommand: async () => process.env.RADIUS_SUBSCRIPTION_NATIVE_PROBE! }),
    createClient: launch => {
      const client = createRadiusAppAgentClient({ ...launch, sandboxProfile: launch.sandboxProfile + '\n(deny network*)' }, ((...args: Parameters<typeof spawn>) => {
        const child = spawn(...args)
        child.stderr?.on('data', chunk => { diagnostics = (diagnostics + String(chunk)).slice(-6000) })
        return child
      }) as typeof spawn)
      const request = client.request.bind(client)
      client.request = (method, params) => { methods.push(method); assert.notEqual(method, 'turn/start'); return request(method, params) }
      return client
    },
  })
  try {
    await assert.rejects(runner({ runId: 'offline-probe', appId: 'offline-probe', prompt: 'Never sent.', untrustedContext: '',
      scratchDirectory: scratch, authentication: 'subscription', signal: new AbortController().signal }), error => {
        assert.equal((error as { code: string }).code, 'AUTH_REQUIRED', `methods=${methods.join(',')}\n${diagnostics}`)
        return true
      })
    assert.ok(methods.includes('account/read'))
    assert.ok(methods.includes('permissionProfile/list'))
    assert.equal(methods.includes('thread/start'), false)
  } finally { await rm(root, { recursive: true, force: true }) }
})
