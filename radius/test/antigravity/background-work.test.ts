import assert from 'node:assert/strict'
import test from 'node:test'

import { AntigravityBackgroundWork } from '../../src/main/lib/antigravity/background-work.ts'

test('a turn whose command already settled still waits for the usage update that ends it', async () => {
  const background = new AntigravityBackgroundWork()
  background.update({ sessionUpdate: 'tool_call', toolCallId: 'exec', title: 'Run sample command', kind: 'execute', status: 'in_progress' })
  background.update({ sessionUpdate: 'tool_call_update', toolCallId: 'exec', status: 'completed' })
  const pending = background.wait()
  assert.ok(pending, 'the follow-up reply has not arrived yet')
  let settled = false
  void pending.then(() => { settled = true })
  background.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } })
  await new Promise(setImmediate)
  assert.equal(settled, false)
  background.update({ sessionUpdate: 'usage_update', size: 1000, used: 1 })
  await pending
  assert.equal(background.wait(), undefined, 'nothing left to wait for after the usage update')
})

test('a turn with no background command does not wait', () => {
  const background = new AntigravityBackgroundWork()
  background.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } })
  assert.equal(background.wait(), undefined)
})
