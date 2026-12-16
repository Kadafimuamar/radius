import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'

import type { ResolvedAttachmentContent } from '@inspector/contracts'

import { setRendererTransport } from '../../../src/main/lib/content-fetch/content-fetch-controller.ts'
import { resetTabReadCache } from '../../../src/main/lib/content-fetch/content-fetch-cache.ts'
import {
  forgetProvidedTabContext,
  planProvidedTabContext,
  type TabContextTurn,
} from '../../../src/main/lib/content-fetch/provided-tab-context.ts'
import { attachResolvedTabContextToRequest } from '../../../src/main/lib/content-fetch/resolve-tab-attachments.ts'
import { safeBuildTabContextBlock } from '../../../src/main/lib/content-fetch/tab-context-prompt.ts'
import type { BrowserShellChatStartRequest } from '../../../src/shared/chat/contracts.ts'

const PAGE_URL = 'https://example.test/article'

function page(overrides: Partial<ResolvedAttachmentContent> = {}): ResolvedAttachmentContent {
  return {
    descriptor: { kind: 'browser-tab', tabId: 'tab:42', tabIds: ['tab:42'], url: PAGE_URL },
    canonicalUrl: PAGE_URL,
    urlTransformHash: 'deadbeef',
    title: 'Article',
    contentMarkdown: '# Article\n\nBody text.',
    methods: ['generic'],
    conversionStrategy: 'convertHTMLToMarkdown',
    linkStyle: 'text',
    fetchedAt: 0,
    truncated: false,
    ...overrides,
  }
}

/** A turn in `conversationId` whose history is the given user message ids, the last being the one sent. */
function turn(userMessageIds: string[], conversationId = 'conv-1'): TabContextTurn {
  const history = userMessageIds.flatMap((id) => [
    { id, role: 'user' as const },
    { id: `${id}-reply`, role: 'assistant' as const },
  ]).slice(0, -1)
  return { conversationId, messages: history.slice(-1), historyMessages: history }
}

function marked(plan: { attachments: ResolvedAttachmentContent[] }): boolean[] {
  return plan.attachments.map((attachment) => attachment.alreadyProvided === true)
}

afterEach(() => {
  forgetProvidedTabContext()
  setRendererTransport(null)
  resetTabReadCache()
})

test('a page is sent in full once and then referred back to', () => {
  const first = planProvidedTabContext(turn(['u1']), [page()])
  assert.deepEqual(marked(first), [false])
  first.commit()

  const second = planProvidedTabContext(turn(['u1', 'u2']), [page()])
  assert.deepEqual(marked(second), [true])
  second.commit()

  assert.deepEqual(marked(planProvidedTabContext(turn(['u1', 'u2', 'u3']), [page()])), [true])
})

test('a turn that did not complete is not referred back to', () => {
  planProvidedTabContext(turn(['u1']), [page()])

  assert.deepEqual(marked(planProvidedTabContext(turn(['u1', 'u2']), [page()])), [false])
})

test('changed content is sent again, and then becomes the copy referred to', () => {
  planProvidedTabContext(turn(['u1']), [page()]).commit()

  const edited = page({ contentMarkdown: '# Article\n\nBody text, edited.' })
  const second = planProvidedTabContext(turn(['u1', 'u2']), [edited])
  assert.deepEqual(marked(second), [false])
  second.commit()

  assert.deepEqual(marked(planProvidedTabContext(turn(['u1', 'u2', 'u3']), [edited])), [true])
  assert.deepEqual(marked(planProvidedTabContext(turn(['u1', 'u2', 'u3']), [page()])), [false])
})

test('a page is sent again when the turn that carried it left the conversation', () => {
  planProvidedTabContext(turn(['u1']), [page()]).commit()

  // The first message was edited: it is a new message, and the old turn is gone.
  assert.deepEqual(marked(planProvidedTabContext(turn(['u1-edited']), [page()])), [false])
  // The same turn sent again (a retry) still has to carry the page itself.
  assert.deepEqual(marked(planProvidedTabContext(turn(['u1']), [page()])), [false])
})

test('pages are tracked per conversation, per tab and per address', () => {
  planProvidedTabContext(turn(['u1']), [page()]).commit()

  assert.deepEqual(marked(planProvidedTabContext(turn(['u1', 'u2'], 'conv-2'), [page()])), [false])
  const otherTab = page({ descriptor: { kind: 'browser-tab', tabId: 'tab:43', tabIds: ['tab:43'], url: PAGE_URL } })
  const otherAddress = page({ canonicalUrl: 'https://example.test/next' })
  assert.deepEqual(marked(planProvidedTabContext(turn(['u1', 'u2']), [page(), otherTab, otherAddress])), [true, false, false])
})

