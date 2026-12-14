import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import test, { type TestContext } from 'node:test'

import { runAppsDev, type AppsDevEvent, type AppsDevIO, type AppsDevOptions } from '../src/apps-dev.js'
import { parseAppsArgs } from '../src/apps.js'
import { RadiusCliError } from '../src/client.js'
import type { RadiusAutomationCommand, RadiusAutomationRequest } from '../src/protocol.js'

const cli = resolve(import.meta.dirname, '../dist/radius')
const exec = promisify(execFile)
const empty = { type: 'object', properties: {}, additionalProperties: false }
const profileId = 'development-only'

// Use the actual public host validation/store/runtime contract, with inert host
// ports and an executor which fails the test if called. No Electron or models.
async function fixture(t: TestContext, stateful = false) {
  const { RadiusAppsService } = await import(pathToFileURL(resolve(import.meta.dirname, '../../../radius/src/main/features/apps/service.ts')).href)
  const root = await mkdtemp(join(tmpdir(), 'radius-dev-'))
  const source = join(root, 'app')
  await mkdir(source)
  const manifest = {
    schemaVersion: 2, apiVersion: 'radius.apps/1', id: 'dev.cli-test', name: 'CLI test', version: '1.0.0',
    instances: { mode: stateful ? 'multiple' : 'none', stateSchemaVersion: 1 }, worker: { entry: 'worker.js' },
    requires: stateful ? { state: { capability: 'storage.instance', scope: { instance: 'self' } } } : {},
    provides: {
      actions: { inspect: { title: 'Inspect', contexts: ['app'], requires: stateful ? ['state'] : [], inputSchema: empty, outputSchema: empty, implementation: { kind: 'handler', export: 'inspect' } } },
      views: { main: { title: 'Main', entry: 'index.html', placement: 'tab' } },
      triggers: { daily: { kind: 'schedule', action: 'inspect', input: {}, suggested: { localTime: '08:00' } } },
    },
  }
  await writeFile(join(source, 'radius-app.json'), JSON.stringify(manifest))
  await writeFile(join(source, 'worker.js'), 'export function inspect() { return {} }')
  await writeFile(join(source, 'index.html'), '<!doctype html><title>Initial</title>')
  const opened: any[] = []
  const revoked: string[] = []
  const runtimes = new Map<string, () => any>()
  const service = new RadiusAppsService({
    root: join(root, 'host'), profiles: () => ['everyday', profileId], defaultProfileId: 'everyday',
    worker: { execute: async () => assert.fail('dev must never execute a worker/model') },
    createHost(profile: string, runtime: () => any) {
      runtimes.set(profile, runtime)
      return {
        agentAvailable: false,
        openManagement: async () => assert.fail('dev must not open management implicitly'),
        openView: async (value: unknown) => { opened.push(value); return { viewId: `view_${opened.length}` } },
        revokeViews: (id: string) => { revoked.push(id) },
        dispose: async () => {},
      }
    },
  })
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }) })
  const call = async (operation: string, input: Record<string, unknown> = {}, selectedProfile = profileId): Promise<any> => service.command('user', {
    resource: 'apps', verb: 'call', options: { operation, input, profileId: selectedProfile },
  })
  const commands: RadiusAutomationCommand[] = []
  const events: { value: AppsDevEvent; error: boolean }[] = []
  const abort = new AbortController()
  const options: AppsDevOptions = { path: source, profileId, once: true, noOpen: false }
  const io: AppsDevIO = {
    signal: abort.signal,
    confirm: async () => true,
    emit: (value, error = false) => { events.push({ value, error }) },
    async request(command) {
      commands.push(command)
      try { return await service.command('user', command) } catch (error: any) {
        throw new RadiusCliError(error.code ?? 'INTERNAL_ERROR', error.message, error.details)
      }
    },
  }
  return { root, source, manifest, opened, revoked, runtimes, service, call, commands, events, abort, options, io,
    run: (opts: Partial<AppsDevOptions> = {}, ports: Partial<AppsDevIO> = {}) => runAppsDev({ ...options, ...opts }, { ...io, ...ports }),
    operations: () => commands.map(command => command.options!.operation),
  }
}

