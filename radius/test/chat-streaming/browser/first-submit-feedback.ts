import type { NewtabStartChatPayload } from '../../../src/shared/internal-pages/newtab-commands'
import '../../../src/renderer/shared/styles/browser-shell.css'

// Mount the production internal page. Only its host is simulated, so replies
// can be held independently of the actual editor, outbox, routing and CSS.
const listeners = new Map<string, Set<(payload: unknown) => void>>()
const runtime = { provider: 'codex', model: 'gpt-5.5', intelligenceLevel: 'high', speed: 'standard', permissionMode: 'full-access', chatMode: 'agent' }
const projectPath = '/test/new-worktree'
let request: NewtabStartChatPayload | undefined
let accepted = false
let live = false
let finished = false
let endListener: ((payload: unknown) => void) | undefined
const samples: Array<Record<string, unknown>> = []
const posts: Array<{ channel: string; payload: unknown }> = []
let submittedAt = 0
let sampling = false
const nodeIds = new WeakMap<Node, number>()
let nextNodeId = 0
function nodeId(node: Node | null) {
  if (!node) return null
  if (!nodeIds.has(node)) nodeIds.set(node, ++nextNodeId)
  return nodeIds.get(node)
}
const emit = (channel: string, payload: unknown) => {
  for (const listener of listeners.get(channel) ?? []) listener(payload)
}
function snapshot() {
  const chatId = accepted ? 'feedback-chat' : null
  return {
    route: { chatId, exists: true, label: 'New Chat' }, runtime,
    surface: { project: { projectPath, projectLabel: 'New worktree', workspaceKind: 'worktree', workspaceId: 'new-worktree', worktreeStatus: 'ready' }, git: { projectPath, status: 'ready', currentBranch: 'new-worktree', defaultBranch: 'main', dirtyFileCount: 0, branches: [] } },
    ...(chatId ? { context: { identity: { conversationId: chatId, sessionId: 'feedback-session', scopeId: projectPath, cwdPath: projectPath, projectPath }, runtime } } : {}),
    session: { isStreaming: live, messageCount: accepted ? 1 : 0,
      messages: accepted ? [{ id: 'user-first', role: 'user', content: request?.displayText ?? request?.prompt, createdAt: Date.now(), metadata: { clientMessageId: request?.clientMessageId } }] : [],
      activeTurnId: live ? 'feedback-turn' : null, activeTurnIndex: live ? 0 : null,
      lastTurnEnd: finished ? { ok: true } : null, errorMessage: null },
  }
}
function capture() {
  const editor = document.querySelector<HTMLElement>('[contenteditable="true"]')
  const action = document.querySelector<HTMLButtonElement>('.chat-input-send')
  const response = document.querySelector<HTMLElement>('[data-chat-agent-response]')
  const responseStyle = response ? getComputedStyle(response) : null
  const label = response?.querySelector<HTMLElement>('[data-streaming-style-part="planning-label"]') ?? null
  let thinkingOpacity = label ? 1 : 0
  for (let ancestor = label; ancestor; ancestor = ancestor.parentElement) {
    const style = getComputedStyle(ancestor)
    thinkingOpacity *= Number(style.opacity)
    if (style.visibility !== 'visible' || style.display === 'none') thinkingOpacity = 0
  }
  return {
    elapsedMs: performance.now() - submittedAt,
    text: editor?.textContent ?? null,
    editorNodeId: nodeId(editor),
    action: action?.getAttribute('aria-label'), disabled: action?.disabled,
    runningIcon: Boolean(action?.querySelector('span[aria-hidden="true"]')),
    generating: Boolean(document.querySelector('.generating-indicator')),
    thinking: response?.textContent?.includes('Thinking') ?? false,
    thinkingVisible: Boolean(response?.textContent?.includes('Thinking'))
      && responseStyle?.visibility === 'visible' && Number(responseStyle.opacity) > 0,
    thinkingOpacity,
    responseNodeId: nodeId(response),
    labelNodeId: nodeId(label),
    groupKey: response?.parentElement?.getAttribute('data-message-key'),
    bubbles: document.querySelectorAll('[data-chat-turn-group]').length,
  }
}
function sampleFrame() {
  if (!sampling) return
  samples.push(capture())
  requestAnimationFrame(sampleFrame)
}
document.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || submittedAt) return
  submittedAt = performance.now()
  sampling = true
  requestAnimationFrame(sampleFrame)
}, true)
window.contentViewPage = {
  info: { scheme: 'radius', url: 'radius://chat/?projectAttached=1&projectLabel=New%20worktree', path: '/', pattern: '/', params: {},
    query: { projectAttached: '1', projectLabel: 'New worktree', projectPath }, allowedEmbedderChannels: [], allowedPageChannels: [] },
  onMessage(channel, listener) {
    let set = listeners.get(channel)
    if (!set) listeners.set(channel, set = new Set())
    set.add(listener)
    return () => { set.delete(listener) }
  },
  offMessage(channel, listener) { listeners.get(channel)?.delete(listener) },
  postMessage(channel, payload) {
    posts.push({ channel, payload })
    if (channel === 'newtab:start-chat') request = payload as NewtabStartChatPayload
    if (channel === 'chat:command' && (payload as { type?: string })?.type === 'ready') {
      queueMicrotask(() => {
        emit('chat:snapshot', snapshot())
        emit('newtab:global-snapshot', { skills: [], recentProjects: [], archivedProjects: [], defaultRuntimeSelection: runtime })
      })
    }
  },
}
Object.assign(window, { feedbackTest: {
  capture, samples, posts,
  get request() { return request },
  accept() {
    accepted = true
    emit('newtab:start-chat-result', { clientMessageId: request!.clientMessageId, ok: true, browserTabId: 1, chatId: 'feedback-chat' })
    emit('chat:snapshot', snapshot())
  },
  refresh() { emit('chat:snapshot', snapshot()) },
  start() { live = true; emit('chat:snapshot', snapshot()) },
  finish() {
    live = false
    finished = true
    endListener?.({ turnId: 'feedback-turn', ok: true })
    emit('chat:snapshot', snapshot())
  },
  stopSampling() { sampling = false },
} })
// The page installs the Corona bridge at module evaluation. Stub the agent
// after that installation so the turn listeners actually receive the end.
void import('../../../src/renderer/internal-pages/chat/main').then(() => {
  const { corona } = (window as Window & { chrome: { corona: { agent: object } } }).chrome
  Object.assign(corona.agent, {
    onTurnEvents: () => () => {},
    onTurnEnd: (_id: string, listener: (payload: unknown) => void) => { endListener = listener; return () => { endListener = undefined } },
    hydrateConversation: async () => ({ ok: true, turns: [], hasEarlierTurns: false }),
    activeTurnForConversation: async () => ({ ok: true, turnId: live ? 'feedback-turn' : null }),
    // A late subscriber can miss onTurnEnd. The journal keeps the same end
    // payload available for resume even after the host clears its hint.
    resumeTurn: async () => ({
      ok: true, events: [],
      end: finished ? { turnId: 'feedback-turn', ok: true } : undefined,
    }),
  })
})
