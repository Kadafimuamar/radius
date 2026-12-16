import test from 'node:test'
import assert from 'node:assert/strict'

import { safeBuildTabContextBlock } from '../../../src/main/lib/content-fetch/tab-context-prompt.ts'
import type { BrowserShellChatStartRequest } from '../../../src/shared/chat/contracts.ts'
import type { ResolvedAttachmentContent } from '@inspector/contracts'

const BASE_REQUEST: BrowserShellChatStartRequest = {
  requestId: 'rq-1',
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
    messages: [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Tell me about this tab.' }] },
    ],
  },
}

const RESOLVED_TAB: ResolvedAttachmentContent = {
  descriptor: {
    kind: 'browser-tab',
    tabId: 'tab:42',
    tabIds: ['tab:42'],
    url: 'https://example.com/blog/post',
    title: 'Hello Post',
  },
  canonicalUrl: 'https://example.com/blog/post',
  urlTransformHash: 'deadbeef',
  title: 'Hello Post',
  contentMarkdown: '# Hello Post\n\nThis is the body.\n',
  methods: ['generic'],
  conversionStrategy: 'convertHTMLToMarkdown',
  linkStyle: 'inline',
  fetchedAt: 0,
  truncated: false,
}

test('safeBuildTabContextBlock emits a [Tab Context] block when resolvedTabAttachments are present', async () => {
  const request: BrowserShellChatStartRequest = {
    ...BASE_REQUEST,
    request: {
      ...BASE_REQUEST.request,
      resolvedTabAttachments: [RESOLVED_TAB],
    },
  }
  const prepared = safeBuildTabContextBlock(request)
  assert.ok(prepared)
  const text = prepared
  assert.match(text, /\[Tab Context\]/)
  assert.match(text, /1\. Hello Post — https:\/\/example\.com\/blog\/post/)
  assert.match(text, /This is the body\./)
  assert.match(text, /```markdown/)
})

test('safeBuildTabContextBlock emits [Tab Context Failed] block when buildTabContext throws', async () => {
  const explodingTab = {
    ...RESOLVED_TAB,
    get title(): string {
      throw new Error('boom')
    },
  } as unknown as ResolvedAttachmentContent
  const request: BrowserShellChatStartRequest = {
    ...BASE_REQUEST,
    request: {
      ...BASE_REQUEST.request,
      resolvedTabAttachments: [explodingTab],
    },
  }
  const prepared = safeBuildTabContextBlock(request)
  assert.ok(prepared)
  const text = prepared
  assert.match(text, /\[Tab Context Failed\]/)
  assert.match(text, /boom/)
})