test('dev parser requires explicit profile, restricts exact consent to once, and refuses authority/launch flags', () => {
  for (const args of [
    ['dev', '.'], ['dev', '.', '--profile', ' '], ['dev'],
    ...[['--launch'], ['--grant', 'state'], ['--allow-agent-invocation', 'true'], ['--yes'], ['--input', '{}'],
      ['--expected-digest', 'a'.repeat(64)], ['--once', '--expected-digest', 'not-a-digest'], ['--json'],
      ['--no-open', '--view', 'main'], ['--no-open', '--app-instance', 'one'], ['--view', ' '], ['--once', '--once'],
    ].map(flags => ['dev', '.', '--profile', profileId, ...flags]),
  ]) assert.throws(() => parseAppsArgs(args), { code: 'INVALID_REQUEST' })
  const parsed = parseAppsArgs(['dev', '.', '--profile', profileId, '--once', '--expected-digest', 'a'.repeat(64), '--instance', 'host', '--jsonl'])
  assert.equal(parsed.dev?.profileId, profileId)
  assert.equal(parsed.dev?.once, true)
  assert.equal(parsed.instance, 'host')
  assert.equal(parsed.launch, false)
  assert.equal(parseAppsArgs(['dev', '--profile', profileId, '--', '-bundle']).dev?.path, resolve('-bundle'))
})

test('once reviews, installs zero grants/delegation, inspects and opens only in selected profile', async t => {
  const f = await fixture(t)
  await f.run()
  assert.deepEqual(f.operations(), ['apps.review', 'apps.list', 'apps.install', 'apps.describe', 'views.open', 'runs.list'])
  for (const command of f.commands) assert.equal(command.options!.profileId, profileId)
  const review = f.events.find(event => event.value.event === 'review')!.value
  assert.deepEqual(f.commands[2].options!.input, { path: f.source, expectedDigest: review.digest, grants: [], allowAgentInvocation: false })
  assert.equal(f.opened.length, 1)
  assert.equal(f.opened[0].bundle.digest, review.digest)
  assert.equal(f.opened[0].installation.grants.length, 0)
  assert.deepEqual(await f.call('apps.list', {}, 'everyday'), [])
  assert.deepEqual(await f.call('triggers.list', { installationId: f.opened[0].installation.id }), [])
})

test('noninteractive exact digest is consent only for reviewed bytes, without rewriting version/source', async t => {
  const f = await fixture(t)
  const reviewed = await f.call('apps.review', { path: f.source })
  await f.run({ expectedDigest: reviewed.digest }, { confirm: async () => assert.fail('exact digest already approved') })
  assert.equal(f.opened[0].bundle.manifest.version, '1.0.0')
  assert.equal(JSON.parse(await readFile(join(f.source, 'radius-app.json'), 'utf8')).version, '1.0.0')
  f.commands.length = 0
  await writeFile(join(f.source, 'index.html'), '<title>changed</title>')
  await assert.rejects(f.run({ expectedDigest: reviewed.digest }), { code: 'STALE_RELEASE' })
  assert.deepEqual(f.operations(), ['apps.review'])
})

test('declining consent never installs; content changed during approval fails host digest guard', async t => {
  const f = await fixture(t)
  await assert.rejects(f.run({}, { confirm: async () => false }), { code: 'CONSENT_REQUIRED' })
  assert.deepEqual(await f.call('apps.list'), [])
  await assert.rejects(f.run({}, { confirm: async () => {
    await writeFile(join(f.source, 'index.html'), '<title>changed after review</title>')
    return true
  } }), { code: 'STALE_RELEASE' })
  assert.deepEqual(await f.call('apps.list'), [])
  assert.equal(f.opened.length, 0)
})

test('watch ignores unchanged bytes, validates atomic edits, confirms each digest and reopens immutable releases', async t => {
  const f = await fixture(t)
  let polls = 0
  let consents = 0
  const before = await readFile(join(f.source, 'radius-app.json'), 'utf8')
  await f.run({ once: false }, {
    confirm: async () => { consents++; return true },
    wait: async () => {
      polls++
      if (polls === 2) {
        await writeFile(join(f.source, 'temporary.html'), '<title>Changed atomically</title>')
        await rename(join(f.source, 'temporary.html'), join(f.source, 'index.html'))
        await mkdir(join(f.source, 'nested'))
        await writeFile(join(f.source, 'nested', 'extra.txt'), 'new file')
      }
      if (polls === 3) await rm(join(f.source, 'nested'), { recursive: true })
      if (polls === 4) f.abort.abort()
    },
  })
  assert.equal(consents, 3)
  assert.equal(f.operations().filter(op => op === 'apps.install').length, 1)
  assert.equal(f.operations().filter(op => op === 'apps.update').length, 2)
  assert.equal(f.opened.length, 3)
  assert.equal(new Set(f.opened.map(value => value.bundle.digest)).size, 3)
  assert.equal(f.opened[0].bundle.manifest.version, f.opened[1].bundle.manifest.version)
  assert.equal(f.opened[0].bundle.files['index.html'], Buffer.from('<!doctype html><title>Initial</title>').toString('base64'))
  assert.equal(await readFile(join(f.source, 'radius-app.json'), 'utf8'), before)
  const update = f.commands.find(command => command.options!.operation === 'apps.update')!.options!.input as any
  assert.equal(update.expectedEpoch, 1)
  assert.equal(update.expectedReleaseDigest, f.opened[0].bundle.digest)
  assert.equal(update.expectedDigest, f.opened[1].bundle.digest)
  assert.equal(update.grants, undefined)
  assert.equal(update.allowAgentInvocation, undefined)
})

