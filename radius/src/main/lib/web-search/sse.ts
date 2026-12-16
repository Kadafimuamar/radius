// Hosted OpenAI Responses returns SSE; we only need the `data:` blocks. Each block is
// either a JSON object event or the literal `[DONE]` terminator.

export async function readResponseText(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch {
    return ''
  }
}

export function extractSseDataBlocks(text: string): string[] {
  const blocks: string[] = []
  for (const chunk of text.split('\n\n')) {
    const data = chunk
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('\n')
      .trim()
    if (data && data !== '[DONE]') blocks.push(data)
  }
  return blocks
}

export function parseHostedSearchEvents(text: string): unknown[] {
  const events: unknown[] = []
  for (const data of extractSseDataBlocks(text)) {
    try {
      events.push(JSON.parse(data))
    } catch {
      // Ignore malformed SSE fragments; the HTTP status handling at the call site covers
      // provider failures.
    }
  }
  return events
}

export async function collectHostedSearchEvents(response: Response): Promise<unknown[]> {
  return parseHostedSearchEvents(await response.text())
}
