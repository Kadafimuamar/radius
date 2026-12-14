// Reddit thread fetcher — DOM-traverses `shreddit-comment` nodes on the
// new Reddit UI to extract the post title + each comment's text. Falls
// back to a benign VALIDATION error on non-thread pages so the caller
// can route to a generic fetcher.

import type { ContentFetchErrorCategory } from './errors.ts'
import { ContentFetchError, parsingError, validationError } from './errors.ts'
import type { ContentFetcher } from './types.ts'
import { execInTab, parseTabWebContentsId } from './webcontents-exec.ts'

type PageRedditResult =
  | {
      ok: true
      title: string
      comments: string[]
    }
  | {
      ok: false
      category: ContentFetchErrorCategory
      message: string
      isBenign?: boolean
    }

const REDDIT_DOM_SCRIPT = `
(() => {
  try {
    const textOf = (node) => (node?.innerText || node?.textContent || '').replace(/\\s+/g, ' ').trim();
    const title = textOf(document.querySelector('h1'));
    const comments = [...document.querySelectorAll('shreddit-comment')]
      .map(textOf)
      .filter(Boolean);
    // A Reddit *thread* page is identified by the presence of
    // <shreddit-comment> elements. Subreddit listings, user profiles,
    // search results, and the homepage all also contain an <h1>, so
    // checking just for a title was too permissive — those would
    // pass as ok:true with comments=[], the adapter wouldn't fall
    // through, and the agent would receive a useless stub like
    // '# Reddit Thread\\n\\nr/wholesome\\n\\n## Comments\\n'.
    if (comments.length === 0) {
      return JSON.stringify({
        ok: false,
        category: 'VALIDATION',
        message: 'Not a Reddit thread page (no <shreddit-comment> elements)',
        isBenign: true,
      });
    }
    return JSON.stringify({ ok: true, title, comments });
  } catch (error) {
    return JSON.stringify({
      ok: false,
      category: 'INTERNAL',
      message: error instanceof Error ? error.message : String(error),
    });
  }
})();
`

function parsePageResult(raw: string): PageRedditResult {
  try {
    return JSON.parse(raw) as PageRedditResult
  } catch {
    return {
      ok: false,
      category: 'PARSING',
      message: 'Failed to parse Reddit extraction result',
      isBenign: true,
    }
  }
}

function errorFromPageResult(result: Extract<PageRedditResult, { ok: false }>): ContentFetchError {
  const opts = {
    integrationName: redditFetcher.name,
    method: 'dom-shreddit',
    isBenign: result.isBenign,
  }
  if (result.category === 'VALIDATION') return validationError(result.message, opts)
  if (result.category === 'PARSING') return parsingError(result.message, opts)
  return new ContentFetchError(result.category, result.message, opts)
}

function formatRedditMarkdown(result: Extract<PageRedditResult, { ok: true }>): string {
  const lines = ['# Reddit Thread']
  if (result.title.trim()) {
    lines.push('')
    lines.push(result.title.trim())
  }
  lines.push('')
  lines.push('## Comments')
  lines.push('')
  lines.push(...result.comments.map((comment) => `- ${comment.trim()}`))
  return lines.join('\n')
}

export const redditFetcher: ContentFetcher = {
  name: 'reddit',
  version: '1',
  match(url, descriptor) {
    const isRedditHost = url.hostname === 'reddit.com' || url.hostname.endsWith('.reddit.com')
    return isRedditHost && Boolean(descriptor.tabId)
  },
  async fetch(ctx) {
    const tabId = parseTabWebContentsId(ctx.descriptor.tabId)
    if (tabId === undefined) {
      return {
        ok: false,
        error: validationError('No tab id was provided for Reddit extraction', {
          integrationName: redditFetcher.name,
          method: 'dom-shreddit',
          isBenign: true,
        }),
      }
    }

    const raw = await execInTab<string>(tabId, REDDIT_DOM_SCRIPT, ctx.signal)
    const result = parsePageResult(raw)
    if (!result.ok) {
      return { ok: false, error: errorFromPageResult(result) }
    }

    return {
      ok: true,
      content: {
        markdown: formatRedditMarkdown(result),
        raw,
        mediaType: 'application/json',
      },
      method: 'dom-shreddit',
    }
  },
}