test('actual host update disables enabled schedule bindings and never reruns or restores them', async t => {
  const f = await fixture(t, true)
  const installed = await f.call('apps.install', { path: f.source, grants: ['state'], allowAgentInvocation: false })
  const instance = await f.call('instances.create', { installationId: installed.id, configuration: {} })
  // Fixture-only binding, in a private host with schedulers never started.
  await f.call('triggers.configure', { installationId: installed.id, instanceId: instance.id, trigger: 'daily', enabled: true, timeZone: 'UTC' })
  await writeFile(join(f.source, 'index.html'), '<title>updated</title>')
  await f.run({ appInstance: instance.id })
  const [trigger] = await f.call('triggers.list', { installationId: installed.id })
  assert.equal(trigger.enabled, false)
  assert.deepEqual((await f.call('apps.describe', { installationId: installed.id })).installation.grants, ['state'])
  assert.ok(f.revoked.includes(installed.id))
  assert.equal(f.operations().some(op => ['triggers.configure', 'apps.invoke', 'apps.grants', 'apps.enable', 'runs.cancel'].includes(String(op))), false)
  assert.equal(f.opened[0].instance.id, instance.id)
})

test('updates do not carry a grant across changed scope, or overwrite an epoch changed during consent', async t => {
  const f = await fixture(t, true)
  const installed = await f.call('apps.install', { path: f.source, grants: ['state'] })
  await writeFile(join(f.source, 'index.html'), '<title>new</title>')
  await assert.rejects(f.run({ noOpen: true }, { confirm: async () => {
    await f.call('apps.grants', { installationId: installed.id, grants: [] })
    return true
  } }), { code: 'STALE_RELEASE' })
  assert.equal((await f.call('apps.describe', { installationId: installed.id })).installation.releaseDigest, installed.releaseDigest)
  // Removing the declared requirement must not grant its successor automatically.
  await f.call('apps.grants', { installationId: installed.id, grants: ['state'] })
  const changed: any = structuredClone(f.manifest)
  changed.requires = { newState: changed.requires.state }
  changed.provides.actions.inspect.requires = ['newState']
  await writeFile(join(f.source, 'radius-app.json'), JSON.stringify(changed))
  await f.run({ noOpen: true })
  assert.deepEqual((await f.call('apps.describe', { installationId: installed.id })).installation.grants, [])
})

test('watch validates bad edits visibly, recovers on fixed content, and rejects app identity changes', async t => {
  const f = await fixture(t)
  let polls = 0
  await assert.rejects(f.run({ once: false }, { wait: async () => {
    polls++
    if (polls === 1) await writeFile(join(f.source, 'radius-app.json'), '{invalid')
    if (polls === 3) await writeFile(join(f.source, 'radius-app.json'), JSON.stringify({ ...f.manifest, version: '1.0.1' }))
    if (polls === 4) await writeFile(join(f.source, 'radius-app.json'), JSON.stringify({ ...f.manifest, id: 'other.app' }))
    if (polls > 5) assert.fail('identity change must stop watch')
  } }), { code: 'PERMISSION_DENIED' })
  assert.equal(f.events.filter(event => event.error && event.value.event === 'error').length, 1)
  assert.equal(f.operations().filter(op => op === 'apps.update').length, 1)
  assert.equal(f.operations().filter(op => op === 'apps.install').length, 1)
})

