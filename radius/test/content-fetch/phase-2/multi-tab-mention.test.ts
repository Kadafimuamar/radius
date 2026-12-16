import test from 'node:test'
import assert from 'node:assert/strict'

import { safeBuildTabContextBlock } from '../../../src/main/lib/content-fetch/tab-context-prompt.ts'
import {
  getEffectiveTabAttachmentDescriptors,
  resolveTabAttachments,
} from '../../../src/main/lib/content-fetch/resolve-tab-attachments.ts'
import { setRendererTransport } from '../../../src/main/lib/content-fetch/content-fetch-controller.ts'
import {
  buildAllTabsMentionContent,
  buildTabGroupMentionContent,
  syntheticMentionsForTabs,
} from '../../../src/renderer/features/chat/input/browser-shell-mention-tabs.ts'
import {
  descriptorToTabAttachment,
  extractMentionContextsFromJSON,
  partitionMentionContexts,
} from '../../../src/renderer/features/chat/input/browser-shell-mention-context.ts'
import type { BrowserShellChatStartRequest } from '../../../src/shared/chat/contracts.ts'
import type {
  ExtractRequest,
  ExtractResponse,
} from '../../../src/shared/content-fetch/tab-attachment-contracts.ts'

type MentionNode = ReturnType<typeof buildAllTabsMentionContent>
type PageFixture = {
  tabId: string
  title: string
  url: string
  body: string
}

async function resolveMentionPrompt(
  node: MentionNode,
  pages: readonly PageFixture[],
): Promise<{
  attachment: NonNullable<ReturnType<typeof descriptorToTabAttachment>>
  calls: ExtractRequest[]
  prompt: string
  resolvedUrls: Array<string | undefined>
}> {
  const descriptors = extractMentionContextsFromJSON({
    type: 'doc',
    content: [{ type: 'paragraph', content: [node] }],
  })
  const { tabMentions } = partitionMentionContexts(descriptors)
  const attachment = descriptorToTabAttachment(tabMentions[0])
  assert.ok(attachment)

  const pagesByTabId = new Map(pages.map((page) => [page.tabId, page]))
  const calls: ExtractRequest[] = []
  setRendererTransport(async (request: ExtractRequest): Promise<ExtractResponse> => {
    calls.push(request)
    const page = pagesByTabId.get(request.tabId)
    assert.ok(page)
    return {
      ok: true,
      requestId: request.requestId,
      tabId: request.tabId,
      url: page.url,
      title: page.title,
      payload: page.body,
      payloadKind: 'markdown',
      payloadBytes: page.body.length,
      conversionStrategy: 'convertHTMLToMarkdown',
      linkStyle: 'inline',
      durationMs: 1,
    }
  })

  try {
    const resolvedTabAttachments = await resolveTabAttachments([attachment])
    assert.ok(resolvedTabAttachments.every((resolved) => !resolved.error))

    const request: BrowserShellChatStartRequest = {
      requestId: 'rq-tab-mention',
      conversationId: 'conv-tab-mention',
      sessionId: 'sess-tab-mention',
      context: {
        identity: {
          browserTabId: 2,
          conversationId: 'conv-tab-mention',
          sessionId: 'sess-tab-mention',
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
          {
            id: 'u1',
            role: 'user',
            parts: [{ type: 'text', text: 'Summarize the mentioned tabs.' }],
          },
        ],
        mentionContexts: descriptors,
        tabAttachments: [attachment],
        resolvedTabAttachments,
      },
    }
    const prepared = safeBuildTabContextBlock(request)
    assert.ok(prepared)
    return {
      attachment,
      calls,
      prompt: prepared,
      resolvedUrls: resolvedTabAttachments.map((resolved) => resolved.descriptor.url),
    }
  } finally {
    setRendererTransport(null)
  }
}

test('syntheticMentionsForTabs keeps the legacy all-tabs chip out of suggestions', () => {
  const tabs = [
    { tabId: 1, title: 'A', url: 'https://a', favicon: undefined, active: true },
    { tabId: 2, title: 'B', url: 'https://b', favicon: undefined, active: false },
  ]
  assert.deepEqual(syntheticMentionsForTabs(tabs), [])
  const chip = buildAllTabsMentionContent({ kind: 'all-tabs', label: 'All', tabIds: [1, 2], tabs })
  assert.equal(chip.attrs.tabIds, 'tab:1,tab:2')
  assert.deepEqual(JSON.parse(chip.attrs.tabContexts).map((tab: { url: string }) => tab.url), ['https://a', 'https://b'])
})

