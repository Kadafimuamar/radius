import assert from 'node:assert/strict'
import { test } from 'node:test'
import { types } from 'node:util'
import { appBridgeDocumentNonce, appBridgeUnavailable, unwrapAppBridgeReply } from '../../src/shared/apps/bridge-reply'

const unavailable = { code: 'CAPABILITY_UNAVAILABLE', message: 'App bridge is unavailable' }
const codes = [
  'INVALID_ARGUMENT', 'NOT_FOUND', 'INCOMPATIBLE_API', 'PERMISSION_DENIED',
  'TARGET_EXPIRED', 'CAPABILITY_UNAVAILABLE', 'APP_DISABLED', 'STALE_RELEASE',
  'IDEMPOTENCY_CONFLICT', 'LIMIT_EXCEEDED', 'USER_ACTION_REQUIRED', 'CANCELLED',
  'DEADLINE_EXCEEDED', 'EFFECT_UNKNOWN', 'CONFLICT', 'CORRUPT_STATE',
  'INCOMPATIBLE_STATE', 'INVALID_PATH', 'REVISION_CONFLICT', 'RUNTIME_IN_USE',
  'RUN_CONFLICT', 'STALE_TRIGGER',
]

function rejectsRecord(run: () => unknown, expected = unavailable): void {
  assert.throws(run, (reason: unknown) => {
    assert.equal(types.isNativeError(reason), false)
    assert.equal(Object.getPrototypeOf(reason), Object.prototype)
    assert.equal(Object.isFrozen(reason), true)
    assert.deepEqual(Reflect.ownKeys(reason as object), ['code', 'message'])
    assert.deepEqual(reason, expected)
    assert.deepEqual(structuredClone(reason), expected)
    assert.deepEqual(JSON.parse(JSON.stringify(reason)), expected)
    return true
  })
}

test('all contract codes reject with frozen serializable data, never native Error identity', () => {
  for (const code of codes) {
    const error = { code, message: `Admission rejected: ${code}` }
    rejectsRecord(() => unwrapAppBridgeReply({ ok: false, error }), error)
    assert.equal(Object.isFrozen(error), false, 'the host reply must not be mutated')
  }
  const error = { code: 'NOT_FOUND', message: 'x'.repeat(1024) }
  rejectsRecord(() => unwrapAppBridgeReply({ ok: false, error }), error)
})

test('successful values including falsy and undefined are returned unchanged', () => {
  for (const value of [undefined, null, false, true, 0, '', 'ok', [], { nested: ['value'] }]) {
    assert.equal(unwrapAppBridgeReply({ ok: true, value }), value)
  }
  assert.equal(unwrapAppBridgeReply(Object.assign(Object.create(null), { ok: true, value: 1 })), 1)
})

test('malformed or internal replies use a fixed fallback without exception fields', () => {
  const secret = 'PRIVATE transport diagnostic /profile/path:42'
  const error = { code: 'NOT_FOUND', message: 'Missing action' }
  const malformed = [
    undefined, null, true, 1, secret, [], new Error(secret),
    {}, { ok: true }, { ok: 'true', value: secret }, { ok: 1, value: secret },
    { ok: true, value: null, error }, { ok: false }, { ok: false, value: secret },
    { ok: false, error: null }, { ok: false, error: secret },
    { ok: false, error: new Error(secret) },
    { ok: false, error: Object.assign(new Error(secret), { code: 'NOT_FOUND' }) },
    ...[undefined, null, false, 1, {}, '', 'not_found', 'UNKNOWN_CODE', 'X'.repeat(65), 'INTERNAL_ERROR']
      .map(code => ({ ok: false, error: { code, message: secret } })),
    ...[undefined, null, false, 1, {}, new Error(secret), '', 'x'.repeat(1025)]
      .map(message => ({ ok: false, error: { code: 'NOT_FOUND', message } })),
    { ok: false, error: { ...error, stack: secret } },
    { ok: false, error: { ...error, cause: secret } },
    { ok: false, error: { ...error, [Symbol('private')]: secret } },
    Object.create({ ok: true, value: secret }),
    { ok: false, error: Object.create(error) },
    Object.defineProperty({ value: secret }, 'ok', { value: true }),
  ]
  for (const reply of malformed) rejectsRecord(() => unwrapAppBridgeReply(reply))
})

test('normalization never executes getters or coercion and contains reflection exceptions', () => {
  let reads = 0
  const unexpected = () => { reads++; throw new Error('PRIVATE getter diagnostic') }
  const revoked = Proxy.revocable({}, {})
  revoked.revoke()
  for (const reply of [
    { get ok() { return unexpected() }, value: 1 },
    { ok: false, get error() { return unexpected() } },
    { ok: false, error: { get code() { return unexpected() }, message: 'message' } },
    { ok: false, error: { code: 'NOT_FOUND', get message() { return unexpected() } } },
    { ok: false, error: { code: 'NOT_FOUND', message: { toString: unexpected } } },
    revoked.proxy,
    new Proxy({}, { ownKeys() { throw new Error('PRIVATE reflection diagnostic') } }),
  ]) rejectsRecord(() => unwrapAppBridgeReply(reply))
  assert.equal(reads, 0)
})

test('fallback records are fresh, immutable, and contain only bounded public strings', () => {
  const first = appBridgeUnavailable(), second = appBridgeUnavailable()
  assert.notEqual(first, second)
  assert.deepEqual(first, unavailable)
  assert.throws(() => Object.assign(first, { code: 'PERMISSION_DENIED' }), TypeError)
  assert.deepEqual(second, unavailable)
})

test('nonce decoding preserves the host string and rejects malformed admission as data', () => {
  assert.equal(appBridgeDocumentNonce({ nonce: 'host-owned-nonce' }), 'host-owned-nonce')
  let reads = 0
  for (const value of [
    undefined, null, {}, [], 'nonce', { nonce: null }, { nonce: 1 },
    Object.create({ nonce: 'inherited' }), { nonce: 'value', extra: true },
    { get nonce() { reads++; throw new Error('PRIVATE nonce diagnostic') } },
    new Proxy({}, { getPrototypeOf() { throw new Error('PRIVATE reflection diagnostic') } }),
  ]) rejectsRecord(() => appBridgeDocumentNonce(value))
  assert.equal(reads, 0)
})