test('host rejects symlinks and missing entries; CLI accepts the manifest path but no archives/root links', async t => {
  const f = await fixture(t)
  await f.run({ path: join(f.source, 'radius-app.json'), noOpen: true })
  await symlink(f.source, join(f.root, 'alias'))
  await assert.rejects(f.run({ path: join(f.root, 'alias') }), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(f.run({ path: join(f.source, 'worker.js') }), { code: 'INVALID_ARGUMENT' })
  await symlink(join(f.source, 'worker.js'), join(f.source, 'linked.js'))
  await assert.rejects(f.run(), { code: 'INVALID_ARGUMENT' })
  await rm(join(f.source, 'linked.js'))
  await rm(join(f.source, 'index.html'))
  await assert.rejects(f.run(), { code: 'INVALID_ARGUMENT' })
})

test('public app directory selects only literal bundle/; parent source changes do not reload and links cannot redirect it', async t => {
  const f = await fixture(t)
  const app = join(f.root, 'apps', 'morning-brief')
  const bundle = join(app, 'bundle')
  await mkdir(app, { recursive: true })
  await rename(f.source, bundle)
  let polls = 0
  await f.run({ path: app, once: false }, { wait: async () => {
    if (++polls === 1) await writeFile(join(app, 'README.md'), 'not part of executable bundle')
    else f.abort.abort()
  } })
  assert.equal(f.opened.length, 1)
  assert.equal(f.operations().includes('apps.update'), false)
  for (const command of f.commands.filter(command => ['apps.review', 'apps.install'].includes(String(command.options!.operation)))) {
    assert.equal((command.options!.input as any).path, bundle)
  }
  // New signal for independent runs after the watch has stopped.
  const ports = { signal: new AbortController().signal }
  await rename(bundle, f.source)
  await symlink(f.source, bundle)
  await assert.rejects(f.run({ path: app }, ports), { code: 'INVALID_ARGUMENT' })
  await rm(bundle)
  await rename(f.source, bundle)
  await writeFile(join(app, 'radius-app.json'), '{invalid root manifest')
  await assert.rejects(f.run({ path: app }, ports), { code: 'INVALID_ARGUMENT' })
  assert.equal((f.commands.at(-1)!.options!.input as any).path, app)
  await rm(join(app, 'radius-app.json'))
  await symlink(join(bundle, 'radius-app.json'), join(app, 'radius-app.json'))
  await assert.rejects(f.run({ path: app }, ports), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(f.run({ path: join(app, 'missing') }, ports), { code: 'NOT_FOUND' })
})

test('declined digest is not prompted again after different content, until restarting watch', async t => {
  const f = await fixture(t)
  const initial = await readFile(join(f.source, 'index.html'))
  let polls = 0
  let prompts = 0
  await f.run({ once: false }, {
    confirm: async () => { prompts++; return false },
    wait: async () => {
      if (++polls === 1) await writeFile(join(f.source, 'index.html'), '<title>another candidate</title>')
      else if (polls === 2) await writeFile(join(f.source, 'index.html'), initial)
      else f.abort.abort()
    },
  })
  assert.equal(prompts, 2)
  assert.deepEqual(await f.call('apps.list'), [])
  assert.equal(f.operations().some(op => op === 'apps.install' || op === 'apps.update'), false)
})

test('state is not created implicitly and disabled installs are not enabled for opening', async t => {
  const f = await fixture(t, true)
  await f.run()
  assert.match(String(f.events.find(event => event.value.event === 'view-skipped')?.value.reason), /--app-instance/)
  assert.equal(f.operations().includes('instances.create'), false)
  const [installed] = await f.call('apps.list')
  await f.call('apps.disable', { installationId: installed.id })
  await writeFile(join(f.source, 'index.html'), '<title>still disabled</title>')
  await f.run()
  assert.equal((await f.call('apps.describe', { installationId: installed.id })).installation.enabled, false)
  assert.equal(f.opened.length, 0)
})

test('rejected updates are not retried and failed run metadata remains visible without invocation', async t => {
  const f = await fixture(t)
  const installed = await f.call('apps.install', { path: f.source })
  await writeFile(join(f.source, 'index.html'), '<title>pending</title>')
  let polls = 0
  await f.run({ once: false }, {
    async request(command) {
      if (command.options!.operation === 'apps.update') {
        f.commands.push(command)
        throw new RadiusCliError('RUN_CONFLICT', 'Finish active runs before updating')
      }
      if (command.options!.operation === 'runs.list') return [{ id: 'run_1', installationId: installed.id, status: 'failed', error: { code: 'CAPABILITY_UNAVAILABLE' }, effects: [{ method: 'tabs.split', status: 'committed' }] }]
      return f.io.request(command)
    },
    wait: async () => { if (++polls === 3) f.abort.abort() },
  })
  assert.equal(f.operations().filter(op => op === 'apps.update').length, 1)
  assert.equal(f.opened.length, 0)
  const failure = f.events.find(event => event.value.event === 'error')!
  assert.equal((failure.value.error as any).code, 'RUN_CONFLICT')
  assert.equal((failure.value.error as any).details.operation, 'apps.update')
  const runs = f.events.filter(event => event.value.event === 'run')
  assert.equal(runs.length, 1)
  assert.equal(runs[0].error, true)
  assert.equal((runs[0].value.receipt as any).error.code, 'CAPABILITY_UNAVAILABLE')
})

test('description metadata passes through including unavailable generation; open/inspection errors are not success', async t => {
  const f = await fixture(t)
  await f.run({ noOpen: true }, { request: async command => {
    const value = await f.io.request(command)
    return command.options!.operation === 'apps.describe' ? { ...(value as object), generation: { available: false, reason: 'No hard usage budget' } } : value
  } })
  const description = f.events.find(event => event.value.event === 'inspection')!.value.description as any
  assert.equal(description.generation.reason, 'No hard usage budget')
  for (const operation of ['apps.describe', 'views.open']) {
    await assert.rejects(f.run({}, { request: async command => {
      if (command.options!.operation === operation) throw new RadiusCliError('CAPABILITY_UNAVAILABLE', `${operation} unavailable`)
      return f.io.request(command)
    } }), { code: 'CAPABILITY_UNAVAILABLE', message: `${operation} unavailable` })
  }
  await assert.rejects(f.run({}, { request: async command => {
    if (command.options!.operation === 'apps.describe') {
      const [installed] = await f.call('apps.list')
      await f.call('apps.disable', { installationId: installed.id })
    }
    return f.io.request(command)
  } }), { code: 'STALE_RELEASE' })
  assert.equal(f.opened.length, 0)
})

test('stopping during approval dispatches no mutation', async t => {
  const f = await fixture(t)
  await f.run({ once: false }, { confirm: async () => { f.abort.abort(); return true } })
  assert.deepEqual(f.operations(), ['apps.review', 'apps.list'])
  assert.deepEqual(await f.call('apps.list'), [])
})

test('watch retries a timed-out inspection then opens once without replaying install/update', async t => {
  const f = await fixture(t)
  await f.call('apps.install', { path: f.source })
  let polls = 0
  let inspections = 0
  await f.run({ once: false }, {
    request: async command => {
      if (command.options!.operation === 'apps.describe' && ++inspections === 1) {
        f.commands.push(command)
        throw new RadiusCliError('COMMAND_TIMEOUT', 'Inspection timed out')
      }
      return f.io.request(command)
    },
    wait: async () => { if (++polls === 3) f.abort.abort() },
  })
  assert.equal(polls, 3)
  assert.equal(inspections, 2)
  assert.equal(f.events.filter(event => event.value.event === 'inspection').length, 1)
  assert.equal(f.events.filter(event => event.value.event === 'error').length, 1)
  assert.equal(f.opened.length, 1)
  assert.equal(f.operations().some(operation => operation === 'apps.install' || operation === 'apps.update'), false)
})

test('watch never retries an ambiguous views.open after successful inspection', async t => {
  const f = await fixture(t)
  await f.call('apps.install', { path: f.source })
  let polls = 0
  await f.run({ once: false }, {
    request: async command => {
      const result = await f.io.request(command)
      if (command.options!.operation === 'views.open') {
        // The inert host committed the opening, but its response was lost.
        throw new RadiusCliError('COMMAND_TIMEOUT', 'Open response timed out')
      }
      return result
    },
    wait: async () => { if (++polls === 3) f.abort.abort() },
  })
  assert.equal(f.operations().filter(operation => operation === 'apps.describe').length, 1)
  assert.equal(f.operations().filter(operation => operation === 'views.open').length, 1)
  assert.equal(f.opened.length, 1)
  assert.equal(f.events.filter(event => event.value.event === 'opened').length, 0)
  assert.equal(f.events.filter(event => event.value.event === 'error').length, 1)
})

test('repeated runs.list failures deduplicate until a successful runs poll, independently of reload success', async t => {
  const f = await fixture(t)
  await f.call('apps.install', { path: f.source })
  let polls = 0
  let runReads = 0
  await f.run({ once: false }, {
    request: async command => {
      if (command.options!.operation === 'runs.list' && ++runReads !== 3) {
        throw new RadiusCliError('COMMAND_TIMEOUT', 'Run inspection timed out')
      }
      return f.io.request(command)
    },
    wait: async () => { if (++polls === 5) f.abort.abort() },
  })
  const errors = f.events.filter(event => event.value.event === 'error')
  assert.equal(runReads, 5)
  assert.equal(errors.length, 2) // Failure, repeat, recovery, same failure, repeat.
  for (const event of errors) assert.deepEqual(event.value.error, {
    code: 'COMMAND_TIMEOUT', message: 'Run inspection timed out', details: { operation: 'runs.list' },
  })
  assert.equal(f.opened.length, 1)
})

test('reload and run-inspection errors retain independent deduplication and recovery state', async t => {
  const f = await fixture(t)
  await f.call('apps.install', { path: f.source })
  let poll = 1
  await f.run({ once: false }, {
    request: async command => {
      const operation = command.options!.operation
      if ((operation === 'apps.review' && [2, 3, 5, 6].includes(poll)) ||
          (operation === 'runs.list' && poll !== 5)) {
        throw new RadiusCliError('COMMAND_TIMEOUT', 'Read timed out')
      }
      return f.io.request(command)
    },
    wait: async () => { if (++poll === 7) f.abort.abort() },
  })
  const errors = f.events.filter(event => event.value.event === 'error').map(event => event.value.error)
  assert.deepEqual(errors, ['runs.list', 'apps.review', 'apps.review', 'runs.list'].map(operation => ({
    code: 'COMMAND_TIMEOUT', message: 'Read timed out', details: { operation },
  })))
  assert.equal(f.opened.length, 1)
})

async function socketHost(t: TestContext, f: Awaited<ReturnType<typeof fixture>>, handler?: (request: RadiusAutomationRequest) => Promise<unknown>, capabilities = { 'apps.call': 1 }) {
  const endpoint = join(f.root, 'host.sock')
  const requests: RadiusAutomationRequest[] = []
  const sockets = new Set<import('node:net').Socket>()
  const server = createServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('data', async chunk => {
      buffer += chunk
      if (!buffer.includes('\n')) return
      const request = JSON.parse(buffer.slice(0, buffer.indexOf('\n'))) as RadiusAutomationRequest
      buffer = ''
      requests.push(request)
      try {
        const value = request.method === 'handshake'
          ? { appVersion: 'test', capabilities, protocol: 1 }
          : handler ? await handler(request) : await f.service.command('user', request.params!.command)
        if (!socket.destroyed) socket.end(`${JSON.stringify({ id: request.id, ok: true, value })}\n`)
      } catch (error: any) {
        if (!socket.destroyed) socket.end(`${JSON.stringify({ id: request.id, ok: false, error: { code: error.code, message: error.message, details: error.details } })}\n`)
      }
    })
  })
  await new Promise<void>(done => server.listen(endpoint, done))
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(done => server.close(() => done())) })
  return { requests, env: { ...process.env, RADIUS_AUTOMATION_ENDPOINT: endpoint, RADIUS_AUTOMATION_TOKEN: 'test-user-token', RADIUS_INSTANCE_ID: 'test-host', RADIUS_WINDOW_ID: 'ambient', RADIUS_PROFILE_ID: 'everyday' } }
}