test('syntheticMentionsForTabs adds "This split" when split has multiple tabs', () => {
  const synthetic = syntheticMentionsForTabs(
    [
      { tabId: 1, title: 'A', url: 'https://a', favicon: undefined, active: true },
      { tabId: 2, title: 'B', url: 'https://b', favicon: undefined, active: false },
      { tabId: 3, title: 'C', url: 'https://c', favicon: undefined, active: false },
    ],
    [1, 3],
  )
  const splitMention = synthetic.find((s) => s.kind === 'tab-group')
  assert.ok(splitMention)
  if (splitMention.kind === 'tab-group') {
    assert.deepEqual(splitMention.tabIds, [1, 3])
    assert.equal(splitMention.groupId, 'group:active-split')
    assert.deepEqual(splitMention.tabs?.map((tab) => tab.tabId), [1, 3])
  }
})

test('buildAllTabsMentionContent produces a TipTap node with comma-encoded tabIds', () => {
  const node = buildAllTabsMentionContent({
    kind: 'all-tabs',
    label: 'All',
    tabIds: [1, 2, 3],
    tabs: [
      { tabId: 1, title: 'A', url: 'https://a', favicon: 'data:image/png;base64,a', active: true },
      { tabId: 2, title: 'B', url: 'https://b', favicon: undefined, active: false },
      { tabId: 3, title: 'C', url: 'https://c', favicon: undefined, active: false },
    ],
  })
  assert.equal(node.type, 'mention')
  assert.equal(node.attrs.path, 'all-tabs')
  assert.equal(node.attrs.kind, 'all-tabs')
  assert.equal(node.attrs.tabIds, 'tab:1,tab:2,tab:3')
  assert.match(node.attrs.tabContexts, /"url":"https:\/\/a"/)
  assert.match(node.attrs.tabContexts, /"favicon":"data:image\/png;base64,a"/)
})

test('buildTabGroupMentionContent stamps the group id + tabIds', () => {
  const node = buildTabGroupMentionContent({
    kind: 'tab-group',
    groupId: 'group:foo',
    label: 'Foo',
    tabIds: [9, 11],
    tabs: [
      { tabId: 9, title: 'Nine', url: 'https://nine.test', favicon: 'data:image/png;base64,nine', active: false },
      {
        tabId: 11,
        title: 'Eleven',
        url: 'https://eleven.test',
        favicon: undefined,
        active: true,
      },
    ],
  })
  assert.equal(node.attrs.id, 'group:foo')
  assert.equal(node.attrs.kind, 'tab-group')
  assert.equal(node.attrs.tabIds, 'tab:9,tab:11')
  assert.match(node.attrs.tabContexts, /"tabId":"tab:11"/)
  assert.match(node.attrs.tabContexts, /"favicon":"data:image\/png;base64,nine"/)
})

test('extract → partition → descriptorToTabAttachment for an all-tabs chip', () => {
  const node = buildAllTabsMentionContent({ kind: 'all-tabs', label: 'All', tabIds: [1, 2] })
  const descriptors = extractMentionContextsFromJSON({
    type: 'doc',
    content: [{ type: 'paragraph', content: [node] }],
  })
  const { tabMentions } = partitionMentionContexts(descriptors)
  assert.equal(tabMentions.length, 1)
  const att = descriptorToTabAttachment(tabMentions[0])
  assert.ok(att)
  assert.equal(att.kind, 'all-tabs')
  assert.deepEqual(att.tabIds, ['tab:1', 'tab:2'])
})

test('extract → partition → descriptorToTabAttachment for a tab-group chip', () => {
  const node = buildTabGroupMentionContent({
    kind: 'tab-group',
    groupId: 'group:split-1',
    label: 'Split',
    tabIds: [3, 4, 5],
  })
  const descriptors = extractMentionContextsFromJSON({
    type: 'doc',
    content: [{ type: 'paragraph', content: [node] }],
  })
  const { tabMentions } = partitionMentionContexts(descriptors)
  const att = descriptorToTabAttachment(tabMentions[0])
  assert.ok(att)
  assert.equal(att.kind, 'tab-group')
  assert.deepEqual(att.tabIds, ['tab:3', 'tab:4', 'tab:5'])
})

