import assert from 'node:assert/strict'
import test from 'node:test'

import {
  decodeChatCursor,
  decodeGroupId,
  decodeTabId,
  decodeWindowId,
  encodeChatCursor,
  encodeGroupId,
  encodeTabId,
  encodeWindowId,
  RADIUS_AUTOMATION_CAPABILITIES,
  RADIUS_AUTOMATION_EVENT_SCHEMA_VERSION,
  RADIUS_MACHINE_PROTOCOL_MIN,
  RADIUS_MACHINE_PROTOCOL_MAX,
} from '../src/protocol.js'

test('public IDs encode canonical identities without a parallel registry', () => {
  assert.equal(decodeTabId(encodeTabId(42)), 42)
  assert.equal(decodeWindowId(encodeWindowId(7)), 7)
  assert.equal(decodeGroupId(encodeGroupId('group/worktree one')), 'group/worktree one')
  assert.equal(decodeTabId('tab_0'), null)
  assert.equal(decodeWindowId('window_nope'), null)
})

test('public capabilities include reusable group creation and tab opening', () => {
  assert.equal(RADIUS_AUTOMATION_EVENT_SCHEMA_VERSION, 1)
  assert.equal(RADIUS_AUTOMATION_CAPABILITIES['events.subscribe'], 1)
  assert.equal(RADIUS_AUTOMATION_CAPABILITIES['groups.create'], 1)
  assert.equal(RADIUS_AUTOMATION_CAPABILITIES['tabs.open'], 1)
  assert.equal(RADIUS_AUTOMATION_CAPABILITIES['tabs.openProjectChat'], 1)
  for (const capability of ['tabs.move', 'groups.move', 'spaces.list', 'spaces.get']) {
    assert.equal(RADIUS_AUTOMATION_CAPABILITIES[capability], 1)
  }
})

test('merged protocol retains Apps v1 alongside Spaces, chat and machine negotiation', () => {
  for (const capability of ['apps.call', 'spaces.list', 'spaces.get', 'tabs.move', 'groups.move', 'chat.cancel', 'chat.events', 'chat.reply', 'chat.send', 'chat.status']) {
    assert.equal(RADIUS_AUTOMATION_CAPABILITIES[capability], 1, capability)
  }
  assert.equal(RADIUS_MACHINE_PROTOCOL_MIN, 1)
  assert.equal(RADIUS_MACHINE_PROTOCOL_MAX, 1)
  assert.deepEqual(decodeChatCursor(encodeChatCursor('turn:one', 7)), { turnId: 'turn:one', seq: 7 })
})
