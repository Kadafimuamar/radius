import type { ChatMessage } from '@inspector/contracts'
import type { StreamingSessionState } from '@inspector/chat-core'
import type { ChatPageMessagePartsPatch } from './contracts/chat'

type Change = NonNullable<StreamingSessionState['messageChange']>

/** One immutable published message, not a chain or a second transcript. */
export interface ChatMessagePartsBase {
  revision: number
  index: number
  message: ChatMessage
}

/** The writer's exact revision and sparse edit proof avoid rescanning accumulated
 * event parts. Unknown edits/retractions, missed publications and projections use
 * the existing complete-message fallback instead. No text or events are dropped. */
export function encodeChatMessagePartsPatch(
  before: ChatMessagePartsBase | undefined,
  after: ChatMessage | undefined,
  change: Change | undefined,
  index: number,
): { message: ChatMessage; patch: ChatPageMessagePartsPatch } | undefined {
  const proof = change?.parts
  if (!before || !after || !proof || before.revision !== change.previous
    || before.index !== index || proof.index !== index
    || before.message.id !== after.id || proof.messageId !== after.id || before.message.role !== after.role
    || proof.previousPartCount !== before.message.parts.length || after.parts.length < proof.previousPartCount) return
  const updates: ChatPageMessagePartsPatch['updates'] = []
  const seen = new Set<number>()
  for (const index of proof.changed) {
    if (!Number.isInteger(index) || index < 0 || index >= proof.previousPartCount || seen.has(index)) return
    seen.add(index)
    const old = before.message.parts[index], part = after.parts[index]
    if (!part) return
    // The stream writer produces these exact text fields. Extra fields require
    // a complete part replacement so attachments/provider metadata cannot vanish.
    if (old?.type === 'text' && part.type === 'text' && old.id === part.id
      && Object.hasOwn(old, 'id') === Object.hasOwn(part, 'id')
      && Object.keys(old).every(key => key === 'type' || key === 'id' || key === 'text')
      && Object.keys(part).every(key => key === 'type' || key === 'id' || key === 'text')
      && typeof old.text === 'string' && typeof part.text === 'string' && part.text.startsWith(old.text)) {
      updates.push({ index, baseTextLength: old.text.length, textAppend: part.text.slice(old.text.length) })
    } else updates.push({ index, part })
  }
  return {
    message: { ...after, parts: after.parts.slice(proof.previousPartCount) },
    patch: { messageId: after.id, basePartCount: proof.previousPartCount, updates },
  }
}

/** Invalid bases must trigger full replay before changing any visible state. */
export function applyChatMessagePartsPatch(
  before: ChatMessage | undefined,
  message: ChatMessage | undefined,
  patch: ChatPageMessagePartsPatch,
): ChatMessage | undefined {
  if (!before || !message || patch.messageId !== before.id || message.id !== before.id || message.role !== before.role
    || !Array.isArray(before.parts) || !Array.isArray(message.parts)
    || !Number.isInteger(patch.basePartCount) || patch.basePartCount !== before.parts.length || !Array.isArray(patch.updates)) return
  const parts = before.parts.slice(), seen = new Set<number>()
  for (const update of patch.updates) {
    if (!update || !Number.isInteger(update.index) || update.index < 0 || update.index >= parts.length || seen.has(update.index)) return
    seen.add(update.index)
    if ('textAppend' in update) {
      const old = parts[update.index]
      if ('part' in update || old?.type !== 'text' || typeof old.text !== 'string'
        || update.baseTextLength !== old.text.length || typeof update.textAppend !== 'string') return
      parts[update.index] = { ...old, text: old.text + update.textAppend }
    } else {
      if (!update.part || typeof update.part !== 'object' || Array.isArray(update.part)) return
      parts[update.index] = update.part
    }
  }
  for (const part of message.parts) parts.push(part)
  return { ...message, parts }
}