test('built CLI once exact consent uses real host socket; non-TTY/no profile cannot authorize writes', async t => {
  const f = await fixture(t)
  const host = await socketHost(t, f)
  await assert.rejects(exec(cli, ['apps', 'dev', f.source, '--once', '--jsonl'], { env: host.env }), (error: any) => {
    assert.equal(error.code, 2); assert.equal(host.requests.length, 0); return true
  })
  await assert.rejects(exec(cli, ['apps', 'dev', f.source, '--profile', profileId, '--once', '--jsonl'], { env: host.env }), (error: any) => {
    assert.equal(error.code, 1)
    assert.equal(JSON.parse(error.stderr).error.code, 'CONSENT_REQUIRED')
    assert.ok(error.stdout.includes('"event":"review"'))
    return true
  })
  assert.deepEqual(await f.call('apps.list'), [])
  const review = await f.call('apps.review', { path: f.source })
  const result = await exec(cli, ['apps', 'dev', f.source, '--profile', profileId, '--once', '--expected-digest', review.digest, '--jsonl'], { env: host.env })
  assert.equal(result.stderr, '')
  const events = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(events.map(event => event.event), ['watching', 'review', 'installed', 'inspection', 'opened'])
  assert.ok(host.requests.filter(request => request.method === 'command').every(request => (request.params!.command as RadiusAutomationCommand).options!.profileId === profileId))
})

