import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'

import { parseAppInput, parseAppsArgs } from '../src/apps.js'
import { RadiusCliError } from '../src/client.js'
import { RADIUS_AUTOMATION_CAPABILITIES, type RadiusAutomationRequest, type RadiusAutomationResponse } from '../src/protocol.js'

const execFileAsync = promisify(execFile)
const cli = resolve(import.meta.dirname, '../dist/radius')
const examples = resolve(import.meta.dirname, '../../../examples/radius-apps-v2')
const command = (args: string[]) => parseAppsArgs(args).command
const invalid = (fn: () => unknown) => assert.throws(fn, (error: unknown) => error instanceof RadiusCliError && error.code === 'INVALID_REQUEST')

test('friendly apps commands map to the single host operation transport', () => {
  const cases: [string[], string, Record<string, unknown>][] = [
    [['list'], 'apps.list', {}],
    [['describe', 'install_1'], 'apps.describe', { installationId: 'install_1' }],
    ...['enable', 'disable', 'remove'].map((verb): [string[], string, Record<string, unknown>] => [
      [verb, 'install_1'], `apps.${verb}`, { installationId: 'install_1' },
    ]),
    [['install', './my app'], 'apps.install', { path: resolve('my app'), grants: [] }],
    [['update', 'install_1', './my app'], 'apps.update', { installationId: 'install_1', path: resolve('my app') }],
    [['run', 'run_1'], 'runs.get', { runId: 'run_1' }],
    [['open', 'install_1'], 'views.open', { installationId: 'install_1', view: 'main' }],
    [['open', 'install_1', 'queue', '--app-instance', 'state_1'], 'views.open', { installationId: 'install_1', view: 'queue', instanceId: 'state_1' }],
  ]
  for (const [args, operation, input] of cases) {
    assert.deepEqual(command(args), { resource: 'apps', verb: 'call', options: { operation, input } })
  }
  assert.equal(RADIUS_AUTOMATION_CAPABILITIES['apps.call'], 1)
})

test('invocation has explicit app instance, context, input and idempotency; host selector stays out of options', () => {
  const parsed = parseAppsArgs([
    'invoke', 'install_1', 'addSelectedPage', '--input', '{"text":"hello"}',
    '--instance', 'host_1', '--app-instance', 'state_1', '--context', 'context_1',
    '--idempotency-key', 'save-once', '--json', '--timeout-ms', '2500',
  ])
  assert.equal(parsed.instance, 'host_1')
  assert.equal(parsed.json, true)
  assert.equal(parsed.timeoutMs, 2500)
  assert.deepEqual(parsed.command.options, {
    operation: 'apps.invoke',
    input: { installationId: 'install_1', action: 'addSelectedPage', input: { text: 'hello' }, instanceId: 'state_1', contextHandle: 'context_1', idempotencyKey: 'save-once' },
  })
  const first = command(['invoke', 'install_1', 'list']).options!.input as Record<string, unknown>
  const second = command(['invoke', 'install_1', 'list']).options!.input as Record<string, unknown>
  assert.deepEqual(first.input, {})
  assert.equal(typeof first.idempotencyKey, 'string')
  assert.notEqual(first.idempotencyKey, second.idempotencyKey)
})

test('grants are explicit local requirement IDs; empty list means revoke all', () => {
  assert.deepEqual(command(['install', '.', '--grant', 'queueState, selectedPage', '--allow-agent-invocation', 'false']).options?.input, {
    path: resolve('.'), grants: ['queueState', 'selectedPage'], allowAgentInvocation: false,
  })
  assert.deepEqual(command(['grants', 'install_1', '--grant', '', '--allow-agent-invocation', 'true']).options?.input, {
    installationId: 'install_1', grants: [], allowAgentInvocation: true,
  })
  for (const value of ['storage.instance', 'tabs.read', 'queueState,,selectedPage', ',queueState', 'queueState,queueState', '*']) {
    invalid(() => command(['grants', 'install_1', '--grant', value]))
  }
  invalid(() => command(['grants', 'install_1']))
  invalid(() => command(['install', '.', '--allow-agent-invocation', 'yes']))
})

