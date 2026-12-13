export function mergeStreamingText(previousText: string, incomingText: string): string {
  if (!incomingText) return previousText
  if (!previousText) return incomingText
  if (incomingText === previousText) return previousText
  if (incomingText.startsWith(previousText)) return incomingText
  if (previousText.startsWith(incomingText)) return previousText
  // Divergent texts (no clean prefix relationship) — happens when a
  // model amends its own output between the last streamed delta and
  // the canonical final text (e.g. "🥹" → "🥹🥹🥹🥹"). The previous
  // `previousText + incomingText` fallback caused a snowball: every
  // re-render with the same divergent (prev, incoming) pair appended
  // another full copy, ballooning the message body N× over N React
  // commits.
  //
  // The consumers of this helper (SharedAssistantTextView,
  // SharedThinkingView) always pass the canonical full text from
  // `assistantItem.text` / thinking text — never raw deltas — so the
  // safe move is to trust whichever side is longer (the canonical
  // final from the processor), or the new one if same length.
  return incomingText.length >= previousText.length ? incomingText : previousText
}

export function formatDurationShort(ms: number): string {
  if (ms < 1000) {
    const fractionalSeconds = Math.max(0.1, ms / 1000)
    return `${fractionalSeconds.toFixed(1).replace(/\.0$/, '')}s`
  }
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rem = seconds % 60
  if (minutes < 60) return rem ? `${minutes}m ${rem}s` : `${minutes}m`

  const hours = Math.floor(minutes / 60)
  const remainingMinutes = minutes % 60
  return [
    `${hours}h`,
    remainingMinutes ? `${remainingMinutes}m` : '',
    rem ? `${rem}s` : '',
  ].filter(Boolean).join(' ')
}

function separateInlineBoldFromFollowingText(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/\*\*([^*]+)\*\*(?=[^\s*])/g, '**$1**\n\n'))
    .join('\n')
}

export function preprocessThinkingText(text: string): string {
  if (!text) return text

  let processed = text
  processed = processed.replace(/(^|\n)\s*\*\*\s*\n+\s*([^*\n]+)\*\*/g, '$1\n\n**$2**')
  processed = processed.replace(/\.\*\*(?=\s|$)/g, '.')
  processed = processed.replace(/^([^*]*)([a-z])\*\*(?=\s*$)/gm, (match, before, lastChar) => {
    if (before.includes('**')) return match
    return before + lastChar
  })
  processed = processed.replace(/\*\*([^*\n]+)\*\*\1/g, '**$1**')
  processed = processed.replace(/([A-Z][^.!?\n]{15,60})(?:\1)+/g, '$1')
  processed = separateInlineBoldFromFollowingText(processed)
  processed = processed.replace(/([^\n])\n(\*\*)/g, '$1\n\n$2')
  processed = processed.replace(/\n{3,}/g, '\n\n')
  processed = processed.replace(/^\*\*\s*$/gm, '')
  processed = processed.replace(/\*\*[ \t]*\*\*/g, '')

  return processed.trim()
}
