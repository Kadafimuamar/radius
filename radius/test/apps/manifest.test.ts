/* eslint-disable @typescript-eslint/no-explicit-any -- These adversarial fixtures intentionally violate the manifest and schema types at arbitrary depths. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { APP_JSON_LIMITS, canonicalAppJson, parseAppJson, parseAppManifest, validateAppBundlePath, validateAppSchema, validateAppValue } from '../../src/shared/apps/manifest'

const empty = () => ({ type: 'object', properties: {}, additionalProperties: false })
function manifest(): any {
  return { schemaVersion: 2, apiVersion: 'radius.apps/1', id: 'dev.radius.test', name: 'Test', version: '1.0.0', instances: { mode: 'single', stateSchemaVersion: 1 }, provides: { views: { main: { title: 'Test', entry: 'ui/index.html', placement: 'tab' } } } }
}
function worker(): any {
  const m = manifest(); m.worker = { entry: 'worker.js' }
  m.provides.actions = { run: { title: 'Run', contexts: ['app'], inputSchema: empty(), outputSchema: empty(), requires: [], implementation: { kind: 'handler', export: 'run' } } }
  return m
}

test('strict JSON accepts finite JSON and canonicalizes only data', () => {
  assert.deepEqual(parseAppJson(' {"z":[null,false,12.5e-2],"a":"\\uD83D\\uDE00"} '), { z: [null, false, .125], a: '😀' })
  assert.equal(canonicalAppJson({ z: -0, a: ['😀', true] }), '{"a":["😀",true],"z":0}')
  assert.equal(canonicalAppJson(Object.assign(Object.create(null), { z: 1 })), '{"z":1}')
})

for (const text of [
  '{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '{"child":{"a":1,"a":2}}',
  '{"__proto__":{}}', '{"prototype":1}', '{"constructor":{}}', '{"\\u005f_proto__":1}',
  '1e999', '-1e999', 'NaN', 'Infinity', 'undefined', '01', '-01', '+1', '.1', '1.', '1e',
  '[1,]', '{"a":1,}', '{"a" 1}', '{a:1}', 'true false', 'truex', '', ' ', '\ufeff{}',
  '/*comment*/{}', '"\\uD800"', '"\\uDC00"', '"\ud800"', '"a\nb"', '"\\x20"',
]) test(`strict JSON rejects ${JSON.stringify(text)}`, () => { assert.throws(() => parseAppJson(text)) })

test('strict JSON and canonical serializer bound depth, nodes and bytes', () => {
  assert.throws(() => parseAppJson('['.repeat(34) + '0' + ']'.repeat(34)), /complexity/)
  assert.throws(() => parseAppJson('[' + '0,'.repeat(APP_JSON_LIMITS.nodes) + '0]'), /complexity/)
  assert.throws(() => parseAppJson(' '.repeat(APP_JSON_LIMITS.bytes + 1)), /large/)
  let value: unknown = null
  for (let i = 0; i < 34; i++) value = [value]
  assert.throws(() => canonicalAppJson(value), /complexity/)
})

test('canonical serialization rejects object attacks without invoking accessors/toJSON', () => {
  let calls = 0
  const getter = Object.defineProperty({}, 'x', { enumerable: true, get() { calls++; return 1 } })
  const toJSON = { toJSON() { calls++; return {} } }
  const cycle: any = {}; cycle.self = cycle
  const sparse = Array(2)
  const extra = Object.assign([1], { extra: 2 })
  const hidden = Object.defineProperty({}, 'hidden', { value: 1 })
  for (const v of [getter, toJSON, cycle, sparse, extra, hidden, undefined, Infinity, NaN, 1n, new Date(), new Map(), Object.create({ inherited: 1 }), { [Symbol('key')]: 1 }]) assert.throws(() => canonicalAppJson(v))
  assert.equal(calls, 0)
})

test('minimal schema-2 view manifest gets detached closed defaults', () => {
  const m = manifest(); const parsed = parseAppManifest(m)
  assert.deepEqual(parsed.configurationSchema, empty())
  assert.deepEqual(parsed.requires, {})
  assert.deepEqual(parsed.provides.actions, {})
  m.provides.views.main.entry = '../evil.html'
  assert.equal(parsed.provides.views.main.entry, 'ui/index.html')
})