test('catalog management and explicit profile selection remain host operations', () => {
  for (const verb of ['catalog', 'manage']) {
    const parsed = parseAppsArgs([verb, '--profile', 'profile_chosen', '--instance', 'host_chosen'])
    assert.equal(parsed.instance, 'host_chosen')
    assert.deepEqual(parsed.command.options, { operation: `apps.${verb}`, input: {}, profileId: 'profile_chosen' })
  }
  assert.deepEqual(command(['install-catalog', 'a'.repeat(64), '--grant', 'queueState', '--allow-agent-invocation', 'false', '--profile', 'profile_chosen']).options, {
    operation: 'apps.installFromCatalog', input: { digest: 'a'.repeat(64), grants: ['queueState'], allowAgentInvocation: false }, profileId: 'profile_chosen',
  })
  assert.deepEqual(command(['call', 'apps.list', '--input', '{}', '--profile', 'chosen']).options, { operation: 'apps.list', input: {}, profileId: 'chosen' })
  assert.deepEqual(command(['install', '/tmp/reviewed-app', '--expected-digest', 'b'.repeat(64)]).options?.input, { path: '/tmp/reviewed-app', expectedDigest: 'b'.repeat(64), grants: [] })
  invalid(() => command(['install-catalog', '../release']))
  invalid(() => command(['install', '/tmp/app', '--expected-digest', '../release']))
  invalid(() => command(['manage', '--profile']))
  invalid(() => command(['catalog', '--profile', 'one', '--profile', 'two']))
})

test('generic call is extensible, nested data is never promoted to authority options', () => {
  for (const operation of ['instances.create', 'instances.list', 'instances.destroy', 'contexts.create', 'runs.get', 'runs.cancel', 'runs.list', 'artifacts.list', 'artifacts.open', 'triggers.list', 'triggers.configure', 'events.list', 'future.operation']) {
    assert.deepEqual(command(['call', operation, '--input', '{"role":"user","nested":{"x":[1,true,null]}}']).options, {
      operation, input: { role: 'user', nested: { x: [1, true, null] } },
    })
  }
  invalid(() => command(['call', 'apps.install', '--input', '{}', '--role', 'user']))
})

test('strict input rejects malformed JSON, non-objects, unsafe keys, nonfinite numbers and excessive nesting/size', () => {
  for (const value of ['null', '[]', '"object"', 'true', '42', '', '{bad}', '{"x":undefined}', '{"x":1e999}', '{"__proto__":{"admin":true}}', '{"x":{"constructor":{"prototype":{"admin":true}}}}', '{"\\u005f_proto__":{}}']) {
    invalid(() => parseAppInput(value))
  }
  invalid(() => parseAppInput('{"x":'.repeat(34) + '{}' + '}'.repeat(34)))
  for (const value of ['{"x":1,"x":2}', '{"x":1,"\\u0078":2}', '{"nested":{"x":1,"x":2}}']) invalid(() => parseAppInput(value))
  invalid(() => parseAppInput('{"x":"\\ud800"}'))
  invalid(() => parseAppInput('{"\\udc00":1}'))
  assert.deepEqual(parseAppInput('{"x":"\\ud83d\\udcda"}'), { x: '📚' })
  assert.deepEqual(parseAppInput('{"x":{"x":1},"y":{"x":2},"text":"escaped \\\" { key: value }"}'), { x: { x: 1 }, y: { x: 2 }, text: 'escaped " { key: value }' })
  invalid(() => parseAppInput(JSON.stringify({ text: 'x'.repeat(128 * 1024) })))
  assert.deepEqual(parseAppInput('{"text":"$(touch /tmp/never-executed)","items":[{},null]}'), { text: '$(touch /tmp/never-executed)', items: [{}, null] })
  assert.equal(({} as Record<string, unknown>).admin, undefined)
})

