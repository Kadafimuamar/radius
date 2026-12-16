/**
 * Model-based OCR for `captcha.readText`.
 *
 * Mirrors Aside's "visual" model category by sending a small Responses
 * request with an `input_image` part and an OCR-only prompt, then aggregating
 * `response.output_text.delta` SSE events back into a single trimmed string.
 *
 * Reuses the Codex credential + responses URL helpers already used by
 * `web_search` and the SSE block extractor, so this stays text/HTTP only and
 * doesn't depend on the Pi agent or a child process.
 */

import {
  readOpenAICodexCredential,
  resolveCodexResponsesUrl,
} from '../../../lib/web-search/codex-auth.ts'
import { extractSseDataBlocks } from '../../../lib/web-search/sse.ts'
import { CODEX_DEFAULT_MODEL_ID } from '../../../../shared/agent-runtime/model-defaults.ts'

/** Verbatim Aside OCR prompt. */
export const CAPTCHA_OCR_PROMPT =
  'Read the distorted/styled text in this image from left to right.\n'
  + 'Respond with ONLY the characters in order. No quotes, no explanation.'

const DEFAULT_MAX_OUTPUT_TOKENS = 64
const DEFAULT_TIMEOUT_MS = 30_000

/**
 * Resolves the visual model id to use for OCR. Falls back to the default
 * Pi Codex model (currently `gpt-5.5`, which is vision-capable). The env
 * override exists so live runs can pin a specific vision model without
 * needing a settings UI; once a real `modelCategories.visual` setting
 * exists this is where it should be read from.
 */
export function resolveVisualModel(): string {
  const override = process.env.INSPECTOR_CAPTCHA_VISUAL_MODEL?.trim()
  if (override) return override
  return CODEX_DEFAULT_MODEL_ID
}

export type VisualOcrInput = {
  mimeType: string
  base64: string
  prompt?: string
  maxTokens?: number
  modelId?: string
  signal?: AbortSignal
  timeoutMs?: number
}

type ResponsesEvent = {
  type?: unknown
  delta?: unknown
  text?: unknown
  output_text?: unknown
}

function appendDelta(buffer: string, event: ResponsesEvent): string {
  const type = typeof event.type === 'string' ? event.type : ''
  if (type === 'response.output_text.delta' && typeof event.delta === 'string') {
    return buffer + event.delta
  }
  if (type === 'response.output_text.done' && typeof event.text === 'string') {
    // Some providers omit deltas and only emit the final string.
    return buffer || event.text
  }
  if (type === 'response.completed' && typeof event.output_text === 'string') {
    return buffer || event.output_text
  }
  return buffer
}

/**
 * Drains a Responses SSE stream and returns the concatenated assistant text.
 * Exposed for unit tests so we can validate the aggregator without a network
 * call.
 */
export function aggregateOcrResponseText(events: unknown[]): string {
  let buffer = ''
  for (const raw of events) {
    if (!raw || typeof raw !== 'object') continue
    buffer = appendDelta(buffer, raw as ResponsesEvent)
  }
  return buffer
}

/**
 * Performs a single-shot vision OCR call. Returns the trimmed text, or
 * `null` if no Codex credential is available, the request fails, or the
 * model returns nothing. Never throws — callers fall back to manual
 * click/drag when OCR is unavailable.
 */
export async function runVisualOcr(input: VisualOcrInput): Promise<string | null> {
  if (typeof fetch !== 'function') return null
  if (!input.base64 || !input.mimeType) return null

  const credential = readOpenAICodexCredential()
  if (!credential) {
    console.warn('[captcha.readText] No Codex credential available; OCR skipped. Connect Codex in Settings > Agents.')
    return null
  }

  const modelId = input.modelId?.trim() || resolveVisualModel()
  const prompt = input.prompt ?? CAPTCHA_OCR_PROMPT
  const maxTokens = Math.max(1, input.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS)
  const timeoutMs = Math.max(1_000, input.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const url = resolveCodexResponsesUrl(undefined)

  const controller = new AbortController()
  const externalSignal = input.signal
  const onExternalAbort = () => controller.abort(externalSignal?.reason)
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort(externalSignal.reason)
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(new Error('captcha.readText OCR request timed out.')), timeoutMs)

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + credential.accessToken,
        'chatgpt-account-id': credential.accountId,
        originator: 'radius',
        'User-Agent': 'Radius',
        'OpenAI-Beta': 'responses=experimental',
        accept: 'text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: modelId,
        store: false,
        stream: true,
        max_output_tokens: maxTokens,
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_text', text: prompt },
              { type: 'input_image', image_url: `data:${input.mimeType};base64,${input.base64}` },
            ],
          },
        ],
      }),
      signal: controller.signal,
    })
    if (!response.ok) {
      console.warn('[captcha.readText] OCR request failed with status', response.status)
      return null
    }
    const text = await response.text()
    const events: unknown[] = []
    for (const data of extractSseDataBlocks(text)) {
      try {
        events.push(JSON.parse(data))
      } catch {
        // ignore malformed SSE fragments
      }
    }
    const aggregated = aggregateOcrResponseText(events).trim()
    return aggregated.length > 0 ? aggregated : null
  } catch (error) {
    console.warn('[captcha.readText] OCR request errored:', error instanceof Error ? error.message : String(error))
    return null
  } finally {
    clearTimeout(timer)
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
  }
}