test('closed schema subset enforces nested values, code-point length, enum/const and defaults', () => {
  const schema = {
    type: 'object', properties: {
      title: { type: 'string', minLength: 1, maxLength: 2, default: 'ok' },
      revision: { type: 'integer', minimum: 0, maximum: 3 },
      items: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string', enum: ['a', 'b'] } },
      flag: { type: 'boolean', const: true }, nil: { type: 'null' },
    }, required: ['title', 'revision', 'items', 'flag', 'nil'], additionalProperties: false,
  }
  validateAppSchema(schema)
  const good = { title: '😀', revision: 1, items: ['a'], flag: true, nil: null }
  validateAppValue(schema, good)
  for (const bad of [{ ...good, unknown: 1 }, { ...good, revision: -1 }, { ...good, revision: 1.1 }, { ...good, revision: 4 }, { ...good, title: '' }, { ...good, title: 'abc' }, { ...good, items: [] }, { ...good, items: ['c'] }, { ...good, flag: false }, { ...good, nil: false }]) assert.throws(() => validateAppValue(schema, bad))
  const input = {}; validateAppValue({ type: 'object', properties: { x: { type: 'string', default: 'x' } }, additionalProperties: false }, input)
  assert.deepEqual(input, {}, 'defaults are annotations, never consent/value insertion')
})

for (const [name, schema] of Object.entries({
  ref: { type: 'string', $ref: 'https://evil/schema' }, regex: { type: 'string', pattern: '(a+)+$' },
  format: { type: 'string', format: 'email' }, union: { type: ['string', 'null'] }, composition: { type: 'string', anyOf: [] },
  openObject: { type: 'object', properties: {} }, additionalSchema: { type: 'object', additionalProperties: { type: 'string' } },
  wrongKeyword: { type: 'string', properties: {} }, missingItems: { type: 'array' },
  unresolvedRequired: { type: 'object', properties: {}, required: ['unknown'], additionalProperties: false },
  duplicateRequired: { type: 'object', properties: { x: { type: 'string' } }, required: ['x', 'x'], additionalProperties: false },
  invalidDefault: { type: 'string', maxLength: 1, default: 'long' }, reversed: { type: 'number', minimum: 2, maximum: 1 },
  invalidEnum: { type: 'string', enum: [1] }, duplicateEnum: { type: 'number', enum: [0, -0] }, inconsistent: { type: 'string', const: 'a', enum: ['b'] },
})) test(`schema rejects ${name}`, () => { assert.throws(() => validateAppSchema(schema)) })

test('schema complexity is bounded independently of general JSON', () => {
  let s: any = { type: 'null' }
  for (let i = 0; i < 13; i++) s = { type: 'array', items: s }
  assert.throws(() => validateAppSchema(s), /complexity/)
  assert.throws(() => validateAppValue({ type: 'string' }, 'x'.repeat(2 * 1024 * 1024)), /byte limit/)
})

const scopes: Record<string, any> = {
  'storage.instance': { instance: 'self' }, 'tabs.read': { target: 'invocation', fields: ['title', 'url'] },
  'tabs.layout': { target: 'invocation' }, 'chat.draft': { target: 'invocation' },
  'activity.read': { source: 'conversation-metadata', fields: ['title', 'createdAt', 'updatedAt'], days: 1 },
  'agent.run': { profile: 'restricted-generation' }, 'artifacts.write': { owner: 'self' },
  'artifacts.read': { owner: 'self' }, 'artifacts.open': { owner: 'self' },
  'events.subscribe': { target: 'self', events: ['instance.state.changed', 'run.completed', 'artifact.created'] },
}
for (const [capability, scope] of Object.entries(scopes)) test(`exact scope for ${capability}; unknown/missing keys denied`, () => {
  const m = manifest(); m.requires = { access: { capability, scope } }
  parseAppManifest(m)
  assert.throws(() => parseAppManifest({ ...m, requires: { access: { capability, scope: { ...scope, optional: true } } } }))
  for (const key of Object.keys(scope)) { const narrower = { ...scope }; delete narrower[key]; assert.throws(() => parseAppManifest({ ...m, requires: { access: { capability, scope: narrower } } })) }
})

test('scope widening, unsupported authority and content extraction fail closed', () => {
  const attacks = [
    ['tabs.read', { target: 'focused', fields: ['title'] }], ['tabs.read', { target: 'invocation', fields: ['content'] }],
    ['tabs.read', { target: 'invocation', fields: ['title', 'title'] }], ['tabs.read', { target: 'invocation', fields: [] }],
    ['storage.instance', { instance: 'all' }], ['artifacts.read', { owner: '*' }], ['agent.run', { profile: 'chat' }],
    ['activity.read', { ...scopes['activity.read'], days: 0 }], ['activity.read', { ...scopes['activity.read'], days: 32 }],
    ['activity.read', { ...scopes['activity.read'], days: 1.5 }], ['activity.read', { ...scopes['activity.read'], fields: ['messages'] }],
    ['events.subscribe', { target: 'self', events: ['*'] }], ['shell.execute', {}],
  ]
  for (const [capability, scope] of attacks) { const m = manifest(); m.requires = { access: { capability, scope } }; assert.throws(() => parseAppManifest(m)) }
  const m = manifest(); m.instances.mode = 'none'; m.requires = { s: { capability: 'storage.instance', scope: scopes['storage.instance'] } }
  assert.throws(() => parseAppManifest(m), /Stateless/)
})