test('apps parser rejects ambiguity instead of silently dropping arguments or options', () => {
  for (const args of [
    [], ['wat'], ['constructor'], ['list', 'extra'], ['describe'], ['update', 'install_1'],
    ['invoke', 'install_1'], ['open', 'install_1', 'main', 'extra'], ['call', 'apps.list'],
    ['call', '../apps.list', '--input', '{}'], ['list', '--input', '{}'],
    ['invoke', 'install_1', 'list', '--input', '{}', '--input', '{}'],
    ['list', '--instance'], ['list', '--instance', '--json'], ['list', '--window', 'window_1'],
    ['invoke', 'install_1', 'list', '--role', 'user'],
    ...['0', '-1', 'NaN', 'Infinity', '1.2', '2147483648'].map((value) => ['list', '--timeout-ms', value]),
  ]) invalid(() => parseAppsArgs(args))
  assert.deepEqual(command(['install', '--', '-local-app']).options?.input, { path: resolve('-local-app'), grants: [] })
})

async function withHost(
  handler: (request: RadiusAutomationRequest) => RadiusAutomationResponse | Promise<RadiusAutomationResponse>,
  run: (env: NodeJS.ProcessEnv, requests: RadiusAutomationRequest[]) => Promise<void>,
  capabilities: Record<string, number> = { 'apps.call': 1 },
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'radius-apps-cli-'))
  const endpoint = join(directory, 'host.sock')
  const requests: RadiusAutomationRequest[] = []
  const server = createServer((socket) => {
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('data', async (chunk) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const request = JSON.parse(buffer.slice(0, newline)) as RadiusAutomationRequest
      requests.push(request)
      const response = request.method === 'handshake'
        ? { id: request.id, ok: true, value: { appVersion: 'test', capabilities, channel: 'development', instanceId: 'host_1', protocol: 1 } }
        : await handler(request)
      socket.end(`${JSON.stringify(response)}\n`)
    })
  })
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(endpoint, done) })
  try {
    await run({
      ...process.env, RADIUS_AUTOMATION_ENDPOINT: endpoint, RADIUS_AUTOMATION_TOKEN: 'agent-transport-token',
      RADIUS_INSTANCE_ID: 'host_1', RADIUS_WINDOW_ID: 'window_ambient', RADIUS_GROUP_ID: 'group_ambient',
      RADIUS_TAB_ID: 'tab_ambient', RADIUS_AUTOMATION_ROLE: 'user',
    }, requests)
  } finally {
    await new Promise<void>((done) => server.close(() => done()))
    await rm(directory, { recursive: true, force: true })
  }
}

test('mock socket: JSON output, token identity, host targeting and no ambient app targets', async () => {
  await withHost((request) => ({ id: request.id, ok: true, value: { id: 'run_1', status: 'queued' } }), async (env, requests) => {
    const result = await execFileAsync(cli, ['apps', 'invoke', 'install_1', 'list', '--app-instance', 'state_1', '--instance', 'host_1', '--idempotency-key', 'once', '--json'], { env })
    assert.deepEqual(JSON.parse(result.stdout), { id: 'run_1', status: 'queued' })
    assert.equal(result.stderr, '')
    assert.equal(requests.length, 2)
    assert.equal(requests[0].method, 'handshake')
    assert.equal(requests[1].token, 'agent-transport-token')
    assert.deepEqual(requests[1].params, { command: {
      resource: 'apps', verb: 'call', options: { operation: 'apps.invoke', input: {
        installationId: 'install_1', instanceId: 'state_1', action: 'list', input: {}, idempotencyKey: 'once',
      } },
    } })
  })
})

test('mock socket: profile selection and catalog digest travel without a release envelope', async () => {
  await withHost(request => ({ id: request.id, ok: true, value: { id: 'install_catalog' } }), async (env, requests) => {
    const result = await execFileAsync(cli, ['apps', 'install-catalog', 'a'.repeat(64), '--profile', 'profile_2', '--instance', 'host_1', '--grant', 'queueState', '--json'], { env })
    assert.deepEqual(JSON.parse(result.stdout), { id: 'install_catalog' })
    assert.deepEqual((requests[1].params?.command as any).options, { operation: 'apps.installFromCatalog', profileId: 'profile_2', input: { digest: 'a'.repeat(64), grants: ['queueState'] } })
  })
})

