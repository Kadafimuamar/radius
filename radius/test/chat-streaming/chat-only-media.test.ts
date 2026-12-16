import assert from 'node:assert/strict'
import test from 'node:test'
import { createChatOnlyMediaLoad } from './fixtures/chat-only-media-probe.mjs'

test('chat media control requires explicit isolated STUN and does not silently add browser load', () => {
  assert.throws(() => createChatOnlyMediaLoad({}), /Missing explicit local STUN/)
  const report: { chatOnlyMedia?: { scope: string; passed: boolean; samples: unknown[] } } = {}
  const load = createChatOnlyMediaLoad({ report, stun: { url: 'stun:127.0.0.1:12345' } })
  assert.deepEqual(Object.keys(load), ['prepare', 'interleave', 'verify', 'diagnose', 'cleanup'])
  assert.equal(report.chatOnlyMedia?.passed, false)
  assert.deepEqual(report.chatOnlyMedia?.samples, [])
  assert.match(report.chatOnlyMedia!.scope, /No bulk website tabs, download, document edits or Space changes/)
})
