// GitHub fetcher — DOM-traverses an issue/PR page to extract title,
// body, and comments. Falls back to a generic main-region grab for
// non-issue URLs (e.g. repo home, files, profile).

import type { ContentFetchErrorCategory } from './errors.ts'
import { ContentFetchError, parsingError, validationError } from './errors.ts'
import { CONTENT_FETCH_FLAGS } from './feature-flags.ts'
import type { ContentFetcher } from './types.ts'
import { execInTab, parseTabWebContentsId } from './webcontents-exec.ts'

type PageGitHubResult =
  | {
      ok: true
      title: string
      body: string
      comments: string[]
      fallbackText?: string
    }
  | {
      ok: false
      category: ContentFetchErrorCategory
      message: string
      isBenign?: boolean
    }

const GITHUB_ISSUE_DOM_SCRIPT = `
(() => {
  try {
    const textOf = (node) => (node?.innerText || node?.textContent || '').trim();
    const title =
      textOf(document.querySelector('h1.gh-header-title')) ||
      textOf(document.querySelector('bdi.js-issue-title')) ||
      document.title;
    const bodyNode =
      document.querySelector('[data-testid="issue-body"]') ||
      document.querySelector('.markdown-body');
    const comments = [...document.querySelectorAll('.markdown-body')]
      .map(textOf)
      .filter(Boolean);
    return JSON.stringify({
      ok: true,
      title,
      body: textOf(bodyNode),
      comments,
    });
  } catch (error) {
    return JSON.stringify({
      ok: false,
      category: 'INTERNAL',
      message: error instanceof Error ? error.message : String(error),
    });
  }
})();
`

const GITHUB_FALLBACK_DOM_SCRIPT = `
(() => {
  try {
    const textOf = (node) => (node?.innerText || node?.textContent || '').trim();
    return JSON.stringify({
      ok: true,
      title: document.title || 'GitHub',
      body: '',
      comments: [],
      fallbackText: textOf(document.querySelector('main') || document.body),
    });
  } catch (error) {
    return JSON.stringify({
      ok: false,
      category: 'INTERNAL',
      message: error instanceof Error ? error.message : String(error),
    });
  }
})();
`

function isIssueOrPullRequestUrl(url: URL): boolean {
  return /^\/[^/]+\/[^/]+\/(issues|pull)\/\d+/.test(url.pathname)
}

function parsePageResult(raw: string): PageGitHubResult {
  try {
    return JSON.parse(raw) as PageGitHubResult
  } catch {
    return {
      ok: false,
      category: 'PARSING',
      message: 'Failed to parse GitHub extraction result',
      isBenign: true,
    }
  }
}

function errorFromPageResult(
  result: Extract<PageGitHubResult, { ok: false }>,
  method: string,
): ContentFetchError {
  const opts = {
    integrationName: githubFetcher.name,
    method,
    isBenign: result.isBenign,
  }
  if (result.category === 'VALIDATION') return validationError(result.message, opts)
  if (result.category === 'PARSING') return parsingError(result.message, opts)
  return new ContentFetchError(result.category, result.message, opts)
}

function formatIssueMarkdown(result: Extract<PageGitHubResult, { ok: true }>): string {
  const title = result.title.trim() || 'GitHub Issue'
  const lines = [`# ${title}`]
  const body = result.body.trim()
  if (body) {
    lines.push('')
    lines.push(body)
  }
  const comments = result.comments.map((comment) => comment.trim()).filter(Boolean)
  if (comments.length > 0) {
    lines.push('')
    lines.push('## Comments')
    lines.push('')
    lines.push(comments.join('\n\n---\n\n'))
  }
  return lines.join('\n')
}

function formatFallbackMarkdown(result: Extract<PageGitHubResult, { ok: true }>): string {
  const title = result.title.trim() || 'GitHub'
  const lines = [`# ${title}`]
  const fallbackText = result.fallbackText?.trim()
  if (fallbackText) {
    lines.push('')
    lines.push(fallbackText)
  }
  return lines.join('\n')
}

export const githubFetcher: ContentFetcher = {
  name: 'github',
  version: '1',
  match(url, descriptor) {
    return url.hostname === 'github.com' && Boolean(descriptor.tabId)
  },
  async fetch(ctx) {
    if (!CONTENT_FETCH_FLAGS.GITHUB_FETCH) {
      return {
        ok: false,
        error: validationError('GitHub integration disabled', {
          integrationName: githubFetcher.name,
          method: 'dom-fallback',
          isBenign: true,
        }),
      }
    }

    const tabId = parseTabWebContentsId(ctx.descriptor.tabId)
    if (tabId === undefined) {
      return {
        ok: false,
        error: validationError('No tab id was provided for GitHub extraction', {
          integrationName: githubFetcher.name,
          method: 'dom-fallback',
          isBenign: true,
        }),
      }
    }

    const isIssue = isIssueOrPullRequestUrl(ctx.url)
    const method = isIssue ? 'dom-issue' : 'dom-fallback'
    const raw = await execInTab<string>(
      tabId,
      isIssue ? GITHUB_ISSUE_DOM_SCRIPT : GITHUB_FALLBACK_DOM_SCRIPT,
      ctx.signal,
    )
    const result = parsePageResult(raw)
    if (!result.ok) {
      return { ok: false, error: errorFromPageResult(result, method) }
    }

    return {
      ok: true,
      content: {
        markdown: isIssue ? formatIssueMarkdown(result) : formatFallbackMarkdown(result),
        raw,
        mediaType: 'application/json',
      },
      method,
    }
  },
}
