import {
  OPENAI_CODEX_PROVIDER_ID,
  OPENAI_RESPONSES_URL,
  readOpenAICodexCredential,
  resolveCodexResponsesUrl,
} from './codex-auth.ts'
import type { ToolContext } from '../browser-use/types.ts'

export interface HostedSearchTransport {
  url: string
  modelId: string
  headers: Record<string, string>
}

export interface HostedSearchRequestBody {
  model: string
  store: false
  stream: true
  instructions: string
  tool_choice: 'required'
  include: string[]
  tools: Array<{ type: 'web_search' }>
  input: Array<{
    role: 'user'
    content: Array<{ type: 'input_text'; text: string }>
  }>
}

export function createHostedSearchRequest(
  query: string,
  maxResults: number,
  modelId: string | undefined,
): HostedSearchRequestBody {
  return {
    model: modelId || 'gpt-5.5',
    store: false,
    stream: true,
    instructions:
      'You are a web search helper. Use the hosted web_search tool, then return only compact JSON with search results containing title, url, and snippet fields.',
    tool_choice: 'required',
    include: ['web_search_call.action.sources'],
    tools: [{ type: 'web_search' }],
    input: [
      {
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: [
              'Search the web for current and factual information about:',
              query,
              '',
              'Return JSON only with this exact shape:',
              '{"results":[{"title":"...","url":"https://...","snippet":"..."}]}',
              'Include up to ' + maxResults + ' relevant results. Keep snippets concise and factual.',
            ].join('\n'),
          },
        ],
      },
    ],
  }
}

export function resolveHostedSearchTransport(ctx: ToolContext | undefined): HostedSearchTransport {
  if (ctx?.hostedSearchTransport) return ctx.hostedSearchTransport
  const model = ctx && ctx.model && typeof ctx.model === 'object' ? ctx.model : {}
  if (model.provider === OPENAI_CODEX_PROVIDER_ID) {
    const credential = readOpenAICodexCredential()
    if (!credential) {
      throw new Error('No Codex account credentials are available for web_search. Connect Codex account in Settings > Agents.')
    }
    return {
      url: resolveCodexResponsesUrl(model.baseUrl),
      modelId: typeof model.id === 'string' ? model.id : 'gpt-5.5',
      headers: {
        Authorization: 'Bearer ' + credential.accessToken,
        'chatgpt-account-id': credential.accountId,
        originator: 'radius',
        'User-Agent': 'Radius',
        'OpenAI-Beta': 'responses=experimental',
        accept: 'text/event-stream',
        'content-type': 'application/json',
      },
    }
  }

  const apiKey = process.env.OPENAI_API_KEY
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is required for web_search when the active model is not a Codex account model.')
  }
  return {
    url: OPENAI_RESPONSES_URL,
    modelId: typeof model.id === 'string' ? model.id : 'gpt-5.5',
    headers: {
      Authorization: 'Bearer ' + apiKey,
      accept: 'text/event-stream',
      'content-type': 'application/json',
    },
  }
}
