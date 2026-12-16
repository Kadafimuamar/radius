import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import { amikaHostEnvironment, amikaHostname, amikaHostOwner, ensureAmikaHost, setAmikaHostOwner, stopAmikaHost, type AmikaHostDeps } from '@main/lib/remote-macs/amika-host.ts'

const TOKEN = 'amk_pt_v1_test_token_0123456789abcdef'

function rig(options: { running?: boolean; hosts?: unknown[]; rigs?: unknown[]; setupCode?: number; upCode?: number } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'radius-amika-host-'))
  const home = path.join(root, 'host')
  const amikad = path.join(root, 'amikad')
  writeFileSync(amikad, '#!/bin/sh\n')
  const commands: { args: string[]; env: Record<string, string>; stdin?: string }[] = []
  const requests: { method: string; path: string; body?: unknown; auth: string | null }[] = []
  const logs: string[] = []
  let running = options.running ?? false
  const deps: AmikaHostDeps = {
    platform: 'darwin',
    token: () => TOKEN,
    home,
    hostname: 'studio',
    amikad: { path: amikad, version: '0.5.0' },
    apiBaseUrl: 'https://amika.test/api',
    log: (message) => logs.push(message),
    account: 'acct_a',
    run: async (args, opts) => {
      commands.push({ args, ...opts })
      if (args[0] === 'status') return { code: running ? 0 : 3, output: '' }
      if (args[0] === 'setup') {
        if ((options.setupCode ?? 0) === 0) {
          mkdirSync(path.join(home, 'config', 'amika-hostd'), { recursive: true })
          writeFileSync(path.join(home, 'config', 'amika-hostd', 'config.toml'), 'hostname = "studio"\n')
        }
        return { code: options.setupCode ?? 0, output: `bad key ${TOKEN}` }
      }
      if (args[0] === 'up') {
        running = (options.upCode ?? 0) === 0
        return { code: options.upCode ?? 0, output: `up said ${TOKEN}` }
      }
      return { code: 1, output: '' }
    },
    fetch: (async (url: string, init: RequestInit) => {
      const request = {
        method: init.method ?? 'GET',
        path: new URL(url).pathname,
        auth: new Headers(init.headers).get('authorization'),
        ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
      }
      requests.push(request)
      const body = request.path.endsWith('/hosts') ? options.hosts ?? [{ id: 'host_1', hostname: 'studio' }]
        : request.method === 'POST' ? { id: 'rig_new' }
        : options.rigs ?? []
      return new Response(JSON.stringify(body), { status: request.method === 'POST' ? 202 : 200 })
    }) as typeof fetch,
  }
  return { commands, deps, home, logs, requests, root }
}

