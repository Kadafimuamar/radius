import * as React from 'react'
import { observeReadOnlyOverflow } from '../composer/observeReadOnlyOverflow'

export const SENT_BUBBLE_CLASS = 'ml-auto w-fit max-w-[min(100%,36rem)] bg-[var(--chat-inline-bubble-read-bg)] px-4 py-2.5 text-left text-(--chat-inline-bubble-read-text) shadow-none'

const READ_ONLY_SENT_MESSAGE_LINE_HEIGHT_PX = 24
const COLLAPSED_SENT_MESSAGE_LINE_COUNT = 20
export const COLLAPSED_SENT_MESSAGE_MAX_HEIGHT_PX =
  READ_ONLY_SENT_MESSAGE_LINE_HEIGHT_PX * COLLAPSED_SENT_MESSAGE_LINE_COUNT

export function PlainSentMessage({ text, expanded = false, onOverflow }: {
  text: string
  expanded?: boolean
  onOverflow?: (overflowing: boolean) => void
}) {
  const ref = React.useRef<HTMLParagraphElement>(null)
  React.useEffect(() => {
    const element = ref.current
    if (!element || !onOverflow) return
    return observeReadOnlyOverflow(element, COLLAPSED_SENT_MESSAGE_MAX_HEIGHT_PX, onOverflow)
  }, [text, onOverflow])
  return (
    <p
      ref={ref}
      data-chat-plain-message=""
      translate="no"
      className="m-0 min-h-6 w-full whitespace-break-spaces pt-[2px] text-[15px] leading-6 text-(--chat-inline-bubble-read-text)"
      style={{
        overflowWrap: 'break-word',
        maxHeight: expanded ? 'none' : COLLAPSED_SENT_MESSAGE_MAX_HEIGHT_PX,
        overflowY: expanded ? 'visible' : 'hidden',
      }}
    >
      {text}
    </p>
  )
}