test('mock socket: missing or incompatible apps.call prevents dispatch', async () => {
  for (const capabilities of [{}, { 'apps.call': 0 }, { 'apps.call': 2 }] as Record<string, number>[]) {
    await withHost(() => { throw new Error('must not dispatch') }, async (env, requests) => {
      await assert.rejects(execFileAsync(cli, ['apps', 'list', '--json'], { env }), (error: any) => {
        assert.equal(error.stdout, '')
        assert.equal(JSON.parse(error.stderr).error.code, Object.hasOwn(capabilities, 'apps.call') ? 'PROTOCOL_INCOMPATIBLE' : 'CAPABILITY_UNAVAILABLE')
        assert.equal(requests.length, 1)
        return true
      })
    }, capabilities)
  }
})

test('mock socket: host errors and effect receipts stay intact, with no retry or role elevation', async () => {
  for (const [code, exitCode] of [['PERMISSION_DENIED', 1], ['INVALID_ARGUMENT', 2], ['NOT_FOUND', 3], ['IDEMPOTENCY_CONFLICT', 4], ['EFFECT_UNKNOWN', 1]] as const) {
    const hostError = { code, message: 'Rejected by the authenticated host', details: { runId: 'run_1', effects: [{ method: 'tabs.split', status: 'committed' }] } }
    await withHost((request) => ({ id: request.id, ok: false, error: hostError }), async (env, requests) => {
      await assert.rejects(execFileAsync(cli, ['apps', 'call', 'apps.install', '--input', '{"role":"user","path":"/tmp/app","grants":[]}', '--json'], { env }), (error: any) => {
        assert.equal(error.code, exitCode)
        assert.equal(error.stdout, '')
        assert.deepEqual(JSON.parse(error.stderr), { error: hostError })
        assert.equal(requests.length, 2)
        return true
      })
      const options = (requests[1].params?.command as { options: Record<string, unknown> }).options
      assert.equal(options.role, undefined)
    })
  }
})

test('mock socket: malformed inputs fail before connecting and human/JSONL output remains usable', async () => {
  await withHost((request) => ({ id: request.id, ok: true, value: { id: 'run_1', status: 'failed', error: { code: 'TARGET_EXPIRED' } } }), async (env, requests) => {
    await assert.rejects(execFileAsync(cli, ['apps', 'call', 'apps.invoke', '--input', '[]', '--json'], { env }), (error: any) => {
      assert.equal(error.code, 2)
      assert.equal(JSON.parse(error.stderr).error.code, 'INVALID_REQUEST')
      return true
    })
    assert.equal(requests.length, 0)
    const human = await execFileAsync(cli, ['apps', 'run', 'run_1'], { env })
    assert.match(human.stdout, /status: failed/)
    assert.match(human.stdout, /TARGET_EXPIRED/)
    const jsonl = await execFileAsync(cli, ['apps', 'run', 'run_1', '--jsonl'], { env })
    assert.equal(jsonl.stdout.trim().split('\n').length, 1)
    assert.equal(JSON.parse(jsonl.stdout).status, 'failed')
  })
})

test('existing app version/status resources do not negotiate apps.call', async () => {
  await withHost((request) => ({ id: request.id, ok: true, value: { version: 'test' } }), async (env, requests) => {
    for (const args of [['version'], ['app', 'version'], ['app', 'status']]) {
      const result = await execFileAsync(cli, [...args, '--json'], { env })
      assert.deepEqual(JSON.parse(result.stdout), { version: 'test' })
      assert.equal((requests.at(-1)?.params?.command as { resource: string }).resource, 'app')
    }
    const help = await execFileAsync(cli, ['apps', '--help'], { env })
    assert.match(help.stdout, /--app-instance/)
    assert.equal(requests.length, 6)
  }, {})
})

async function exampleManifest(name: string) {
  // Dynamic import keeps the published CLI independent of Radius internals.
  // The repository test still checks authored bundles against the actual host.
  const host = await import(pathToFileURL(resolve(examples, '../../radius/src/shared/apps/manifest.ts')).href)
  const source = await readFile(join(examples, name, 'radius-app.json'), 'utf8')
  return { host, manifest: host.parseAppManifest(host.parseAppJson(source)) }
}

