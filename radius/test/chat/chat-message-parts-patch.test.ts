import assert from 'node:assert/strict'
import test from 'node:test'
import type { ChatMessage } from '@inspector/contracts'
import { encodeChatMessagePartsPatch, applyChatMessagePartsPatch } from '../../src/shared/internal-pages/chat-message-parts-patch'
import type { ChatPageMessagePartsPatch } from '../../src/shared/internal-pages/contracts/chat'

const message = (parts: ChatMessage['parts']): ChatMessage => ({ id: 'reply', role: 'assistant', parts })
const change = (changed: number[], count: number, revision = 2) => ({ revision, previous: revision - 1, start: 1,
  parts: { index: 1, messageId: 'reply', previousPartCount: count, changed } })

test('sparse wire updates preserve every event, text and metadata without mutating earlier snapshots', () => {
  const before = message([{ type: 'text', id: 'text', text: 'hello 🌎' }, { type: 'data-event', data: { nested: ['first'] } }])
  const after = { ...message([{ type: 'text', id: 'text', text: 'hello 🌎 world' }, before.parts[1],
    { type: 'data-event', data: { nested: ['next'], quote: 'all output retained' } }]), metadata: { tokenUsage: { outputTokens: 7 } } } as ChatMessage
  const frozen = structuredClone(before)
  const delta = encodeChatMessagePartsPatch({ revision: 1, index: 1, message: before }, after, change([0], 2), 1)!
  assert.deepEqual(delta.patch.updates, [{ index: 0, baseTextLength: 'hello 🌎'.length, textAppend: ' world' }])
  assert.deepEqual(delta.message.parts, [after.parts[2]])
  assert.deepEqual(applyChatMessagePartsPatch(before, delta.message, delta.patch), after)
  assert.deepEqual(before, frozen)
})

test('arbitrary part replacements and text corrections remain lossless', () => {
  const before = message([{ type: 'text', id: 'a', text: 'answer' }, { type: 'data-event', data: { done: false } }])
  for (const part of [{ type: 'text', id: 'a', text: 'edited' }, { type: 'text', id: 'a', text: 'answer extended', extra: 3 }, { type: 'text', text: 'answer' }]) {
    const after = message([part, { type: 'data-event', data: { done: true } }])
    const delta = encodeChatMessagePartsPatch({ revision: 1, index: 1, message: before }, after, change([0, 1], 2), 1)!
    assert('part' in delta.patch.updates[0])
    assert.deepEqual(applyChatMessagePartsPatch(before, delta.message, delta.patch), after)
  }
})

test('unknown provenance, missed revisions, moved messages and retractions require complete replacement', () => {
  const before = message([{ type: 'text', text: 'old' }]), base = { revision: 1, index: 1, message: before }
  const after = message([...before.parts, { type: 'text', text: 'new' }])
  for (const [old, next, proof, index] of [
    [undefined, after, change([], 1), 1], [base, after, undefined, 1],
    [base, after, change([], 1, 3), 1], [base, after, change([], 2), 1],
    [base, after, change([], 1), 2], [base, { ...after, id: 'another' }, change([], 1), 1],
    [base, message([]), change([], 1), 1], [base, after, change([0, 0], 1), 1],
  ] as const) assert.equal(encodeChatMessagePartsPatch(old, next, proof, index), undefined)
})

test('invalid wire indexes, bases and append lengths reject without modifying the page base', () => {
  const before = message([{ type: 'text', text: 'old' }]), next = message([])
  const valid: ChatPageMessagePartsPatch = { messageId: 'reply', basePartCount: 1, updates: [{ index: 0, baseTextLength: 3, textAppend: ' new' }] }
  for (const patch of [
    { ...valid, messageId: 'foreign' }, { ...valid, basePartCount: 2 },
    { ...valid, updates: [{ index: -1, part: {} }] }, { ...valid, updates: [{ index: 1, part: {} }] },
    { ...valid, updates: [{ index: 0, baseTextLength: 4, textAppend: 'wrong' }] },
    { ...valid, updates: [...valid.updates, ...valid.updates] },
  ]) assert.equal(applyChatMessagePartsPatch(before, next, patch), undefined)
  assert.equal(before.parts[0].text, 'old')
})

test('encoding touches only proven edits and appended parts, never scans the unchanged event prefix', () => {
  const parts: ChatMessage['parts'] = Array.from({ length: 10000 }, (_, i) => ({ type: 'data-event', data: i }))
  parts.push({ type: 'text', id: 'answer', text: 'old' })
  const next = parts.slice(); next[10000] = { type: 'text', id: 'answer', text: 'old new' }
  next.push({ type: 'data-event', data: 'new event' })
  for (const array of [parts, next]) Object.defineProperty(array, 0, { get() { throw Error('Scanned old prefix') } })
  const delta = encodeChatMessagePartsPatch({ revision: 1, index: 1, message: message(parts) }, message(next), change([10000], 10001), 1)!
  assert.equal(delta.patch.updates.length, 1); assert.equal(delta.message.parts.length, 1)
})

test('growing text plus events has linear wire volume and exactly reconstructs the final message', () => {
  let host = message([{ type: 'text', id: 'answer', text: '' }]), page = structuredClone(host)
  let bytes = 0, fullBytes = 0
  for (let revision = 2; revision <= 501; revision++) {
    const text = String(host.parts[0].text) + 'new text '.repeat(32)
    const after = message([{ type: 'text', id: 'answer', text }, ...host.parts.slice(1), { type: 'data-event', data: { seq: revision } }])
    const delta = encodeChatMessagePartsPatch({ revision: revision - 1, index: 1, message: host }, after, change([0], host.parts.length, revision), 1)!
    const wire = JSON.stringify(delta)
    bytes += Buffer.byteLength(wire); fullBytes += Buffer.byteLength(JSON.stringify(after))
    assert(Buffer.byteLength(wire) < 700)
    const delivered = JSON.parse(wire)
    page = applyChatMessagePartsPatch(page, delivered.message, delivered.patch)!
    host = after
  }
  assert.deepEqual(page, host)
  assert(bytes * 100 < fullBytes, 'At least 100x lower wire bytes for this deterministic growing-message fixture')
})
