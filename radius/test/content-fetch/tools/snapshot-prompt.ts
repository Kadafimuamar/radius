/**
 * Chat-fixture snapshot runner — given an authored chat fixture
 * (`mentions.json`, `open-tabs.json`, `user-message.txt`), runs
 * `safeBuildTabContextBlock` and writes the resulting prompt blocks to
 * `prompt.txt`.
 *
 * The fixture is allowed to omit `resolved-tab-attachments.json`; when
 * present, those entries seed the `[Tab Context]` block. Missing →
 * empty block.
 *
 * Usage:
 *   node --experimental-strip-types test/content-fetch/tools/snapshot-prompt.ts <name>
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

import type {
  BrowserTabAttachmentDescriptor,
  MentionContextDescriptor,
  ResolvedAttachmentContent,
} from '@inspector/contracts'
import { safeBuildTabContextBlock } from '../../../src/main/lib/content-fetch/tab-context-prompt.ts'
import type {
  BrowserShellChatStartRequest,
} from '../../../src/shared/chat/contracts.ts'

const FIXTURE_DIR = path.resolve(import.meta.dirname, '..', 'chat-fixtures')

interface ChatFixtureFiles {
  mentions: MentionContextDescriptor[]
  openTabs: { tabId: string; title: string; url: string }[]
  userMessage: string
  resolvedTabAttachments: ResolvedAttachmentContent[]
  tabAttachments: BrowserTabAttachmentDescriptor[]
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    const raw = await fs.readFile(file, 'utf8')
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

async function readFixture(name: string): Promise<{ dir: string; files: ChatFixtureFiles }> {
  const dir = path.join(FIXTURE_DIR, name)
  const userMessage = await fs.readFile(path.join(dir, 'user-message.txt'), 'utf8').catch(() => 'Hello.')
  const mentions = await readJson<MentionContextDescriptor[]>(path.join(dir, 'mentions.json'), [])
  const openTabs = await readJson<{ tabId: string; title: string; url: string }[]>(
    path.join(dir, 'open-tabs.json'),
    [],
  )
  const resolvedTabAttachments = await readJson<ResolvedAttachmentContent[]>(
    path.join(dir, 'resolved-tab-attachments.json'),
    [],
  )
  const tabAttachments = await readJson<BrowserTabAttachmentDescriptor[]>(
    path.join(dir, 'tab-attachments.json'),
    [],
  )
  return {
    dir,
    files: { mentions, openTabs, userMessage, resolvedTabAttachments, tabAttachments },
  }
}

function buildRequest(name: string, files: ChatFixtureFiles): BrowserShellChatStartRequest {
  return {
    requestId: 'snapshot:' + name,
    conversationId: 'snapshot:conv',
    sessionId: 'snapshot:sess',
    context: {
      identity: {
        browserTabId: 1,
        conversationId: 'snapshot:conv',
        sessionId: 'snapshot:sess',
        scopeId: 'snapshot:default',
        persistenceRootPath: '/tmp/snapshot-root',
      },
      runtime: {
        provider: 'pi',
        model: 'snapshot-model',
        intelligenceLevel: 'xhigh',
        speed: 'standard',
        agentExecutionMode: 'no-project-browsing',
      },
      openBrowserTabs: files.openTabs,
    },
    request: {
      scopeId: 'snapshot:default',
      messages: [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: files.userMessage }] },
      ],
      mentionContexts: files.mentions,
      tabAttachments: files.tabAttachments,
      resolvedTabAttachments: files.resolvedTabAttachments,
    },
  }
}

async function main(): Promise<void> {
  const name = process.argv[2]
  if (!name) {
    console.error('[tab-context] usage: snapshot-prompt.ts <chat-fixture-name>')
    process.exit(2)
  }
  const { dir, files } = await readFixture(name)
  const request = buildRequest(name, files)
  const prepared = safeBuildTabContextBlock(request)
  if (!prepared) {
    console.error('[tab-context] safeBuildTabContextBlock returned null (no user text?)')
    process.exit(2)
  }
  const promptText = prepared
  const target = path.join(dir, 'prompt.txt')
  await fs.writeFile(target, promptText, 'utf8')
  console.log(`[tab-context] wrote ${target} (${promptText.length} bytes)`)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
