/**
 * Token budgeting for tab attachments — port of Dia's `Tiktoken` +
 * `TokenizerReplacementRegistry`. Real production wiring uses
 * `@dqbd/tiktoken` (or `js-tiktoken`); we ship a deterministic
 * heuristic estimator as the default so tests + CI work without the
 * native dep.
 *
 * The interface mirrors Dia's:
 *   - `encode(text)` → token count + per-token boundaries
 *   - `truncate(text, maxTokens)` → text clipped to fit
 *   - `streamingDetokenize` → callbacks for citation span matching
 *
 * `TokenizerReplacementRegistry` maps `model id → tokenizer` so the
 * prompt builder gets the right counter when a more precise tokenizer
 * is registered at boot.
 */

export interface TokenizerEncodeResult {
  tokenCount: number
  /** Optional per-token character ranges for citation hydration. */
  spans?: Array<{ start: number; end: number; tokenIndex: number }>
}

export interface Tokenizer {
  /** Stable name used in cache keys + telemetry. */
  name: string
  /**
   * Either an exact tokenizer (e.g. tiktoken cl100k_base) or a
   * heuristic estimator. The truncation pass is allowed to over-cut
   * by ~5% when this is true.
   */
  isHeuristic: boolean
  encode(text: string): TokenizerEncodeResult
  /** Char count corresponding to the first `maxTokens` tokens. */
  truncate(text: string, maxTokens: number): { text: string; tokenCount: number; truncated: boolean }
}

/**
 * Heuristic tokenizer — counts tokens as ~4 characters of english
 * text per token (matches OpenAI's published rule of thumb). Splits
 * on word boundaries so spans line up with whole words for citation
 * hydration.
 */
export function createHeuristicTokenizer(name = 'heuristic-4cpt'): Tokenizer {
  const CHARS_PER_TOKEN = 4
  return {
    name,
    isHeuristic: true,
    encode(text: string): TokenizerEncodeResult {
      const wordRe = /\S+|\s+/g
      const spans: Array<{ start: number; end: number; tokenIndex: number }> = []
      let tokenIndex = 0
      let m: RegExpExecArray | null
      while ((m = wordRe.exec(text)) !== null) {
        const wordLen = m[0].length
        const tokens = Math.max(1, Math.ceil(wordLen / CHARS_PER_TOKEN))
        for (let i = 0; i < tokens; i += 1) {
          const sliceLen = Math.min(CHARS_PER_TOKEN, wordLen - i * CHARS_PER_TOKEN)
          spans.push({
            start: m.index + i * CHARS_PER_TOKEN,
            end: m.index + i * CHARS_PER_TOKEN + sliceLen,
            tokenIndex: tokenIndex + i,
          })
        }
        tokenIndex += tokens
      }
      return { tokenCount: tokenIndex, spans }
    },
    truncate(text: string, maxTokens: number) {
      const result = this.encode(text)
      if (result.tokenCount <= maxTokens) {
        return { text, tokenCount: result.tokenCount, truncated: false }
      }
      const span = result.spans?.[maxTokens - 1]
      if (!span) return { text: '', tokenCount: 0, truncated: true }
      return { text: text.slice(0, span.end), tokenCount: maxTokens, truncated: true }
    },
  }
}

/**
 * Mirrors Dia's `TokenizerReplacementRegistry` — maps model id to
 * the tokenizer that should count its prompt budget.
 */
export class TokenizerReplacementRegistry {
  private byModel = new Map<string, Tokenizer>()
  private fallback: Tokenizer = createHeuristicTokenizer('heuristic-4cpt-fallback')

  register(modelId: string, tokenizer: Tokenizer): void {
    this.byModel.set(modelId.toLowerCase(), tokenizer)
  }

  setFallback(tokenizer: Tokenizer): void {
    this.fallback = tokenizer
  }

  resolve(modelId: string | undefined): Tokenizer {
    if (!modelId) return this.fallback
    const lower = modelId.toLowerCase()
    const exact = this.byModel.get(lower)
    if (exact) return exact
    // Family fallback: drop the rightmost -segment until a registered key
    // matches. e.g. 'gpt-5.5-codex' → 'gpt-5.5' → 'gpt'.
    const parts = lower.split('-')
    while (parts.length > 1) {
      parts.pop()
      const candidate = this.byModel.get(parts.join('-'))
      if (candidate) return candidate
    }
    return this.fallback
  }

  registerProvider(provider: string, tokenizer: Tokenizer): void {
    this.byModel.set(provider.toLowerCase(), tokenizer)
  }
}

let singleton: TokenizerReplacementRegistry | null = null

export function getTokenizerRegistry(): TokenizerReplacementRegistry {
  if (!singleton) {
    singleton = new TokenizerReplacementRegistry()
    const heuristic = createHeuristicTokenizer()
    // Seed the Pi harness and common model families with the heuristic
    // tokenizer until a real backend is registered at boot.
    singleton.registerProvider('gpt-4', heuristic)
    singleton.registerProvider('gpt-5', heuristic)
  }
  return singleton
}

export function resetTokenizerRegistry(): void {
  singleton = null
}

/* -------------------------------------------------------------------------- */
/* StreamingDetokenizer — for citation span matching during streaming         */
/* -------------------------------------------------------------------------- */

export interface StreamingDetokenizerOptions {
  tokenizer: Tokenizer
  onSpan: (span: { start: number; end: number; tokenIndex: number; text: string }) => void
}

export class StreamingDetokenizer {
  private buffer = ''
  private absoluteStart = 0
  private opts: StreamingDetokenizerOptions
  constructor(opts: StreamingDetokenizerOptions) {
    this.opts = opts
  }
  push(chunk: string): void {
    this.buffer += chunk
    const result = this.opts.tokenizer.encode(this.buffer)
    if (!result.spans) return
    for (const span of result.spans) {
      this.opts.onSpan({
        start: this.absoluteStart + span.start,
        end: this.absoluteStart + span.end,
        tokenIndex: span.tokenIndex,
        text: this.buffer.slice(span.start, span.end),
      })
    }
    this.absoluteStart += this.buffer.length
    this.buffer = ''
  }
}