test('a failed or empty read is never something to refer back to', () => {
  const failed = page({ contentMarkdown: '', error: { code: 'tabClosedDuringFetch', message: 'gone' } })
  const empty = page({ contentMarkdown: '  ' })
  planProvidedTabContext(turn(['u1']), [failed]).commit()
  planProvidedTabContext(turn(['u1']), [empty]).commit()

  assert.deepEqual(marked(planProvidedTabContext(turn(['u1', 'u2']), [failed])), [false])
  assert.deepEqual(marked(planProvidedTabContext(turn(['u1', 'u2']), [empty])), [false])
})

test('forgetting a conversation, or all of them, sends its pages again', () => {
  planProvidedTabContext(turn(['u1']), [page()]).commit()
  planProvidedTabContext(turn(['u1'], 'conv-2'), [page()]).commit()

  forgetProvidedTabContext('conv-1')
  assert.deepEqual(marked(planProvidedTabContext(turn(['u1', 'u2']), [page()])), [false])
  assert.deepEqual(marked(planProvidedTabContext(turn(['u1', 'u2'], 'conv-2'), [page()])), [true])

  forgetProvidedTabContext()
  assert.deepEqual(marked(planProvidedTabContext(turn(['u1', 'u2'], 'conv-2'), [page()])), [false])
})

test('a turn without a conversation or a user message changes nothing', () => {
  const plan = planProvidedTabContext({ conversationId: '', messages: [{ id: 'u1', role: 'user' }] }, [page()])
  plan.commit()
  const noUser = planProvidedTabContext({ conversationId: 'conv-1', messages: [] }, [page()])
  noUser.commit()

  assert.deepEqual(marked(planProvidedTabContext(turn(['u1', 'u2']), [page()])), [false])
})

function chatRequest(userMessageIds: string[]): BrowserShellChatStartRequest {
  const history = userMessageIds.flatMap((id) => [
    { id, role: 'user' as const, parts: [{ type: 'text' as const, text: `Question ${id}` }] },
    { id: `${id}-reply`, role: 'assistant' as const, parts: [{ type: 'text' as const, text: 'Answer' }] },
  ]).slice(0, -1)
  return {
    requestId: `rq-${userMessageIds.length}`,
    conversationId: 'conv-1',
    sessionId: 'sess-1',
    context: {
      identity: {
        browserTabId: 1,
        conversationId: 'conv-1',
        sessionId: 'sess-1',
        scopeId: 'scope:default',
        persistenceRootPath: '/tmp/root',
      },
      runtime: {
        provider: 'pi',
        model: 'm',
        intelligenceLevel: 'xhigh',
        speed: 'standard',
        agentExecutionMode: 'no-project-browsing',
      },
      openBrowserTabs: [],
    },
    request: {
      scopeId: 'scope:default',
      messages: history.slice(-1),
      historyMessages: history,
      tabAttachments: [{ kind: 'browser-tab', tabId: 'tab:42', tabIds: ['tab:42'], url: PAGE_URL, title: 'Article' }],
    },
  } as BrowserShellChatStartRequest
}

async function promptText(request: BrowserShellChatStartRequest): Promise<string> {
  const prepared = safeBuildTabContextBlock(request)
  assert.ok(prepared)
  return prepared
}

test('the second turn about a page names it instead of repeating its content', async () => {
  let pageText = 'The quarterly figures are in the table below.'
  setRendererTransport(async (request) => ({
    ok: true,
    requestId: request.requestId,
    tabId: request.tabId,
    url: PAGE_URL,
    title: 'Article',
    payload: request.mode === 'fingerprint' ? '' : pageText,
    payloadKind: request.mode === 'fingerprint' ? 'fingerprint' : 'markdown',
    payloadBytes: pageText.length,
    fingerprint: pageText,
    readyState: 'complete',
    conversionStrategy: 'convertHTMLToMarkdown',
    linkStyle: 'text',
    durationMs: 1,
  }))

  const first = chatRequest(['u1'])
  const commitFirst = await attachResolvedTabContextToRequest(first, { conversationId: 'conv-1' })
  const firstPrompt = await promptText(first)
  assert.match(firstPrompt, /1\. Article — https:\/\/example\.test\/article\n```markdown\nThe quarterly figures/)
  commitFirst()

  const second = chatRequest(['u1', 'u2'])
  const commitSecond = await attachResolvedTabContextToRequest(second, { conversationId: 'conv-1' })
  const secondPrompt = await promptText(second)
  assert.match(secondPrompt, /1\. Article — https:\/\/example\.test\/article \[unchanged since it was provided earlier in this conversation\]/)
  assert.ok(!secondPrompt.includes('quarterly figures'), 'the content is not repeated')
  commitSecond()

  pageText = 'The quarterly figures were revised this morning.'
  const third = chatRequest(['u1', 'u2', 'u3'])
  await attachResolvedTabContextToRequest(third, { conversationId: 'conv-1' })
  assert.match(await promptText(third), /revised this morning/)
})
