import * as React from 'react'
import { getSubagentFaviconDataUri } from '@shared/tabs/page-favicon'
import type { SendSubagentMessage, SubagentDetail } from '@inspector/chat-core'
import { ChatScrollableTranscript, UserMessage } from '@inspector/chat-ui'
import { ChatComposerCore, type ChatComposerController } from '@renderer/features/chat/components/chat-surface'
import { ChatSurfaceLayout } from '@renderer/features/chat/components/chat-surface-layout'
import { AgentItemRenderer } from '@renderer/features/chat/components/agent-item-renderer'
import { ChatLinkNavigationBoundary } from '@renderer/features/chat/components/chat-link-navigation-boundary'
import { buildPendingPermissionSurface } from '@renderer/features/chat/components/chat-surface.helpers'
import { PermissionApprovalCard, QuestionPromptCard, ToolHostProvider, useToolHostContext } from '@inspector/chat-ui/tools'

/** A native child is not a Radius parent conversation. Only the explicit child
 * transport below may submit; normal parent chat commands must never run here. */
export function SubagentChatSurface({ conversationId, detail, send }: {
  conversationId: string
  detail: SubagentDetail
  send: SendSubagentMessage
}) {
  const storageKey = `radius.subagent-composer:v1:${conversationId}:${detail.threadId}`
  const [initial] = React.useState(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? '{}')
      const draft = typeof saved.draft === 'string' ? saved.draft : ''
      const attempt = typeof saved.attempt?.id === 'string' && typeof saved.attempt.text === 'string'
        && (saved.attempt.draft ?? saved.attempt.text) === draft
        ? { id: saved.attempt.id, text: saved.attempt.text, draft } : null
      return { draft, attempt }
    } catch { return { draft: '', attempt: null } }
  })
  const [draft, setDraft] = React.useState(initial.draft)
  const draftRef = React.useRef(draft)
  const [sending, setSending] = React.useState(false)
  const sendingRef = React.useRef(false)
  const [error, setError] = React.useState<string | null>(null)
  const attempted = React.useRef<{ text: string; draft: string; id: string } | null>(initial.attempt)
  const [acceptedId, setAcceptedId] = React.useState<string | null>(null)
  const awaitingReceipt = acceptedId !== null && !detail.userMessages?.some(message => message.id === acceptedId)
  const running = detail.status === 'running'
  const supported = detail.messaging?.supported === true
  const blocked = !supported || running || sending || awaitingReceipt
  const host = useToolHostContext()
  const childHost = React.useMemo(() => ({ ...host, isGlobalStreaming: running }), [host, running])
  const persist = React.useCallback(() => {
    try {
      if (draftRef.current || attempted.current) sessionStorage.setItem(storageKey,
        JSON.stringify({ draft: draftRef.current, attempt: attempted.current }))
      else sessionStorage.removeItem(storageKey)
      return true
    } catch { return false /* Keep the live draft; a send must fail closed. */ }
  }, [storageKey])
  const updateDraft = React.useCallback((value: string) => {
    draftRef.current = value
    if (attempted.current?.draft !== value) attempted.current = null
    setDraft(value)
    persist()
  }, [persist])
  React.useEffect(() => {
    const attempt = attempted.current
    if (!attempt || !detail.userMessages?.some(message => message.id === attempt.id && message.text === attempt.text)) return
    // A reload may race the ACK. The durable child receipt is authoritative,
    // so retire the recovered draft without sending that message a second time.
    attempted.current = null
    if (draftRef.current === attempt.draft) updateDraft('')
    else persist()
  }, [detail.userMessages, persist, updateDraft])
  const submit = React.useCallback(async (text: string) => {
    if (!text.trim() || blocked || sendingRef.current) return
    sendingRef.current = true
    setSending(true)
    setError(null)
    // Reuse the id on a transport-error retry: an ambiguous delivery must not
    // duplicate a native child turn. A changed draft is a different submission.
    // The shared editor displays plain text but may submit Markdown links.
    // Preserve the original wire text as well as its visible draft on retry.
    const attempt = attempted.current && attempted.current.draft === draftRef.current
      ? attempted.current : { text, draft: draftRef.current, id: crypto.randomUUID() }
    attempted.current = attempt
    if (!persist()) {
      sendingRef.current = false
      setSending(false)
      setError('Could not save this message for safe retry. Your draft is still here; free local storage before sending.')
      return
    }
    try {
      const result = await send({ conversationId, threadId: detail.threadId, text: attempt.text,
        clientMessageId: attempt.id })
      if (!result.ok) { setError(result.error ?? 'Could not send to this subagent.'); return }
      setAcceptedId(attempt.id)
      if (attempted.current?.id === attempt.id) attempted.current = null
      // Acceptance may race a newly typed draft. Never clear that newer input.
      if (draftRef.current === attempt.draft) updateDraft('')
      else persist()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not send to this subagent.')
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }, [blocked, conversationId, detail.threadId, send, updateDraft, persist])
  const users = React.useMemo(() => {
    const messages = detail.userMessages ?? []
    const entries = messages.map(message => ({ key: message.id, text: message.text,
      turnIndex: message.turnIndex, messageIndex: message.turnIndex }))
    // Native historical runs predate the child composer; do not fabricate user
    // messages for them, but retain their place in the normal turn layout.
    for (const run of detail.runs) if (!entries.some(entry => entry.turnIndex === run.turnIndex)) {
      entries.push({ key: `child-${run.key}`, text: '', turnIndex: run.turnIndex, messageIndex: run.turnIndex })
    }
    return entries.sort((a, b) => a.turnIndex - b.turnIndex)
  }, [detail.runs, detail.userMessages])
  const permission = React.useMemo(() => buildPendingPermissionSurface(detail.runs), [detail.runs])
  const pending = permission.pendingPermissionItem
  const controller: ChatComposerController = {
    input: draft, setInput: updateDraft,
    placeholder: 'Message…',
    // No parent stop/queue/steer operation is exposed on this child surface.
    isStreaming: false, onStop: undefined, sendDisabled: blocked,
    projectContext: false, permissions: false, providers: false, models: false,
    intelligence: false, speed: false, contextUsage: false, attachments: false,
    queue: false, promptHistory: false, shortcuts: undefined, showBranchDropdown: false,
    editor: { onSendWithContent: content => { void submit(content.text) } },
    // Keep capability feedback inside the shared measured/backed composer
    // stack. Active work/approval already communicates why send is disabled.
    activityContent: !supported && !running && !pending?.permissionRequest
      ? <p role="status" className="pointer-events-auto mx-2 mb-1 rounded-xl bg-(--chat-input-bg) px-3 py-2 text-xs text-(--theme-fg-muted)">{detail.messaging?.reason ?? 'Messaging is unavailable for this subagent.'}</p> : undefined,
    questionContent: pending?.permissionRequest?.kind === 'question'
      ? <QuestionPromptCard key={pending.key} item={pending} />
      : pending?.permissionRequest ? <PermissionApprovalCard key={pending.key} item={pending} /> : undefined,
  }
  return <ToolHostProvider value={childHost}><div className="flex h-full min-h-0 flex-1 flex-col" data-subagent-chat={detail.threadId}>
    <header className="flex min-w-0 shrink-0 items-center gap-2 bg-[var(--chat-canvas,var(--theme-bg-primary,#fff))] px-5 py-3 text-[13px]">
      <img src={getSubagentFaviconDataUri(detail.name)} width={18} height={18} alt="" className="shrink-0" draggable={false} />
      <span className="truncate" title={`Subagent — ${detail.name}`}>Subagent — {detail.name}</span>
    </header>
    <div className="min-h-0 flex-1">
      <ChatSurfaceLayout presentation="fullscreen" compactInputGap
        messagesContent={<ChatLinkNavigationBoundary><ChatScrollableTranscript userMessageEntries={users}
          agentRunEntries={permission.transcriptAgentRuns}
          renderUserMessage={(entry, args) => entry.text ? <UserMessage text={entry.text}
            messageKey={entry.key} turnIndex={entry.turnIndex} messageIndex={args.index}
            providerOptions={[]} modelOptions={[]} enableEditing={false} visualStyle="inline-start" /> : null}
          renderAgentItem={(item, isLast) => <AgentItemRenderer item={item} isStreaming={isLast && running} />}
          isStreaming={running} isAwaitingAgentEvent={running && detail.runs.every(run => !run.items.length)}
          visualStyle="inline-start" suppressEmptyState
          scrollToBottomOnMount containOffscreenTurnGroups={false} /></ChatLinkNavigationBoundary>}
        errorBanner={error ? <div role="alert" className="px-3 py-2 text-sm">{error}</div> : null}
        inputContent={<ChatComposerCore controller={controller} />} />
    </div>
  </div></ToolHostProvider>
}