test('merged machine routing refuses remote dev before transport or local profile access', async t => {
  const f = await fixture(t)
  const host = await socketHost(t, f)
  const review = await f.call('apps.review', { path: f.source })
  const transport = join(f.root, 'fake-transport')
  const transportLog = join(f.root, 'transport.log')
  const radiusHome = join(f.root, 'radius-home')
  await mkdir(radiusHome)
  await writeFile(transportLog, '')
  await writeFile(transport, '#!/bin/sh\nprintf "unexpected transport\\n" >> "$RADIUS_TEST_REMOTE_LOG"\nexit 99\n', { mode: 0o700 })
  await writeFile(join(radiusHome, 'machines.json'), JSON.stringify({ version: 1, machines: [
    { name: 'studio', target: 'studio', machineId: `m_${'b'.repeat(32)}` },
    { name: 'rig', target: 'amika:dev-rig', machineId: `m_${'c'.repeat(32)}` },
  ] }))
  const env = {
    ...host.env, RADIUS_HOME: radiusHome, RADIUS_MACHINE_ID: `m_${'a'.repeat(32)}`,
    RADIUS_SSH: transport, RADIUS_AMIKA: transport, RADIUS_TEST_REMOTE_LOG: transportLog,
  }
  const dev = ['apps', 'dev', f.source, '--profile', profileId, '--once', '--expected-digest', review.digest, '--jsonl']
  for (const args of [
    ['--on', 'studio', ...dev],
    ['apps', '--on', 'studio', ...dev.slice(1)],
    ['apps', 'dev', '--on', 'studio', ...dev.slice(2)],
    [...dev, '--on', 'studio'],
    ['--on', 'rig', ...dev],
    ['--on', 'unknown-machine', ...dev],
    ['--expect-machine', env.RADIUS_MACHINE_ID, ...dev],
  ]) {
    await assert.rejects(exec(cli, args, { env }), (error: any) => {
      assert.equal(error.code, 2, args.join(' '))
      assert.equal(JSON.parse(error.stderr).error.code, 'INVALID_REQUEST')
      assert.match(JSON.parse(error.stderr).error.message, /apps dev is local-only/)
      assert.match(JSON.parse(error.stderr).error.message, /remote bundle transfer is not supported/)
      assert.equal(error.stdout, '')
      return true
    })
  }
  // This nightly has --on, not --machine or an implicit default target. Do
  // not silently accept unsupported selectors and act on the local profile.
  for (const args of [
    ['--machine', 'studio', ...dev], [...dev, '--machine', 'studio'],
    ['--on=studio', ...dev], [...dev, '--on=studio'],
    // Repeated routes must not hide apps dev behind another global selector.
    ['--on', 'studio', '--on', 'rig', ...dev],
    ['--on', 'studio', 'apps', '--on', 'rig', ...dev.slice(1)],
  ]) {
    await assert.rejects(exec(cli, args, { env }), (error: any) => {
      assert.equal(error.code, 2)
      assert.equal(JSON.parse(error.stderr).error.code, 'INVALID_REQUEST')
      assert.equal(error.stdout, '')
      return true
    })
  }
  assert.deepEqual(host.requests, [], 'no local handshake, review, install or open')
  assert.equal(await readFile(transportLog, 'utf8'), '', 'no SSH/Amika connection or retry')
  assert.deepEqual(await f.call('apps.list'), [])
  assert.deepEqual(await f.call('apps.list', {}, 'everyday'), [])
  assert.deepEqual(f.opened, [])
})

