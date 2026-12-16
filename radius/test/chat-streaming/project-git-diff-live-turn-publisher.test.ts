import assert from 'node:assert/strict'
import test from 'node:test'


import {
  projectGitDiffLiveTurnUpdateFromCompletion,
  subscribeProjectGitDiffLiveTurnUpdates,
} from '../../src/renderer/features/chat/host/project-git-diff-live-turn-publisher.ts'
import {
  browserShellRadiusTurnStore,
  type BrowserShellRadiusTurnCompletion,
} from '../../src/renderer/features/chat/host/browser-shell-radius-turn-store.ts'

function completion(overrides: Partial<BrowserShellRadiusTurnCompletion> = {}): BrowserShellRadiusTurnCompletion {
  return {
    scopeId: 'scope-a',
    sessionId: 'session-a',
    conversationId: 'conversation-a',
    projectPath: '/repo/a',
    turnId: 'turn-2',
    turnIndex: 2,
    hasFileChanges: true,
    ...overrides,
  }
}

test('host completion publisher emits only turns with file changes', () => {
  assert.deepEqual(projectGitDiffLiveTurnUpdateFromCompletion(completion()), {
    conversationId: 'conversation-a',
    projectPath: '/repo/a',
    turnId: 'turn-2',
    turnIndex: 2,
  })
  assert.equal(
    projectGitDiffLiveTurnUpdateFromCompletion(completion({ turnId: 'turn-3', turnIndex: 3, hasFileChanges: false })),
    null,
  )
})

test('turn store emits host completion metadata once when a turn ends', () => {
  const received: BrowserShellRadiusTurnCompletion[] = []
  const off = browserShellRadiusTurnStore.subscribeTurnCompleted((value) => received.push(value))
  try {
    browserShellRadiusTurnStore.beginTurn({
      scopeId: 'completion-test-scope',
      sessionId: 'completion-test-session',
      conversationId: 'completion-test-conversation',
      projectPath: '/repo/completion-test',
      turnId: 'completion-test-turn',
      requestId: 'completion-test-request',
      activeTurnIndex: 4,
    })
    browserShellRadiusTurnStore.endTurn({
      scopeId: 'completion-test-scope',
      sessionId: 'completion-test-session',
      turnId: 'completion-test-turn',
      end: { ok: true, completion: { hasFileChanges: true, reply: null } },
    })
    browserShellRadiusTurnStore.endTurn({
      scopeId: 'completion-test-scope',
      sessionId: 'completion-test-session',
      turnId: 'completion-test-turn',
      end: { ok: true, completion: { hasFileChanges: true, reply: null } },
    })
  } finally {
    off()
    browserShellRadiusTurnStore.resetSession('completion-test-scope', 'completion-test-session')
  }

  assert.equal(received.length, 1)
  assert.deepEqual(received[0], {
    scopeId: 'completion-test-scope',
    sessionId: 'completion-test-session',
    conversationId: 'completion-test-conversation',
    projectPath: '/repo/completion-test',
    turnId: 'completion-test-turn',
    turnIndex: 4,
    hasFileChanges: true,
  })
})

test('host publisher replays the latest completion when a diff surface mounts later', () => {
  const initialUpdates: Array<{ turnId: string }> = []
  const offInitial = subscribeProjectGitDiffLiveTurnUpdates((update) => {
    if (update.conversationId === 'replay-test-conversation') initialUpdates.push(update)
  })
  try {
    browserShellRadiusTurnStore.beginTurn({
      scopeId: 'replay-test-scope',
      sessionId: 'replay-test-session',
      conversationId: 'replay-test-conversation',
      projectPath: '/repo/replay-test',
      turnId: 'replay-test-turn',
      requestId: 'replay-test-request',
      activeTurnIndex: 5,
    })
    browserShellRadiusTurnStore.endTurn({
      scopeId: 'replay-test-scope',
      sessionId: 'replay-test-session',
      turnId: 'replay-test-turn',
      end: { ok: true, completion: { hasFileChanges: true, reply: null } },
    })
  } finally {
    offInitial()
    browserShellRadiusTurnStore.resetSession('replay-test-scope', 'replay-test-session')
  }

  const replayedUpdates: Array<{ turnId: string }> = []
  const offReplay = subscribeProjectGitDiffLiveTurnUpdates((update) => {
    if (update.conversationId === 'replay-test-conversation') replayedUpdates.push(update)
  })
  offReplay()

  assert.deepEqual(initialUpdates.map((update) => update.turnId), ['replay-test-turn'])
  assert.deepEqual(replayedUpdates.map((update) => update.turnId), ['replay-test-turn'])
})

test('a slow stopped diff cannot roll back a newer live or replayed edit', () => {
  const ref = { scopeId: 'scope', sessionId: 'stops', conversationId: 'stops', projectPath: '/repo' }
  const received: string[] = []
  const collect = (update: { conversationId: string; turnId: string }) => {
    if (update.conversationId === ref.conversationId) received.push(update.turnId)
  }
  const unsubscribe = subscribeProjectGitDiffLiveTurnUpdates(collect)
  try {
    for (const index of [1, 2, 3]) {
      const turnId = 'edit-' + index
      browserShellRadiusTurnStore.beginTurn({ ...ref, turnId, requestId: turnId, activeTurnIndex: index })
      browserShellRadiusTurnStore.markActiveTurnStopped(ref.scopeId, ref.sessionId)
    }
    for (const index of [2, 1, 3]) {
      browserShellRadiusTurnStore.endTurn({ ...ref, turnId: 'edit-' + index,
        end: { ok: false, reason: 'aborted', completion: { hasFileChanges: index !== 3, reply: null } },
      })
    }
    assert.deepEqual(received, ['edit-2'])
    subscribeProjectGitDiffLiveTurnUpdates(collect)()
    assert.deepEqual(received, ['edit-2', 'edit-2'])
  } finally {
    unsubscribe()
    browserShellRadiusTurnStore.resetSession(ref.scopeId, ref.sessionId)
  }
})
