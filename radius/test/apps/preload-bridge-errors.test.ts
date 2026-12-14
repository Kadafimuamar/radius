import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { types } from 'node:util'
import { createContext, runInContext } from 'node:vm'
import ts from 'typescript'

const variants = [
  { file: 'apps', namespace: 'radiusApp', channel: 'radius:apps:view', methods: ['describe', 'invoke', 'getRun', 'events',
    'getInstance', 'listRuns', 'cancelRun', 'listArtifacts', 'openArtifact', 'listTriggers'] },
  { file: 'apps-admin', namespace: 'radiusAppsAdmin', channel: 'radius:apps:admin', methods: ['call'] },
] as const
type Variant = typeof variants[number]
type Request = Record<string, unknown>
type Api = Record<string, (...args: unknown[]) => Promise<unknown>>
const unavailable = { code: 'CAPABILITY_UNAVAILABLE', message: 'App bridge is unavailable' }
const compile = (path: string) => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const helperSource = compile('../../src/shared/apps/bridge-reply.ts')
const sources = new Map(variants.map(variant => [variant.file, compile(`../../src/preload/${variant.file}.ts`)]))

// Execute the actual preload/helper in an isolated JS realm with only their
// existing Electron imports. This is a focused unit harness, not native proof.
function fixture(variant: Variant, host: (request: Request) => unknown, isMainFrame = true) {
  const context = createContext({ process: Object.freeze({ isMainFrame }) })
  const parse = runInContext('(text) => JSON.parse(text)', context) as (text: string) => unknown
  const calls: { channel: string; request: Request }[] = []
  const exposures: Record<string, Api> = {}
  const imports: string[] = []
  const load = (source: string, require: (name: string) => unknown) => {
    const exports = runInContext('({})', context)
    runInContext(`(function(exports, require) { ${source}\n})`, context)(exports, require)
    return exports
  }
  const helper = load(helperSource, () => assert.fail('shared helper must have no runtime dependencies'))
  load(sources.get(variant.file)!, name => {
    imports.push(name)
    if (name === '../shared/apps/bridge-reply') return helper
    assert.equal(name, 'electron', 'no additional preload dependencies or authority')
    return {
      contextBridge: { exposeInMainWorld(namespace: string, api: Api) {
        assert.equal(exposures[namespace], undefined)
        exposures[namespace] = api
      } },
      ipcRenderer: { invoke(channel: string, request: Request) {
        calls.push({ channel, request: structuredClone(request) })
        // Match IPC's plain-data delivery into the receiving realm. Transport
        // exceptions deliberately stay exceptions so the preload must sanitize.
        return Promise.resolve(host(request)).then(reply => reply === undefined ? undefined : parse(JSON.stringify(reply)))
      } },
    }
  })
  return { variant, api: exposures[variant.namespace], exposures, calls, imports }
}

function invoke(f: ReturnType<typeof fixture>): Promise<unknown> {
  return f.variant.file === 'apps' ? f.api.invoke('missing-action', {}) : f.api.call('apps.missing', {})
}

async function rejectsRecord(promise: Promise<unknown>, expected = unavailable): Promise<void> {
  await assert.rejects(promise, (reason: unknown) => {
    assert.equal(types.isNativeError(reason), false, 'contextBridge would strip the code on a native Error')
    assert.equal(Object.isFrozen(reason), true)
    assert.deepEqual(Reflect.ownKeys(reason as object), ['code', 'message'])
    // A data-only cross-realm copy preserves code; this does not simulate or
    // claim validation of Electron's real contextBridge implementation.
    assert.deepEqual(structuredClone(reason), expected)
    assert.deepEqual(JSON.parse(JSON.stringify(reason)), expected)
    return true
  })
}