test('dev still accepts a local bundle named --on after the option terminator', async t => {
  const f = await fixture(t)
  const source = join(f.root, '--on')
  await rename(f.source, source)
  const review = await f.call('apps.review', { path: source })
  const host = await socketHost(t, f)
  const result = await exec(cli, [
    'apps', 'dev', '--profile', profileId, '--once', '--expected-digest', review.digest, '--jsonl', '--', '--on',
  ], { cwd: f.root, env: host.env })
  assert.equal(result.stderr, '')
  assert.equal(f.opened.length, 1)
  assert.equal(f.opened[0].bundle.digest, review.digest)
  assert.deepEqual(await f.call('apps.list', {}, 'everyday'), [])
})

test('built dev help is standalone and failed capability negotiation never reviews or mutates', async t => {
  const f = await fixture(t)
  const host = await socketHost(t, f, undefined, { 'apps.call': 0 })
  const help = await exec(cli, ['apps', 'dev', '--help'], { env: host.env })
  assert.match(help.stdout, /--once/)
  assert.match(help.stdout, /inspection support/)
  assert.equal(host.requests.length, 0)
  await assert.rejects(exec(cli, ['apps', 'dev', f.source, '--profile', profileId, '--once', '--jsonl'], { env: host.env }), (error: any) => {
    assert.equal(JSON.parse(error.stderr).error.code, 'PROTOCOL_INCOMPATIBLE')
    assert.equal(host.requests.length, 1)
    return true
  })
})

