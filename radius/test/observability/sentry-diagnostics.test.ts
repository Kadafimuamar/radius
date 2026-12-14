import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readSentryDiagnosticUser, writeSentryDiagnosticUser } from '../../src/main/lib/observability/sentry-diagnostic-state.ts'
import {
  isFullSentryDiagnosticsUser,
  sentryDiagnosticTraceSampleRate,
  trackSentryDiagnosticState,
  withSentryDiagnosticFilter,
} from '../../src/shared/observability/sentry-diagnostics.ts'

const diagnosticAccount = { id: 'user_01TESTDIAGNOSTIC0000000000' }

test('full diagnostics matches only configured account IDs', (t) => {
  const previous = process.env.RADIUS_SENTRY_FULL_DIAGNOSTICS_USER_IDS
  process.env.RADIUS_SENTRY_FULL_DIAGNOSTICS_USER_IDS = diagnosticAccount.id
  t.after(() => {
    if (previous === undefined) delete process.env.RADIUS_SENTRY_FULL_DIAGNOSTICS_USER_IDS
    else process.env.RADIUS_SENTRY_FULL_DIAGNOSTICS_USER_IDS = previous
  })
  assert.equal(isFullSentryDiagnosticsUser(diagnosticAccount), true)
  for (const user of [null, undefined, {}, { id: 'Example User' }, { id: diagnosticAccount.id.toLowerCase() }, { id: 'other' }]) {
    assert.equal(isFullSentryDiagnosticsUser(user), false)
  }
  delete process.env.RADIUS_SENTRY_FULL_DIAGNOSTICS_USER_IDS
  assert.equal(isFullSentryDiagnosticsUser(diagnosticAccount), false)
})

test('diagnostic sampling overrides dropped parents while normal accounts inherit unchanged', () => {
  const inherit = (rate: number) => rate / 2
  assert.equal(sentryDiagnosticTraceSampleRate(true, 0.3, () => 0), 1)
  assert.equal(sentryDiagnosticTraceSampleRate(false, 0.3, () => 0), 0)
  assert.equal(sentryDiagnosticTraceSampleRate(false, 0.3, inherit), 0.15)
  assert.equal(sentryDiagnosticTraceSampleRate(false, 1, inherit), 0.5)
})

test('ordinary noise and dedupe filters are bypassed only while diagnostics is active', () => {
  let active = false
  const event = { message: 'net::ERR_CONNECTION_REFUSED' }
  for (const name of ['EventFilters', 'InboundFilters', 'Dedupe']) {
    const integration = { name, processEvent: (value: typeof event) => { assert.equal(value, event); return null } }
    const wrapped = withSentryDiagnosticFilter(integration, () => active)
    assert.equal(wrapped.processEvent(event), null)
    active = true
    assert.equal(wrapped.processEvent(event), event)
    active = false
    assert.equal(wrapped.processEvent(event), null)
  }
  const privacy = { name: 'PrivacyFilter', processEvent: () => null }
  assert.equal(withSentryDiagnosticFilter(privacy, () => true), privacy)
})

test('explicit chat failures bypass noise filters while retaining dedupe', () => {
  const event = { message: 'Failed to fetch', tags: { component: 'chat', failureStage: 'stream' },
    fingerprint: ['chat-agent-error', 'Error', '', 'Failed to fetch'] }
  for (const name of ['EventFilters', 'InboundFilters', 'Dedupe']) {
    const integration = { name, processEvent: (value: unknown) => { assert.equal(typeof value, 'object'); return null } }
    const wrapped = withSentryDiagnosticFilter(integration, () => false)
    assert.equal(wrapped.processEvent(event), name === 'Dedupe' ? null : event)
    assert.equal(wrapped.processEvent({ ...event, fingerprint: undefined }), null)
    assert.equal(wrapped.processEvent({ ...event, tags: { component: 'other' } }), null)
  }
})

test('a late initial session cannot re-enable diagnostics after sign-out', async () => {
  let resolve!: (value: boolean) => void
  let changed!: (value: boolean) => void
  const updates: boolean[] = []
  trackSentryDiagnosticState({
    getState: () => new Promise((accept) => { resolve = accept }),
    onChanged: (callback) => { changed = callback; return () => {} },
  }, (value) => updates.push(value))
  await Promise.resolve()
  changed(false)
  resolve(true)
  await new Promise(setImmediate)
  assert.deepEqual(updates, [false])
  changed(true)
  changed(false)
  assert.deepEqual(updates, [false, true, false])
})

test('diagnostic lookup failure disables diagnostics and disposed lookups are ignored', async () => {
  const updates: boolean[] = []
  trackSentryDiagnosticState({
    getState: async () => { throw new Error('auth unavailable') },
    onChanged: () => () => {},
  }, (value) => updates.push(value))
  await new Promise(setImmediate)
  assert.deepEqual(updates, [false])
  const dispose = trackSentryDiagnosticState({
    getState: async () => true,
    onChanged: () => () => {},
  }, (value) => updates.push(value))
  dispose()
  await new Promise(setImmediate)
  assert.deepEqual(updates, [false])
})

test('startup state persists only the allowlisted ID and is cleared when the account changes', (t) => {
  const previous = process.env.RADIUS_SENTRY_FULL_DIAGNOSTICS_USER_IDS
  process.env.RADIUS_SENTRY_FULL_DIAGNOSTICS_USER_IDS = diagnosticAccount.id
  const userData = mkdtempSync(join(tmpdir(), 'sentry-diagnostic-state-'))
  t.after(() => {
    if (previous === undefined) delete process.env.RADIUS_SENTRY_FULL_DIAGNOSTICS_USER_IDS
    else process.env.RADIUS_SENTRY_FULL_DIAGNOSTICS_USER_IDS = previous
    rmSync(userData, { recursive: true, force: true })
  })
  assert.equal(readSentryDiagnosticUser(userData), null)
  writeSentryDiagnosticUser(userData, diagnosticAccount)
  assert.deepEqual(readSentryDiagnosticUser(userData), diagnosticAccount)
  assert.deepEqual(JSON.parse(readFileSync(join(userData, 'sentry-diagnostic-user.json'), 'utf8')), diagnosticAccount)
  writeSentryDiagnosticUser(userData, { id: 'other' })
  assert.equal(readSentryDiagnosticUser(userData), null)
  writeFileSync(join(userData, 'sentry-diagnostic-user.json'), '{invalid')
  assert.equal(readSentryDiagnosticUser(userData), null)
  writeFileSync(join(userData, 'sentry-diagnostic-user.json'), JSON.stringify({ id: 'other' }))
  assert.equal(readSentryDiagnosticUser(userData), null)
})

test('consecutive main Claude failures with the same fingerprint remain countable', () => {
  const dedupe = withSentryDiagnosticFilter({ name: 'Dedupe', processEvent: (value: unknown) => { assert.equal(typeof value, 'object'); return null } }, () => false)
  const event = { tags: { component: 'agent-harness-failure', provider: 'claude-code' }, extra: { runId: 'second' } }
  assert.equal(dedupe.processEvent(event), event)
  assert.equal(dedupe.processEvent({ tags: { component: 'other', provider: 'claude-code' } }), null)
})