for (const variant of variants) {
  test(`${variant.file}: exposes only its named frozen facade, with no subframe bridge`, () => {
    const f = fixture(variant, () => assert.fail('loading a preload must not send IPC'))
    assert.deepEqual(Object.keys(f.exposures), [variant.namespace])
    assert.deepEqual(Object.keys(f.api), [...variant.methods])
    assert.equal(Object.isFrozen(f.api), true)
    assert.deepEqual(f.imports.sort(), ['../shared/apps/bridge-reply', 'electron'])
    assert.deepEqual(f.calls, [])
    const subframe = fixture(variant, () => assert.fail('subframes cannot send IPC'), false)
    assert.deepEqual(subframe.exposures, {})
    assert.deepEqual(subframe.calls, [])
  })

  test(`${variant.file}: success values and the one-hello private nonce flow are unchanged`, async () => {
    const values = [null, false, 0, '', { nested: ['result'] }]
    let index = 0
    const f = fixture(variant, request => ({ ok: true, value: request.method === 'hello' ? { nonce: 'host-only' } : values[index++] }))
    const results = await Promise.all(values.map(() => invoke(f)))
    assert.deepEqual(structuredClone(results), values)
    assert.equal(f.calls.filter(call => call.request.method === 'hello').length, 1)
    assert.deepEqual(f.calls[0], { channel: variant.channel, request: { method: 'hello' } })
    for (const call of f.calls.slice(1)) {
      assert.equal(call.channel, variant.channel)
      assert.equal(call.request.nonce, 'host-only')
      assert.deepEqual(Object.keys(call.request).sort(), variant.file === 'apps'
        ? ['action', 'input', 'method', 'nonce'] : ['input', 'method', 'nonce', 'operation'])
    }
    assert.equal('nonce' in f.api, false)
  })

  test(`${variant.file}: unknown actions and all standard admission errors keep their code`, async () => {
    for (const code of ['NOT_FOUND', 'INVALID_ARGUMENT', 'PERMISSION_DENIED', 'TARGET_EXPIRED', 'LIMIT_EXCEEDED',
      'APP_DISABLED', 'STALE_RELEASE', 'INCOMPATIBLE_API', 'IDEMPOTENCY_CONFLICT', 'CAPABILITY_UNAVAILABLE',
      'USER_ACTION_REQUIRED', 'CANCELLED', 'DEADLINE_EXCEEDED', 'EFFECT_UNKNOWN']) {
      const error = { code, message: `Public admission failure: ${code}` }
      const f = fixture(variant, request => request.method === 'hello'
        ? { ok: true, value: { nonce: 'host-only' } } : { ok: false, error })
      await rejectsRecord(invoke(f), error)
      assert.equal(f.calls.length, 2)
    }
  })

  test(`${variant.file}: rejected hello retains its code and never issues or retries an action`, async () => {
    const error = { code: 'PERMISSION_DENIED', message: 'Sender is not an app view' }
    const f = fixture(variant, () => ({ ok: false, error }))
    await Promise.all([rejectsRecord(invoke(f), error), rejectsRecord(invoke(f), error)])
    await rejectsRecord(invoke(f), error)
    assert.deepEqual(f.calls, [{ channel: variant.channel, request: { method: 'hello' } }])
  })

  test(`${variant.file}: malformed hello is sanitized and cannot admit or retry a document`, async () => {
    for (const reply of [undefined, null, { ok: true }, { ok: 'true', value: { nonce: 'invalid' } },
      ...[null, {}, { nonce: 1 }, { nonce: null }].map(value => ({ ok: true, value }))]) {
      const f = fixture(variant, () => reply)
      await rejectsRecord(invoke(f))
      await rejectsRecord(invoke(f))
      assert.deepEqual(f.calls, [{ channel: variant.channel, request: { method: 'hello' } }])
    }
  })

  test(`${variant.file}: synchronous and rejected transport exceptions cannot leak or forge a code`, async () => {
    const secret = 'PRIVATE transport stack /profile/path:42'
    for (const phase of ['hello', 'action']) {
      for (const failure of [new Error(secret), Object.assign(new Error(secret), { code: 'NOT_FOUND', cause: secret }),
        { code: 'PERMISSION_DENIED', message: secret }, secret, undefined]) {
        for (const synchronous of [false, true]) {
          const f = fixture(variant, request => {
            if (phase === 'action' && request.method === 'hello') return { ok: true, value: { nonce: 'host-only' } }
            if (synchronous) throw failure
            return Promise.reject(failure)
          })
          await rejectsRecord(invoke(f))
          assert.equal(f.calls.length, phase === 'hello' ? 1 : 2)
        }
      }
    }
  })

  test(`${variant.file}: malformed and internal action replies use the sanitized fallback`, async () => {
    const secret = 'PRIVATE exception stack'
    for (const reply of [undefined, null, { ok: true }, { ok: 'yes', value: secret },
      { ok: false, error: { code: 'INTERNAL_ERROR', message: secret } },
      { ok: false, error: { code: 'UNKNOWN', message: secret } },
      { ok: false, error: { code: 'NOT_FOUND', message: 1 } },
      { ok: false, error: { code: 'NOT_FOUND', message: 'x'.repeat(1025) } },
      { ok: false, error: { code: 'NOT_FOUND', message: 'Public', stack: secret } }]) {
      const f = fixture(variant, request => request.method === 'hello'
        ? { ok: true, value: { nonce: 'host-only' } } : reply)
      await rejectsRecord(invoke(f))
      assert.equal(f.calls.length, 2)
    }
  })

  test(`${variant.file}: actions wait for admission and caller data cannot replace envelope identity`, async () => {
    let admit!: (reply: unknown) => void
    const hello = new Promise(resolve => { admit = resolve })
    const f = fixture(variant, request => request.method === 'hello' ? hello : { ok: true, value: null })
    const input = { nonce: 'forged', installationId: 'other', grants: ['all'] }
    const pending = variant.file === 'apps'
      ? f.api.invoke('list', input, { contextHandle: 'captured-context', nonce: 'forged', principal: 'user' })
      : f.api.call('apps.describe', input)
    const other = invoke(f)
    assert.deepEqual(f.calls, [{ channel: variant.channel, request: { method: 'hello' } }])
    admit({ ok: true, value: { nonce: 'host-only' } })
    await Promise.all([pending, other])
    assert.deepEqual(f.calls[1], { channel: variant.channel, request: variant.file === 'apps'
      ? { method: 'invoke', action: 'list', input, contextHandle: 'captured-context', nonce: 'host-only' }
      : { method: 'call', operation: 'apps.describe', input, nonce: 'host-only' } })
    assert.equal(f.calls.length, 3)
  })
}