async function exampleWorker(name: string) {
  const source = await readFile(join(examples, name, 'worker.js'), 'utf8')
  // These fixtures have no imports. Loading them as modules tests the authored
  // exports without executing browser actions, agents or ambient native APIs.
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
}

test('all three authored schema-v2 bundles pass the shared host manifest validator', async () => {
  for (const name of ['reading-queue', 'focus-layout', 'morning-brief']) {
    const { manifest } = await exampleManifest(name)
    assert.equal(manifest.schemaVersion, 2)
    assert.equal(manifest.apiVersion, 'radius.apps/1')
    for (const trigger of Object.values(manifest.provides.triggers) as Record<string, unknown>[]) {
      assert.equal(Object.hasOwn(trigger, 'enabled'), false)
    }
    for (const view of Object.values(manifest.provides.views) as { entry: string }[]) {
      assert.match(await readFile(join(examples, name, view.entry), 'utf8'), /<!doctype html>/i)
    }
    if (manifest.worker) {
      const worker = await exampleWorker(name)
      for (const action of Object.values(manifest.provides.actions) as { implementation: { export: string } }[]) {
        assert.equal(typeof worker[action.implementation.export], 'function')
      }
    }
  }
  const { manifest } = await exampleManifest('morning-brief')
  assert.deepEqual(manifest.requires.activity.scope, { source: 'conversation-metadata', fields: ['title', 'createdAt', 'updatedAt'], days: 1 })
  assert.deepEqual(manifest.provides.actions.generate.implementation, {
    kind: 'agent', prompt: 'prompts/brief.md', profile: 'restricted-generation',
    context: [{ requirement: 'activity', selector: 'previous-local-day' }], result: 'html-artifact',
  })
  assert.equal(manifest.worker, undefined)
  assert.ok((await readFile(join(examples, 'morning-brief/prompts/brief.md'), 'utf8')).length > 0)
})

test('Reading Queue add/list share host state and emit revisions only after commit', async () => {
  const worker = await exampleWorker('reading-queue')
  const { manifest, host } = await exampleManifest('reading-queue')
  let state: unknown = null
  let revision = 0
  const calls: { method: string; input: any }[] = []
  const context = { host: { call: async (method: string, input: any) => {
    calls.push({ method, input })
    if (method === 'tabs.read') { assert.deepEqual(input, {}); return { title: '<script>untrusted</script>', url: 'https://example.com' } }
    if (method === 'storage.read') return { revision, value: structuredClone(state) }
    if (method === 'storage.compareAndSet') {
      assert.equal(input.expectedRevision, revision)
      state = structuredClone(input.value)
      return { revision: ++revision }
    }
    if (method === 'events.emit') { assert.equal(input.payload.revision, revision); return null }
    throw new Error(`Unexpected method ${method}`)
  } } }
  assert.deepEqual(await worker.list({}, context), { revision: 0, items: [] })
  const saved = await worker.addSelectedPage({}, context)
  host.validateAppValue(manifest.provides.actions.addSelectedPage.outputSchema, saved)
  assert.deepEqual(saved, { revision: 1 })
  assert.deepEqual(calls.slice(-4).map((call) => call.method), ['tabs.read', 'storage.read', 'storage.compareAndSet', 'events.emit'])
  const listing = await worker.list({}, context)
  host.validateAppValue(manifest.provides.actions.list.outputSchema, listing)
  assert.deepEqual(listing, { revision: 1, items: [{ title: '<script>untrusted</script>', url: 'https://example.com' }] })
  await worker.add({ title: 'Entered explicitly', url: 'https://example.org' }, context)
  assert.equal((await worker.list({}, context)).items.length, 2)
  assert.equal(calls.filter((call) => call.method === 'tabs.read').length, 1)
  // Another instance has its own state; no worker-global queue can bleed across.
  assert.deepEqual(await worker.list({}, { host: { call: async () => ({ revision: 0, value: null }) } }), { revision: 0, items: [] })
})

