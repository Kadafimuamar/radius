import { installRadiusCoreSurfaceBrowserShellShim } from '@renderer/features/radius-core-surfaces/browser-shell-shim'
import { chatBootstrapSnapshot } from './bootstrap-snapshot'
import { SurfaceChatTurnRuntime } from './surface-chat-turn-runtime'

// A chat document owns one interactive root. Start its normal subscription
// early only for a settled conversation with journal-backed rows.
let interactive = false
let prepared: { chatId: string; sessionId: string | null; runtime: SurfaceChatTurnRuntime } | undefined

export function prepareOpeningTurns(chatId: string): void {
  if (interactive || prepared) return
  const snapshot = chatBootstrapSnapshot.read(chatId)
  if (!snapshot?.session || snapshot.session.isStreaming || snapshot.session.activeTurnId) return
  installRadiusCoreSurfaceBrowserShellShim()
  const sessionId = snapshot.context?.identity.sessionId ?? null
  const runtime = new SurfaceChatTurnRuntime()
  prepared = { chatId, sessionId, runtime }
  runtime.beginConversation(chatId)
  runtime.setVolatileInputs(null, sessionId, null)
}

export function startInteractiveTurns(): boolean {
  interactive = true
  return !!prepared
}

export function openingTurns(chatId: string | null, sessionId: string | null | undefined) {
  return prepared && prepared.chatId === chatId && prepared.sessionId === (sessionId ?? null)
    ? prepared.runtime : null
}

// Consume only at commit, so discarded renders cannot steal a subscription.
export function adoptOpeningTurns(runtime: SurfaceChatTurnRuntime, chatId: string | null): boolean {
  const previous = prepared
  prepared = undefined
  if (!previous) return false
  if (previous.runtime === runtime && previous.chatId === chatId) return true
  previous.runtime.endConversation()
  return false
}