test('an agent transport cannot review/install and dev never substitutes a user role', async t => {
  const f = await fixture(t)
  const host = await socketHost(t, f, request => f.service.command('agent', request.params!.command))
  await assert.rejects(exec(cli, ['apps', 'dev', f.source, '--profile', profileId, '--once', '--expected-digest', 'a'.repeat(64), '--jsonl'], { env: host.env }), (error: any) => {
    assert.equal(JSON.parse(error.stderr).error.code, 'PERMISSION_DENIED')
    assert.equal(JSON.parse(error.stderr).error.details.operation, 'apps.review')
    return true
  })
  assert.equal(host.requests.length, 2)
  assert.deepEqual(await f.call('apps.list'), [])
})

test('SIGINT and SIGTERM release polling and in-flight sockets without cleanup mutations or retry', async t => {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    await t.test(signal, async t => {
      const f = await fixture(t)
      await f.call('apps.install', { path: f.source })
      let notify!: () => void
      const requested = new Promise<void>(resolve => { notify = resolve })
      const host = await socketHost(t, f, async request => {
        const command = request.params!.command as RadiusAutomationCommand
        if (signal === 'SIGTERM' && command.options!.operation === 'apps.review') {
          notify()
          return new Promise(() => {}) // Interrupted request has no reply.
        }
        const value = await f.service.command('user', command)
        if (command.options!.operation === 'runs.list') notify()
        return value
      })
      const child = spawn(cli, ['apps', 'dev', f.source, '--profile', profileId, '--jsonl'], { env: host.env, stdio: ['ignore', 'pipe', 'pipe'] })
      t.after(() => { if (child.exitCode === null) child.kill('SIGKILL') })
      let stdout = ''
      child.stdout.on('data', chunk => { stdout += chunk })
      const exited = once(child, 'exit')
      await Promise.race([requested, setTimeout(5000, undefined, { ref: false }).then(() => assert.fail('CLI did not request host operation'))])
      child.kill(signal)
      const [code, exitSignal] = await Promise.race([exited, setTimeout(2000, undefined, { ref: false }).then(() => assert.fail('shutdown retained a timer/socket'))])
      assert.equal(code, signal === 'SIGINT' ? 130 : 143)
      assert.equal(exitSignal, null)
      assert.match(stdout, /"event":"stopped"/)
      assert.equal(host.requests.some(request => ['apps.update', 'apps.remove', 'apps.disable', 'views.close', 'runs.cancel'].includes(String((request.params?.command as RadiusAutomationCommand | undefined)?.options?.operation))), false)
    })
  }
})

test('interrupting a sent install does not claim rollback, retry or remove its committed installation', async t => {
  const f = await fixture(t)
  const review = await f.call('apps.review', { path: f.source })
  let notify!: () => void
  const committed = new Promise<void>(resolve => { notify = resolve })
  const host = await socketHost(t, f, async request => {
    const command = request.params!.command as RadiusAutomationCommand
    const value = await f.service.command('user', command)
    if (command.options!.operation === 'apps.install') {
      notify()
      return new Promise(() => {}) // Commit happened, but the response is lost.
    }
    return value
  })
  const child = spawn(cli, ['apps', 'dev', f.source, '--profile', profileId, '--once', '--expected-digest', review.digest, '--jsonl'], { env: host.env, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL') })
  let stdout = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  const exited = once(child, 'exit')
  await Promise.race([committed, setTimeout(5000, undefined, { ref: false }).then(() => assert.fail('install did not reach host'))])
  child.kill('SIGTERM')
  const [code] = await Promise.race([exited, setTimeout(2000, undefined, { ref: false }).then(() => assert.fail('install socket retained'))])
  assert.equal(code, 143)
  assert.match(stdout, /already-sent host request may still finish/)
  assert.equal((await f.call('apps.list')).length, 1)
  const operations = host.requests.map(request => (request.params?.command as RadiusAutomationCommand | undefined)?.options?.operation)
  assert.equal(operations.filter(op => op === 'apps.install').length, 1)
  assert.equal(operations.includes('apps.remove'), false)
})