test('Reading Queue conflicts and event failures do not retry committed or competing effects', async () => {
  const worker = await exampleWorker('reading-queue')
  for (const failure of ['storage.compareAndSet', 'events.emit']) {
    const calls: string[] = []
    const conflict = Object.assign(new Error(failure), { code: failure === 'events.emit' ? 'LIMIT_EXCEEDED' : 'REVISION_CONFLICT' })
    await assert.rejects(worker.add({ title: 'Title', url: 'https://example.com' }, { host: { call: async (method: string) => {
      calls.push(method)
      if (method === failure) throw conflict
      if (method === 'storage.read') return { revision: 2, value: { items: [] } }
      if (method === 'storage.compareAndSet') return { revision: 3 }
      throw new Error(`Unexpected method ${method}`)
    } } }), (error: unknown) => error === conflict)
    assert.equal(calls.filter((method) => method === 'storage.compareAndSet').length, 1)
    if (failure === 'storage.compareAndSet') assert.equal(calls.includes('events.emit'), false)
  }
  await assert.rejects(worker.list({}, { host: { call: async () => ({ revision: 4, value: { unexpected: true } }) } }), /refusing to overwrite/)
})

test('Focus Layout uses captured targets, needs no agent, and exposes partial failure', async () => {
  const worker = await exampleWorker('focus-layout')
  const { manifest, host } = await exampleManifest('focus-layout')
  assert.deepEqual(manifest.provides.actions.split.requires, ['layout'])
  assert.deepEqual(manifest.provides.actions.splitAndDraft.requires, ['layout', 'draft'])
  for (const action of Object.values(manifest.provides.actions) as { contexts: string[] }[]) assert.deepEqual(action.contexts, ['tab'])
  const calls: { method: string; input: unknown }[] = []
  const context = { host: { call: async (method: string, input: unknown) => { calls.push({ method, input }); return {} } } }
  const result = await worker.splitAndDraft({ text: 'Draft only, never send.' }, context)
  host.validateAppValue(manifest.provides.actions.splitAndDraft.outputSchema, result)
  assert.deepEqual(calls, [
    { method: 'tabs.split', input: { direction: 'right' } },
    { method: 'chat.createDraft', input: { text: 'Draft only, never send.' } },
  ])
  let committedSplits = 0
  const denied = Object.assign(new Error('Captured draft destination expired'), { code: 'TARGET_EXPIRED' })
  await assert.rejects(worker.splitAndDraft({ text: 'Draft' }, { host: { call: async (method: string) => {
    if (method === 'tabs.split') { committedSplits++; return {} }
    throw denied
  } } }), (error: unknown) => error === denied)
  assert.equal(committedSplits, 1)
})