describe('making this Mac reachable through Amika', () => {
  it('sets the daemon up once, starts it as the signed-in person, and creates this Mac\'s rig', async () => {
    const t = rig()
    try {
      assert.equal(await ensureAmikaHost(t.deps), 'ready')
      assert.deepEqual(t.commands.map((command) => command.args[0]), ['status', 'setup', 'up'])
      const [, setup, up] = t.commands
      assert.deepEqual(setup.args, ['setup', '--non-interactive', '--hostname', 'studio', '--enable', 'bare_metal', '--disable', 'smol'])
      // An environment key keeps setup from storing the short-lived token.
      assert.equal(setup.stdin, undefined)
      assert.equal(up.env.AMIKA_HOSTD_API_KEY, TOKEN)
      assert.ok(t.commands.every((command) => !command.args.join(' ').includes(TOKEN)))
      // Its files live under Radius's folder, with secrets in files rather than the keychain.
      assert.deepEqual(setup.env, { ...amikaHostEnvironment(t.home), AMIKA_HOSTD_API_KEY: TOKEN })
      assert.equal(setup.env.AMIKA_HOSTD_SECRET_STORE, 'file')
      // The bundled amikad is where the daemon looks before downloading one.
      assert.ok(existsSync(path.join(t.home, 'data/amikad/0.5.0/amikad')))
      assert.deepEqual(t.requests.find((request) => request.method === 'POST'), {
        method: 'POST',
        path: '/api/rigs',
        auth: `Bearer ${TOKEN}`,
        body: { name: 'studio', host_id: 'host_1', runtime: 'bare_metal' },
      })
    } finally {
      rmSync(t.root, { force: true, recursive: true })
    }
  })

  it('never polls keys or restarts an existing rig, including on upgrade', async () => {
    const t = rig({ running: true, rigs: [{ id: 'rig_1', host_id: 'host_1' }] })
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        assert.equal(await ensureAmikaHost(t.deps), 'ready')
      }
      assert.deepEqual(t.requests.map((request) => request.path), ['/api/hosts', '/api/rigs', '/api/hosts', '/api/rigs'])
      assert.ok(t.requests.every((request) => request.method === 'GET'))
      assert.deepEqual(t.commands.map((command) => command.args[0]), ['status', 'status'])
    } finally {
      rmSync(t.root, { force: true, recursive: true })
    }
  })

  it('recovers only a complete same-account enrollment with no API calls or stored token', async () => {
    const t = rig()
    try {
      const config = path.join(t.home, 'config', 'amika-hostd')
      mkdirSync(config, { recursive: true })
      const deps = { ...t.deps, token: () => null }
      setAmikaHostOwner(t.home, 'acct_a')
      for (const file of ['api-key', 'config.toml', 'tunnel-enrolment.json']) writeFileSync(path.join(config, file), 'old')
      assert.equal(await ensureAmikaHost(deps), 'no_token')
      writeFileSync(path.join(config, 'attachment-credential'), 'test')
      assert.equal(await ensureAmikaHost({ ...deps, account: 'acct_b' }), 'failed')
      assert.equal(t.commands.length, 0)
      assert.equal(await ensureAmikaHost(deps), 'ready')
      assert.equal(existsSync(path.join(config, 'api-key')), false)
      assert.deepEqual(t.commands.map(({ args }) => args[0]), ['status', 'up'])
      assert.deepEqual(t.commands[1].env, amikaHostEnvironment(t.home))
      assert.equal(t.requests.length, 0)
    } finally {
      rmSync(t.root, { force: true, recursive: true })
    }
  })

  it('tries the stored credential first and can repair enrollment with a current token', async () => {
    const t = rig()
    try {
      const config = path.join(t.home, 'config', 'amika-hostd')
      mkdirSync(config, { recursive: true })
      setAmikaHostOwner(t.home, 'acct_a')
      for (const file of ['config.toml', 'tunnel-enrolment.json', 'attachment-credential']) writeFileSync(path.join(config, file), 'test')
      const keys: Array<string | undefined> = []
      const run: AmikaHostDeps['run'] = async (args, options) => {
        if (args[0] === 'up') {
          keys.push(options.env.AMIKA_HOSTD_API_KEY)
          if (keys.length === 1) return { code: 1, output: 'expired enrollment' }
        }
        return t.deps.run(args, options)
      }
      assert.equal(await ensureAmikaHost({ ...t.deps, run }), 'ready')
      assert.deepEqual(keys, [undefined, TOKEN])
    } finally {
      rmSync(t.root, { force: true, recursive: true })
    }
  })

  it('does nothing without a token, and reports a failed start without leaking the token', async () => {
    const signedOut = rig()
    const failing = rig({ upCode: 1 })
    try {
      assert.equal(await ensureAmikaHost({ ...signedOut.deps, token: () => null }), 'no_token')
      assert.equal(signedOut.commands.length, 0)
      assert.equal(existsSync(signedOut.home), false)

      assert.equal(await ensureAmikaHost(failing.deps), 'failed')
      assert.equal(failing.requests.length, 0)
      assert.equal(failing.logs.length, 1)
      assert.match(failing.logs[0], /up failed .*exit 1.*up said/)
      assert.ok(!failing.logs[0].includes(TOKEN))
    } finally {
      rmSync(signedOut.root, { force: true, recursive: true })
      rmSync(failing.root, { force: true, recursive: true })
    }
  })

  it('reports a failed status without leaking credentials during tokenless recovery', async () => {
    const t = rig()
    try {
      const config = path.join(t.home, 'config', 'amika-hostd')
      mkdirSync(config, { recursive: true })
      setAmikaHostOwner(t.home, 'acct_a')
      for (const file of ['config.toml', 'tunnel-enrolment.json', 'attachment-credential']) writeFileSync(path.join(config, file), 'test')
      const result = await ensureAmikaHost({
        ...t.deps,
        token: () => null,
        run: async () => ({ code: 2, output: `bad config in ${t.home}\n${TOKEN}\nattachment-credential: private` }),
      })
      assert.equal(result, 'failed')
      assert.deepEqual(t.logs, ['status failed (exit 2): bad config in [host]\n[redacted]\nattachment-credential: [redacted]'])
      assert.equal(t.requests.length, 0)
    } finally {
      rmSync(t.root, { force: true, recursive: true })
    }
  })

  it('does not host on anything but a Mac', async () => {
    const r = rig()
    try {
      assert.equal(await ensureAmikaHost({ ...r.deps, platform: 'linux' }), 'unsupported')
      assert.equal(r.commands.length, 0)
    } finally {
      rmSync(r.root, { force: true, recursive: true })
    }
  })

  it('stops hosting and forgets whose Mac it was, so the next account sets it up as theirs', async () => {
    const r = rig()
    try {
      assert.equal(await ensureAmikaHost(r.deps), 'ready')
      setAmikaHostOwner(r.home, 'acct_a')
      assert.equal(amikaHostOwner(r.home), 'acct_a')
      const before = r.commands.length

      await stopAmikaHost({ home: r.home, run: r.deps.run })
      assert.deepEqual(r.commands.slice(before).map((command) => command.args[0]), ['down'])
      assert.equal(existsSync(path.join(r.home, 'config')), false)
      assert.equal(existsSync(path.join(r.home, 'state')), false)
      assert.equal(amikaHostOwner(r.home), null)
      // The installed engine stays, so the next setup needs no download.
      assert.equal(existsSync(path.join(r.home, 'data', 'amikad')), true)
    } finally {
      rmSync(r.root, { force: true, recursive: true })
    }
  })

  it('names a Mac the way Amika accepts', () => {
    assert.equal(amikaHostname('Michael’s Mac Studio.local'), 'michael-s-mac-studio')
    assert.equal(amikaHostname('Studio-Mac-Mini'), 'studio-mac-mini')
    assert.equal(amikaHostname('💻'), 'mac')
  })
})