test('app facade keeps describe/getRun/events routing and does not share admission between documents', async () => {
  const fixtures = ['first-document', 'second-document'].map(nonce => fixture(variants[0], request => ({
    ok: true, value: request.method === 'hello' ? { nonce } : request.method,
  })))
  for (const [index, f] of fixtures.entries()) {
    assert.equal(await f.api.describe(), 'describe')
    assert.equal(await f.api.getRun('run-owned'), 'getRun')
    assert.equal(await f.api.events(), 'events')
    assert.equal(await f.api.events(17), 'events')
    const nonce = index === 0 ? 'first-document' : 'second-document'
    assert.deepEqual(f.calls.map(call => call.request), [
      { method: 'hello' }, { method: 'describe', nonce },
      { method: 'getRun', runId: 'run-owned', nonce },
      { method: 'events', after: 0, nonce }, { method: 'events', after: 17, nonce },
    ])
  }
})

const lifecycleRoutes = [
  { method: 'getInstance', args: [], fields: {} },
  { method: 'listRuns', args: [], fields: {} },
  { method: 'cancelRun', args: ['run-owned'], fields: { runId: 'run-owned' } },
  { method: 'listArtifacts', args: [], fields: {} },
  { method: 'openArtifact', args: ['artifact-owned'], fields: { artifactId: 'artifact-owned' } },
  { method: 'listTriggers', args: [], fields: {} },
]

test('lifecycle methods route only named fields and share one private document nonce', async () => {
  const f = fixture(variants[0], request => ({ ok: true, value: request.method === 'hello' ? { nonce: 'lifecycle-document' } : request.method }))
  const forged = { installationId: 'other', instanceId: 'other', principal: { kind: 'user' }, nonce: 'forged', operation: 'apps.grants' }
  for (const route of lifecycleRoutes) {
    assert.equal(await f.api[route.method](...route.args, forged), route.method)
  }
  assert.deepEqual(f.calls, [
    { channel: variants[0].channel, request: { method: 'hello' } },
    ...lifecycleRoutes.map(route => ({ channel: variants[0].channel,
      request: { method: route.method, ...route.fields, nonce: 'lifecycle-document' } })),
  ])
})

for (const route of lifecycleRoutes) {
  test(`${route.method}: lifecycle admission and runtime errors remain frozen code/message records`, async () => {
    for (const code of ['NOT_FOUND', 'INVALID_ARGUMENT', 'PERMISSION_DENIED', 'TARGET_EXPIRED', 'APP_DISABLED', 'CAPABILITY_UNAVAILABLE']) {
      const error = { code, message: `${route.method} rejected: ${code}` }
      const f = fixture(variants[0], request => request.method === 'hello'
        ? { ok: true, value: { nonce: 'lifecycle-document' } } : { ok: false, error })
      await rejectsRecord(f.api[route.method](...route.args), error)
      assert.deepEqual(f.calls.map(call => call.request), [
        { method: 'hello' }, { method: route.method, ...route.fields, nonce: 'lifecycle-document' },
      ])
    }
    const f = fixture(variants[0], request => {
      if (request.method === 'hello') return { ok: true, value: { nonce: 'lifecycle-document' } }
      throw new Error('PRIVATE transport failure')
    })
    await rejectsRecord(f.api[route.method](...route.args))
  })
}
