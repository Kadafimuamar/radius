import React from 'react'
import { SystemNoticeView } from '../../../../../packages/chat-ui/src/components/SystemNoticeView'
import { MarkdownMessage } from '../../../../../packages/chat-ui/src/markdown/MarkdownMessage'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { ChatScrollableTranscript } from '../../../../../packages/chat-ui/src/shells/ChatScrollableTranscript'
import { buildUserMessageEntryRecords } from '@renderer/features/chat/components/chat-surface.helpers'
import { buildHistoricalMessageAgentRuns } from './historical-agent-runs'
import { chatBootstrapSnapshot } from './bootstrap-snapshot'
import { openingRoot, exportScroll, subscribeUntilInteractive } from './chat-root'

// Start the real scrollable transcript independently of the host integrations,
// tool renderers and editor. Only finalized text is self-contained. Rich turns
// still need their layout plans, attachment URLs and interactive item adapters.
export function openTranscript(chatId: string): void {
  const app = document.getElementById('app')
  if (!app) return
  const virtualize = { exportScroll: exportScroll.bind(null, chatId) }
  subscribeUntilInteractive(() => chatBootstrapSnapshot.subscribe(({ route, session }) => {
    const messages = session?.messages
    if (!session || route.chatId !== chatId || !route.exists || !messages?.length
      || session.isStreaming || session.pendingSteers?.length) return
    const runs = buildHistoricalMessageAgentRuns(messages, false, { unmasked: new Set() })
    if (!runs.length || runs.some(run => run.items.some(item =>
      item.kind === 'assistant'
        // Relative links and images need the host's workspace adapters.
        ? /\[|<|https?:|www\.|mailto:|```|~~~/i.test(item.text)
        : !(item.kind === 'system' && item.presentation === 'steering')))) return
    const users = buildUserMessageEntryRecords(messages, [], runs).map(record => record.entry)
    if (users.some(user => user.htmlContent || user.questionReplies || user.attachments?.length
      || user.quoteAttachments?.length || user.imageAttachments?.length || user.pageReferences?.length)) return
    const inset = document.querySelector<HTMLElement>('[data-radius-boot-surface]')?.style
      .getPropertyValue('--chat-transcript-bottom-inset')
    flushSync(() => openingRoot(() => createRoot(app)).render(
      <div className="internal-chat-surface h-full" data-browser-shell-chat-presentation="fullscreen"
        style={{ '--chat-transcript-bottom-inset': inset } as React.CSSProperties}>
        <ChatScrollableTranscript
          userMessageEntries={users}
          agentRunEntries={runs}
          visualStyle="inline-start"
          scrollToBottomOnMount
          containOffscreenTurnGroups={false}
          virtualizeTurnGroups={virtualize}
          renderUserMessage={user => (
            <div className="group/user-message flex flex-col items-end">
              <div className="relative rounded-2xl ml-auto w-fit max-w-[min(100%,36rem)] bg-[var(--chat-inline-bubble-read-bg)] px-4 py-2.5 text-left text-(--chat-inline-bubble-read-text) shadow-none">
                <p className="m-0 min-h-6 w-full whitespace-break-spaces pt-[2px] text-[15px] leading-6 break-words">{user.text}</p>
              </div>
              <div className="h-6" />
            </div>
          )}
          renderAgentItem={item => {
            if (item.kind === 'system') return <SystemNoticeView item={item} />
            if (item.kind === 'assistant') {
              return <MarkdownMessage text={item.text} className="break-words text-sm leading-relaxed text-neutral-900 dark:text-neutral-100" />
            }
            return null
          }}
        />
      </div>
    ))
  }))
}
