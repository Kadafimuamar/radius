import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { ChatInspectorHeader } from '@renderer/features/chat/inspector/chat-inspector-header'
import { requestChatInspectorOpen } from '@renderer/features/chat/inspector/inspector-navigation'
import {
  AssistantParagraph, ASSISTANT_TEXT_CLASS, ChatPageShell, ChatScrollableTranscript,
  PlainSentMessage, SENT_BUBBLE_CLASS, SystemNoticeView,
} from '@inspector/chat-ui/transcript'
import { buildChatSurfaceAccentStyle, buildUserMessageEntryRecords } from '@renderer/features/chat/components/chat-surface.helpers'
import { buildHistoricalMessageAgentRuns } from './historical-agent-runs'
import { chatBootstrapSnapshot } from './bootstrap-snapshot'
import { openingRoot, exportScroll, subscribeUntilInteractive } from './chat-root'

// Only mounted rows can request Markdown. A normal paragraph needs neither
// Streamdown nor its syntax, math and diagram integrations.
const MarkdownMessage = React.lazy(async () => ({
  default: (await import('@inspector/chat-ui/markdown')).MarkdownMessage,
}))

function OpeningReply({ text }: { text: string }) {
  const paragraph = (
    <div data-streaming="settled" className={`break-words ${ASSISTANT_TEXT_CLASS}`}>
      <AssistantParagraph>{text}</AssistantParagraph>
    </div>
  )
  // A formatting import belongs to this reply alone. Keep the actual saved
  // text selectable and the other rows mounted while Streamdown loads.
  if (/[\n\r\t`*_~>&@\\]|^ *(?:#|---|[-+]\s|\d+[.)]\s)|^ {4}/.test(text)) {
    return (
      <React.Suspense fallback={paragraph}>
        <MarkdownMessage text={text} />
      </React.Suspense>
    )
  }
  return paragraph
}

// Start the real scrollable transcript independently of the host integrations,
// tool renderers and editor. Only finalized text is self-contained. Rich turns
// still need their layout plans, attachment URLs and interactive item adapters.
export function openTranscript(chatId: string, presentation: { accent: string; inSplitPane: boolean }): boolean {
  const app = document.getElementById('app')
  if (!app) return false
  let rendered = false
  const virtualize = { exportScroll: exportScroll.bind(null, chatId) }
  subscribeUntilInteractive(() => chatBootstrapSnapshot.subscribe(({ route, session, conversation, context }) => {
    const messages = session?.messages
    if (!session || route.chatId !== chatId || !route.exists || !messages?.length
      || session.isStreaming || session.pendingSteers?.length) return
    const runs = buildHistoricalMessageAgentRuns(messages, false, { unmasked: new Set() })
    if (runs.some(run => run.items.some(item => item.kind === 'system' && item.details?.projectionPending))) {
      // Start the same journal reducer used by the interactive page while
      // the editor and tool adapters are still downloading.
      void import('./opening-turns').then(({ prepareOpeningTurns }) => prepareOpeningTurns(chatId))
        .catch(error => console.error('[radius-chat-boot] could not prepare turns', error))
      return
    }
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
    const { accent, inSplitPane } = presentation
    flushSync(() => openingRoot(() => createRoot(app)).render(
      <div className="codex-subagent-parent relative h-full" data-custom-summary="true">
        <div className="codex-subagent-parent-content h-full min-w-0">
          <ChatPageShell style={buildChatSurfaceAccentStyle(accent)} contentWidth="full">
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
                    <div className={`relative rounded-2xl ${SENT_BUBBLE_CLASS}`}>
                      <PlainSentMessage text={user.text} />
                    </div>
                    <div className="h-6" />
                  </div>
                )}
                renderAgentItem={item => {
                  if (item.kind === 'system') return <SystemNoticeView item={item} />
                  if (item.kind === 'assistant') return <OpeningReply text={item.text} />
                  return null
                }}
              />
            </div>
          </ChatPageShell>
        </div>
        {!inSplitPane && <ChatInspectorHeader chatTitle={conversation?.label ?? route.label}
          workspacePath={context?.identity.cwdPath} onToggle={() => requestChatInspectorOpen(chatId, 'toggle')} />}
      </div>
    ))
    rendered = true
  }))
  return rendered
}