test('manifest rejects unknown semantics, wrong versions, missing references and invalid entries', () => {
  const mutations = [
    (m: any) => m.schemaVersion = 1, (m: any) => m.apiVersion = 'radius.apps/2', (m: any) => m.version = '1.01.0',
    (m: any) => m.version = '1.0.0-01', (m: any) => m.id = '../evil', (m: any) => m.enabled = true,
    (m: any) => m.provides.hooks = {}, (m: any) => m.instances.ambientWorkspace = true,
    (m: any) => m.provides.actions.run.requires = ['missing'], (m: any) => delete m.worker,
    (m: any) => m.worker.entry = 'https://evil/worker.js', (m: any) => m.worker.exec = '/bin/sh',
    (m: any) => m.provides.actions.run.implementation.export = '__proto__',
    (m: any) => m.provides.actions.run.inputSchema = { type: 'string' },
    (m: any) => m.provides.views.main.entry = '../index.html', (m: any) => m.provides = { events: {} },
  ]
  for (const mutate of mutations) { const m = worker(); mutate(m); assert.throws(() => parseAppManifest(m)) }
})

test('trigger input, timing and named event scopes are validated, never enabled by manifest', () => {
  const m = worker(); m.provides.triggers = { daily: { kind: 'schedule', action: 'run', input: {}, suggested: { localTime: '08:30' } } }
  parseAppManifest(m)
  for (const extra of [{ enabled: true }, { action: 'missing' }, { input: { surprise: true } }, { suggested: { localTime: '25:00' } }, { cron: '* * * * *' }]) {
    const bad = structuredClone(m); Object.assign(bad.provides.triggers.daily, extra); assert.throws(() => parseAppManifest(bad))
  }
  m.requires = { ev: { capability: 'events.subscribe', scope: { target: 'self', events: ['artifact.created'] } } }
  m.provides.actions.run.requires = ['ev']
  m.provides.triggers = { onArtifact: { kind: 'event', action: 'run', input: {}, event: 'artifact.created', filter: {} } }
  parseAppManifest(m)
  m.provides.triggers.onArtifact.filter = { installationId: 'other' }; assert.throws(() => parseAppManifest(m))
  m.provides.triggers.onArtifact.filter = {}; m.provides.triggers.onArtifact.event = 'run.completed'; assert.throws(() => parseAppManifest(m))
})

test('restricted agent descriptors require declared generation, own output, and narrow context', () => {
  const m = worker(); delete m.worker
  m.requires = { gen: { capability: 'agent.run', scope: scopes['agent.run'] }, out: { capability: 'artifacts.write', scope: scopes['artifacts.write'] }, activity: { capability: 'activity.read', scope: scopes['activity.read'] } }
  const action = m.provides.actions.run
  action.requires = ['gen', 'out', 'activity']; action.outputSchema = { type: 'object', properties: { artifactId: { type: 'string' } }, required: ['artifactId'], additionalProperties: false }
  action.implementation = { kind: 'agent', prompt: 'prompt.md', profile: 'restricted-generation', context: [{ requirement: 'activity', selector: 'previous-local-day' }], result: 'html-artifact' }
  parseAppManifest(m)
  action.outputSchema.properties.artifactId.minLength = 32
  parseAppManifest(m)
  for (const mutate of [(a: any) => a.requires = ['gen', 'activity'], (a: any) => a.implementation.context[0].requirement = 'gen', (a: any) => a.implementation.context[0].selector = 'all-time', (a: any) => a.implementation.profile = 'unrestricted', (a: any) => a.implementation.tools = ['shell']]) {
    const bad = structuredClone(m); mutate(bad.provides.actions.run); assert.throws(() => parseAppManifest(bad))
  }
})

for (const path of ['../a', '/tmp/a', 'a/../b', 'a//b', './a', 'a\\b', 'https://evil/a', 'a%2fb', 'a?b', 'a#b', 'NUL.txt', 'a.', 'é.js', '__proto__/a', 'x/'.repeat(17) + 'a']) test(`reject path ${path}`, () => assert.throws(() => validateAppBundlePath(path)))