test('attached page cards resolve fetchable web pages and skip internal pages for extraction', () => {
  const descriptors = getEffectiveTabAttachmentDescriptors(
    undefined,
    [
      {
        id: 'tab:10',
        path: 'browser-tab',
        label: 'Docs',
        url: 'https://docs.example.com/page',
        tabId: 'tab:10',
        source: 'implicit-current-page',
      },
      {
        id: 'tab:11',
        path: 'browser-tab',
        label: 'Chat',
        url: 'radius://chat/',
        tabId: 'tab:11',
        source: 'implicit-current-page',
      },
    ],
    { tabId: 'tab:99', title: 'Fallback', url: 'https://fallback.example.com' },
    undefined,
  )

  assert.equal(descriptors.length, 1)
  assert.equal(descriptors[0].tabId, 'tab:10')
  assert.equal(descriptors[0].url, 'https://docs.example.com/page')
  assert.equal(descriptors[0].title, 'Docs')
})

test('all-tabs mention resolves page bodies into the agent prompt', async () => {
  const node = buildAllTabsMentionContent({
    kind: 'all-tabs',
    label: 'All open tabs (2)',
    tabIds: [1, 2],
    tabs: [
      {
        tabId: 1,
        title: 'Alpha Page',
        url: 'https://alpha.test/page',
        favicon: undefined,
        active: false,
      },
      {
        tabId: 2,
        title: 'Beta Page',
        url: 'https://beta.test/page',
        favicon: undefined,
        active: true,
      },
    ],
  })
  const result = await resolveMentionPrompt(node, [
    {
      tabId: 'tab:1',
      title: 'Alpha Page',
      url: 'https://alpha.test/page',
      body: '<main><h1>Alpha Page</h1><p>alpha-secret-context</p></main>',
    },
    {
      tabId: 'tab:2',
      title: 'Beta Page',
      url: 'https://beta.test/page',
      body: '<main><h1>Beta Page</h1><p>beta-secret-context</p></main>',
    },
  ])

  assert.deepEqual(
    result.attachment.tabContexts?.map((tab) => [tab.tabId, tab.url]),
    [
      ['tab:1', 'https://alpha.test/page'],
      ['tab:2', 'https://beta.test/page'],
    ],
  )
  assert.deepEqual(result.calls.map((call) => call.tabId), ['tab:1', 'tab:2'])
  assert.deepEqual(result.resolvedUrls, ['https://alpha.test/page', 'https://beta.test/page'])
  assert.match(result.prompt, /\[Tab Context\]/)
  assert.match(result.prompt, /alpha-secret-context/)
  assert.match(result.prompt, /beta-secret-context/)
})

test('tab-group mention resolves only its page bodies into the agent prompt', async () => {
  const node = buildTabGroupMentionContent({
    kind: 'tab-group',
    groupId: 'group:active-split',
    label: 'This split (2)',
    tabIds: [1, 3],
    tabs: [
      {
        tabId: 1,
        title: 'Left Split',
        url: 'https://left.test/page',
        favicon: undefined,
        active: true,
      },
      {
        tabId: 3,
        title: 'Right Split',
        url: 'https://right.test/page',
        favicon: undefined,
        active: false,
      },
    ],
  })
  const result = await resolveMentionPrompt(node, [
    {
      tabId: 'tab:1',
      title: 'Left Split',
      url: 'https://left.test/page',
      body: '<main><h1>Left Split</h1><p>left-split-context</p></main>',
    },
    {
      tabId: 'tab:3',
      title: 'Right Split',
      url: 'https://right.test/page',
      body: '<main><h1>Right Split</h1><p>right-split-context</p></main>',
    },
  ])

  assert.equal(result.attachment.kind, 'tab-group')
  assert.deepEqual(result.calls.map((call) => call.tabId), ['tab:1', 'tab:3'])
  assert.deepEqual(result.resolvedUrls, ['https://left.test/page', 'https://right.test/page'])
  assert.match(result.prompt, /left-split-context/)
  assert.match(result.prompt, /right-split-context/)
})