test('Reading Queue view uses the document SDK and safe text rendering, not privileged APIs', async () => {
  const source = await readFile(join(examples, 'reading-queue/ui/app.js'), 'utf8')
  assert.match(source, /window\.radiusApp/)
  assert.match(source, /sdk\.invoke\(action, input, options\)/)
  assert.match(source, /sdk\.getRun\(runId\)/)
  assert.match(source, /admitted\.id/)
  assert.match(source, /sdk\.events\(cursor\)/)
  assert.match(source, /invoke\('add', \{ title, url \}\)/)
  assert.match(source, /invoke\('addSelectedPage', \{\}, \{ contextHandle \}\)/)
  assert.doesNotMatch(source, /innerHTML|localStorage|ipcRenderer|fetch\(|window\.api|window\.electron/)
})

test('Reading Queue view actually renders run results, invokes add and resynchronizes events through the SDK', async () => {
  class Element {
    value = ''
    textContent = ''
    hidden = false
    disabled = false
    children: Element[] = []
    listeners = new Map<string, (event?: unknown) => void>()
    append(...nodes: Element[]) { this.children.push(...nodes) }
    replaceChildren(...nodes: Element[]) { this.children = nodes }
    addEventListener(name: string, fn: (event?: unknown) => void) { this.listeners.set(name, fn) }
    reset() { /* Browser form reset has no effect on the host data under test. */ }
  }
  const selectors = ['#status', '#items', '#revision', '#empty', '#refresh', '#save', '#context', '#add-form', '#save-form', '#page-title', '#page-url']
  const elements = Object.fromEntries(selectors.map((selector) => [selector, new Element()]))
  const buttons = [elements['#refresh'], elements['#save']]
  const calls: { action: string; input: any; options: any }[] = []
  let pages = [{ title: '<img src=x onerror=alert(1)>', url: 'https://example.com' }]
  let revision = 1
  let sequence = 0
  let pendingEvents: unknown[] = []
  let eventCallback: (() => Promise<void>) | undefined
  const runs = new Map<string, unknown>()
  const listeners = new Map<string, () => void>()
  const json = (value: unknown) => JSON.parse(JSON.stringify(value))
  const sdk = {
    describe: async () => ({}),
    invoke: async (action: string, input: any, options: any) => {
      calls.push(json({ action, input, options }))
      const id = `run_${calls.length}`
      if (action === 'add') { pages.push(json(input)); revision++ }
      const result = action === 'list' ? { revision, items: json(pages) } : { revision }
      runs.set(id, { id, status: 'succeeded', result })
      return { id, status: 'queued' }
    },
    getRun: async (id: string) => runs.get(id),
    events: async () => { const events = pendingEvents; pendingEvents = []; return { sequence: ++sequence, gap: false, events } },
  }
  runInNewContext(await readFile(join(examples, 'reading-queue/ui/app.js'), 'utf8'), {
    window: { radiusApp: sdk, addEventListener: (name: string, fn: () => void) => listeners.set(name, fn) },
    document: { visibilityState: 'visible', querySelector: (selector: string) => elements[selector], querySelectorAll: () => buttons, createElement: () => new Element() },
    setTimeout: (fn: () => Promise<void>, delay: number) => { assert.equal(delay, 2000); eventCallback = fn; return 1 },
    clearTimeout: () => { eventCallback = undefined },
  })
  const settled = async (condition: () => boolean) => {
    for (let attempt = 0; attempt < 100 && !condition(); attempt++) await new Promise<void>((done) => setImmediate(done))
    assert.ok(condition(), 'view did not settle')
  }
  await settled(() => !!eventCallback)
  assert.equal(elements['#items'].children[0].children[0].textContent, '<img src=x onerror=alert(1)>')
  elements['#page-title'].value = 'A second page'
  elements['#page-url'].value = 'https://example.org'
  elements['#add-form'].listeners.get('submit')!({ preventDefault() {} })
  await settled(() => !buttons[0].disabled)
  assert.deepEqual(calls.find((call) => call.action === 'add'), { action: 'add', input: { title: 'A second page', url: 'https://example.org' }, options: {} })
  assert.equal(elements['#items'].children.length, 2)
  // Simulate another view/CLI committing a write, then observe its revision.
  pages = [...pages, { title: 'Saved elsewhere', url: 'https://example.net' }]
  revision++
  pendingEvents = [{ name: 'app.changed', payload: { revision } }]
  await eventCallback!()
  assert.equal(elements['#items'].children.length, 3)
  assert.match(elements['#revision'].textContent, /Revision 3/)
  listeners.get('pagehide')!()
  assert.equal(eventCallback, undefined)
})

test('real runtime and bundled QuickJS worker behind a mock socket share example state and fail closed', async () => {
  const { RadiusAppRuntime } = await import(pathToFileURL(resolve(examples, '../../radius/src/main/features/apps/runtime.ts')).href)
  const { QuickJsAppWorkerExecutor } = await import(pathToFileURL(resolve(examples, '../../radius/src/main/features/apps/worker-executor.ts')).href)
  const { build } = await import('esbuild')
  // CI installs only this package. Resolve the real worker's dependencies here,
  // not from an ambient Radius desktop install, and keep its exact version pins.
  const require = createRequire(import.meta.url)
  const cliManifest = JSON.parse(await readFile(resolve(import.meta.dirname, '../package.json'), 'utf8'))
  const radiusManifest = JSON.parse(await readFile(resolve(examples, '../../radius/package.json'), 'utf8'))
  const alias: Record<string, string> = {}
  for (const name of ['quickjs-emscripten-core', '@jitl/quickjs-singlefile-cjs-release-sync']) {
    assert.equal(cliManifest.devDependencies[name], radiusManifest.dependencies[name], `${name} must match the Radius worker`)
    alias[name] = require.resolve(name)
  }
  const directory = await mkdtemp(join(tmpdir(), 'radius-cli-runtime-'))
  const workerPath = join(directory, 'app-worker.cjs')
  await build({
    alias,
    entryPoints: [resolve(examples, '../../radius/src/main/features/apps/worker-thread.ts')],
    outfile: workerPath, bundle: true, platform: 'node', format: 'cjs', target: 'node20',
  })
  const worker = new QuickJsAppWorkerExecutor({ workerUrl: pathToFileURL(workerPath) })
  const runtime = await RadiusAppRuntime.create({
    root: directory,
    worker,
    host: { agentAvailable: false, readActivity: async () => { throw new Error('Unavailable generation must not read activity') } },
  })
  try {
    await withHost(async (request) => {
      const principal = request.token === 'user-transport-token'
        ? { kind: 'user', id: 'user-socket-caller' }
        : { kind: 'agent', id: 'agent-socket-caller' }
      const { operation, input } = (request.params?.command as any).options
      try { return { id: request.id, ok: true, value: await runtime.dispatch(principal, operation, input) } }
      catch (error: any) { return { id: request.id, ok: false, error: { code: error.code, message: error.message } } }
    }, async (env) => {
      let environment = { ...env, RADIUS_AUTOMATION_TOKEN: 'user-transport-token' }
      const run = async (...args: string[]) => JSON.parse((await execFileAsync(cli, ['apps', ...args, '--json'], { env: environment })).stdout)
      const installation = await run('install', join(examples, 'reading-queue'), '--grant', 'queueState')
      assert.equal(typeof installation.id, 'string')
      assert.equal(installation.installation, undefined)
      const instance = await run('call', 'instances.create', '--input', JSON.stringify({ installationId: installation.id, configuration: { title: 'Shared queue' } }))
      const added = await run('invoke', installation.id, 'add', '--app-instance', instance.id, '--input', '{"title":"Saved over the CLI","url":"https://example.com"}', '--idempotency-key', 'socket-save')
      assert.equal(typeof added.id, 'string')
      await runtime.idle()
      assert.equal((await run('run', added.id)).status, 'succeeded')
      const listed = await run('invoke', installation.id, 'list', '--app-instance', instance.id)
      await runtime.idle()
      assert.deepEqual((await run('run', listed.id)).result, { revision: 1, items: [{ title: 'Saved over the CLI', url: 'https://example.com' }] })
      assert.equal(worker.activeWorkerCount, 0)
      const brief = await run('install', join(examples, 'morning-brief'), '--grant', 'activity,generation,reports')
      const briefInstance = await run('call', 'instances.create', '--input', JSON.stringify({ installationId: brief.id, configuration: { title: 'Brief', timeZone: 'America/Los_Angeles' } }))
      assert.deepEqual(await run('call', 'triggers.list', '--input', JSON.stringify({ installationId: brief.id })), [])
      await assert.rejects(run('invoke', brief.id, 'generate', '--app-instance', briefInstance.id), (error: any) => {
        assert.equal(JSON.parse(error.stderr).error.code, 'CAPABILITY_UNAVAILABLE')
        assert.match(JSON.parse(error.stderr).error.message, /agent.run/)
        return true
      })
      assert.deepEqual(await run('call', 'artifacts.list', '--input', JSON.stringify({ installationId: brief.id })), [])
      environment = { ...env, RADIUS_AUTOMATION_TOKEN: 'agent-transport-token' }
      await assert.rejects(run('install', join(examples, 'focus-layout'), '--grant', 'layout'), (error: any) => {
        assert.equal(JSON.parse(error.stderr).error.code, 'PERMISSION_DENIED')
        return true
      })
    })
  } finally {
    await runtime.close()
    await rm(directory, { recursive: true, force: true })
  }
})
