import type { ChatVirtualLayoutSnapshot } from '../../../../../packages/chat-ui/src/shells/chatTurnVirtualization'
import type { Root } from 'react-dom/client'

let root: Root | undefined
let interactive = false
let unsubscribe: (() => void) | undefined

export function subscribeUntilInteractive(subscribe: () => () => void): void {
  if (!interactive) unsubscribe = subscribe()
}

export function openingRoot(create: () => Root): Root {
  return root ??= create()
}

export function takeOpeningRoot(): Root | undefined {
  interactive = true
  unsubscribe?.()
  unsubscribe = undefined
  return root
}

let position: { chatId: string; layout: ChatVirtualLayoutSnapshot } | undefined

export function exportScroll(chatId: string, layout: ChatVirtualLayoutSnapshot): void {
  position = { chatId, layout }
}

export function takeScroll(chatId: string | null | undefined): ChatVirtualLayoutSnapshot | undefined {
  const saved = position
  position = undefined
  return saved && saved.chatId === chatId ? saved.layout : undefined
}
