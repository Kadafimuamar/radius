/** Shared workload contract. Definitions are not evidence that a profile ran. */
export interface ChatLoad {
  historyTurnsTotal: number
  conversations: number
  concurrentStreams: number
  updatesPerSecondPerStream: number
  durationSeconds: number
  historyTextChars: number
  deltaTextChars: number
}

export const CHAT_BASELINE: Readonly<ChatLoad> = Object.freeze({
  historyTurnsTotal: 1000, conversations: 8, concurrentStreams: 4,
  updatesPerSecondPerStream: 20, durationSeconds: 10,
  historyTextChars: 4096, deltaTextChars: 256,
})

export const HEAVY_CHAT: Readonly<ChatLoad> = Object.freeze({
  ...CHAT_BASELINE, historyTurnsTotal: 5000, concurrentStreams: 8,
  updatesPerSecondPerStream: 60,
})

export const HEAVY_BROWSER = Object.freeze({
  tabs: 70, spaces: 7, spaceSwitchIntervalMs: 2000,
  documentEditing: true, videoAndPip: true, testCall: true,
  downloads: true, backgroundAgents: true,
})

export const REQUIRED_PROFILES = [
  { id: 'super-heavy-chatter', primary: true, chat: HEAVY_CHAT, browser: null },
  { id: 'heavy-multitasker', primary: true,
    chat: { ...CHAT_BASELINE, historyTurnsTotal: 100, concurrentStreams: 1 }, browser: HEAVY_BROWSER },
  { id: 'combined-stress', primary: true, chat: HEAVY_CHAT, browser: HEAVY_BROWSER },
] as const

export const REQUIRED_PRODUCT_CHECKS = [
  'typing-to-visible-text', 'scroll-frame-delivery', 'conversation-switch-to-usable',
  'space-switch-to-correct-frame', 'background-ui-wake-count',
  'agent-continues-during-ui-retirement', 'lossless-output-after-restore',
  'surface-local-draft-attachments-selection-scroll-restored',
  'call-recording-video-pip-continuity', 'document-and-download-continuity',
  'memory-after-stream-completion-and-surface-close',
  'controlled-pressure-and-recovery',
] as const

export function productChecksForProfile(profile: typeof REQUIRED_PROFILES[number]['id']) {
  return REQUIRED_PRODUCT_CHECKS.filter(check => {
    if (check === 'controlled-pressure-and-recovery') return profile === 'combined-stress'
    if (profile === 'super-heavy-chatter') return check !== 'space-switch-to-correct-frame'
      && check !== 'call-recording-video-pip-continuity' && check !== 'document-and-download-continuity'
    return true
  })
}

export function validateChatLoad(load: ChatLoad): void {
  const bounds: Record<keyof ChatLoad, [number, number]> = {
    historyTurnsTotal: [0, 50_000], conversations: [1, 32], concurrentStreams: [1, 32],
    updatesPerSecondPerStream: [1, 120], durationSeconds: [1, 60],
    historyTextChars: [1, 16_384], deltaTextChars: [1, 4096],
  }
  for (const [key, [min, max]] of Object.entries(bounds)) {
    const value = load[key as keyof ChatLoad]
    if (!Number.isInteger(value) || value < min || value > max) throw Error(`Invalid ${key}: ${value}`)
  }
  if (load.concurrentStreams > load.conversations) throw Error('Each stream needs its own conversation')
}

/** Keep conversation count and payload sizes fixed while changing one axis. */
export function chatComponentMatrix(): Array<{ id: string; load: ChatLoad }> {
  return [
    { id: 'baseline', load: { ...CHAT_BASELINE } },
    ...([100, 5000].map(historyTurnsTotal => ({
      id: `history-${historyTurnsTotal}`, load: { ...CHAT_BASELINE, historyTurnsTotal },
    }))),
    ...([1, 8].map(concurrentStreams => ({
      id: `streams-${concurrentStreams}`, load: { ...CHAT_BASELINE, concurrentStreams },
    }))),
    ...([5, 60].map(updatesPerSecondPerStream => ({
      id: `rate-${updatesPerSecondPerStream}`, load: { ...CHAT_BASELINE, updatesPerSecondPerStream },
    }))),
    { id: 'heavy-chat-component', load: { ...HEAVY_CHAT } },
  ]
}

/** Explicitly incomplete until packaged evidence exists for every requirement. */
export function missingProductChecks(completed: readonly string[] = []): string[] {
  return REQUIRED_PROFILES.flatMap(profile => productChecksForProfile(profile.id)
    .map(check => `${profile.id}:${check}`)
    .filter(key => !completed.includes(key)))
}
