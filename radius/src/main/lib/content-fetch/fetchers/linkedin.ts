// LinkedIn profile fetcher — DOM-traverses the profile page to extract
// the person's name + the Experience section. Returns a benign
// VALIDATION error on non-profile pages so the caller can fall back.

import type { ContentFetchErrorCategory } from './errors.ts'
import { ContentFetchError, parsingError, validationError } from './errors.ts'
import { CONTENT_FETCH_FLAGS } from './feature-flags.ts'
import type { ContentFetcher } from './types.ts'
import { execInTab, parseTabWebContentsId } from './webcontents-exec.ts'

type PageLinkedInResult =
  | {
      ok: true
      name: string
      experience: string
    }
  | {
      ok: false
      category: ContentFetchErrorCategory
      message: string
      isBenign?: boolean
    }

const LINKEDIN_DOM_SCRIPT = `
(() => {
  try {
    const textOf = (node) => (node?.innerText || node?.textContent || '').trim();
    const name = textOf(document.querySelector('h1'));
    const experienceNode = document.evaluate(
      "//main//*[@id='experience']",
      document,
      null,
      XPathResult.FIRST_ORDERED_NODE_TYPE,
      null
    ).singleNodeValue;
    const experience = textOf(experienceNode?.parentElement || experienceNode);
    // A LinkedIn *profile* page is identified by the presence of an
    // \`#experience\` section. The feed, jobs, messaging, notifications,
    // and search pages all have an <h1> too, so checking for "name OR
    // experience" was too permissive — those would pass as ok:true
    // with empty experience and the agent would receive a useless
    // stub. Require an experience section; non-profile pages fall
    // through to the generic extractor via the adapter's benign path.
    if (!experience) {
      return JSON.stringify({
        ok: false,
        category: 'VALIDATION',
        message: 'Not a LinkedIn profile page (no #experience section)',
        isBenign: true,
      });
    }
    return JSON.stringify({ ok: true, name, experience });
  } catch (error) {
    return JSON.stringify({
      ok: false,
      category: 'INTERNAL',
      message: error instanceof Error ? error.message : String(error),
    });
  }
})();
`

function parsePageResult(raw: string): PageLinkedInResult {
  try {
    return JSON.parse(raw) as PageLinkedInResult
  } catch {
    return {
      ok: false,
      category: 'PARSING',
      message: 'Failed to parse LinkedIn extraction result',
      isBenign: true,
    }
  }
}

function errorFromPageResult(result: Extract<PageLinkedInResult, { ok: false }>): ContentFetchError {
  const opts = {
    integrationName: linkedInFetcher.name,
    method: 'dom-linkedin',
    isBenign: result.isBenign,
  }
  if (result.category === 'VALIDATION') return validationError(result.message, opts)
  if (result.category === 'PARSING') return parsingError(result.message, opts)
  return new ContentFetchError(result.category, result.message, opts)
}

function formatLinkedInMarkdown(result: Extract<PageLinkedInResult, { ok: true }>): string {
  const name = result.name.trim() || 'LinkedIn Profile'
  const lines = [`# ${name}`, '', '## Experience']
  const experience = result.experience.trim()
  if (experience) {
    lines.push('')
    lines.push(experience)
  }
  return lines.join('\n')
}

export const linkedInFetcher: ContentFetcher = {
  name: 'linkedin',
  version: '1',
  match(url, descriptor) {
    const isLinkedInHost = url.hostname === 'linkedin.com' || url.hostname.endsWith('.linkedin.com')
    return isLinkedInHost && Boolean(descriptor.tabId)
  },
  async fetch(ctx) {
    if (!CONTENT_FETCH_FLAGS.LINKEDIN_SEARCH) {
      return {
        ok: false,
        error: validationError('LinkedIn integration disabled', {
          integrationName: linkedInFetcher.name,
          method: 'dom-linkedin',
          isBenign: true,
        }),
      }
    }

    const tabId = parseTabWebContentsId(ctx.descriptor.tabId)
    if (tabId === undefined) {
      return {
        ok: false,
        error: validationError('No tab id was provided for LinkedIn extraction', {
          integrationName: linkedInFetcher.name,
          method: 'dom-linkedin',
          isBenign: true,
        }),
      }
    }

    const raw = await execInTab<string>(tabId, LINKEDIN_DOM_SCRIPT, ctx.signal)
    const result = parsePageResult(raw)
    if (!result.ok) {
      return { ok: false, error: errorFromPageResult(result) }
    }

    return {
      ok: true,
      content: {
        markdown: formatLinkedInMarkdown(result),
        raw,
        mediaType: 'application/json',
      },
      method: 'dom-linkedin',
    }
  },
}
