import assert from 'node:assert/strict'
import test from 'node:test'

import type { ChatConversationOpenFromHistoryRequest } from '../../src/shared/chat/history-contracts.ts'
import { createPendingOpenChatFromHistoryQueue } from '../../src/preload/lib/pending-open-chat-from-history-queue.ts'

function historyEntry(
  conversationId: string,
  title = conversationId,
): ChatConversationOpenFromHistoryRequest {
  return { conversationId, title } as ChatConversationOpenFromHistoryRequest
}

test('retains startup history opens until the renderer subscribes', () => {
  const queue = createPendingOpenChatFromHistoryQueue()
  const received: string[] = []

  queue.receive(historyEntry('chat-a'))
  queue.receive(historyEntry('chat-b'))
  queue.subscribe((request) => received.push(request.conversationId))

  assert.deepEqual(received, ['chat-a', 'chat-b'])
})

test('delivers retained requests once, then forwards live requests', () => {
  const queue = createPendingOpenChatFromHistoryQueue()
  const first: string[] = []
  const second: string[] = []

  queue.receive(historyEntry('queued'))
  const unsubscribe = queue.subscribe((request) => first.push(request.conversationId))
  queue.subscribe((request) => second.push(request.conversationId))
  queue.receive(historyEntry('live'))
  unsubscribe()
  queue.receive(historyEntry('after-unsubscribe'))

  assert.deepEqual(first, ['queued', 'live'])
  assert.deepEqual(second, ['live', 'after-unsubscribe'])
})

test('queues again after the last subscriber unmounts and replays on resubscribe', () => {
  const queue = createPendingOpenChatFromHistoryQueue()
  const firstMount: string[] = []
  const secondMount: string[] = []

  const unmount = queue.subscribe((request) => firstMount.push(request.conversationId))
  queue.receive(historyEntry('while-mounted'))
  unmount()
  queue.receive(historyEntry('while-unmounted'))
  queue.subscribe((request) => secondMount.push(request.conversationId))

  assert.deepEqual(firstMount, ['while-mounted'])
  assert.deepEqual(secondMount, ['while-unmounted'])
})

test('collapses repeated requests for one conversation to the newest payload', () => {
  const queue = createPendingOpenChatFromHistoryQueue()
  const received: ChatConversationOpenFromHistoryRequest[] = []

  queue.receive(historyEntry('chat-a', 'old title'))
  queue.receive(historyEntry('chat-b'))
  queue.receive(historyEntry('chat-a', 'new title'))
  queue.subscribe((request) => received.push(request))

  assert.deepEqual(
    received.map((request) => [request.conversationId, request.title]),
    [['chat-b', 'chat-b'], ['chat-a', 'new title']],
  )
})

test('does not collapse live requests once a subscriber exists', () => {
  const queue = createPendingOpenChatFromHistoryQueue()
  const received: string[] = []

  queue.subscribe((request) => received.push(request.conversationId))
  queue.receive(historyEntry('chat-a'))
  queue.receive(historyEntry('chat-a'))

  assert.deepEqual(received, ['chat-a', 'chat-a'])
})

test('keeps the newest distinct conversations when the cap overflows', () => {
  const queue = createPendingOpenChatFromHistoryQueue(2)
  const received: string[] = []

  queue.receive(historyEntry('oldest'))
  queue.receive(historyEntry('middle'))
  queue.receive(historyEntry('newest'))
  queue.subscribe((request) => received.push(request.conversationId))

  assert.deepEqual(received, ['middle', 'newest'])
})

test('stays bounded across an extended period without a subscriber', () => {
  const queue = createPendingOpenChatFromHistoryQueue()
  const received: string[] = []

  for (let index = 0; index < 10_000; index += 1) {
    queue.receive(historyEntry(`chat-${index % 500}`))
  }
  queue.subscribe((request) => received.push(request.conversationId))

  assert.equal(received.length, 32)
  assert.deepEqual(received, Array.from({ length: 32 }, (_, offset) => `chat-${468 + offset}`))
})

test('ignores invalid payloads', () => {
  const queue = createPendingOpenChatFromHistoryQueue()
  const received: string[] = []

  queue.receive(undefined)
  queue.receive(null)
  queue.receive(historyEntry(''))
  queue.subscribe((request) => received.push(request.conversationId))

  assert.deepEqual(received, [])
})
