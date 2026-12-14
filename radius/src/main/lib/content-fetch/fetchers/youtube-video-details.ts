// YouTube video metadata fetcher — reads `window.ytInitialPlayerResponse`
// from the page (no scraping needed; it's the video's own structured
// data) and returns title/author/views/description.

import type { ContentFetchErrorCategory } from './errors.ts'
import {
  ContentFetchError,
  networkError,
  notFoundError,
  parsingError,
  timeoutError,
  validationError,
} from './errors.ts'
import type { ContentFetcher } from './types.ts'
import { execInTab, parseTabWebContentsId } from './webcontents-exec.ts'

type PageVideoDetailsResult =
  | {
      ok: true
      title?: string | null
      author?: string | null
      description?: string | null
      viewCount?: number | string | null
      publishDate?: string | null
    }
  | {
      ok: false
      category: ContentFetchErrorCategory
      message: string
      isBenign?: boolean
    }

const VIDEO_DETAILS_SCRIPT = `
(async () => {
  try {
    const playerResponse = window.ytInitialPlayerResponse;
    if (!playerResponse) {
      return JSON.stringify({
        ok: false,
        category: 'VALIDATION',
        message: 'Not on YouTube watch page',
        isBenign: true,
      });
    }
    const videoDetails = playerResponse.videoDetails;
    if (!videoDetails) {
      return JSON.stringify({
        ok: false,
        category: 'VALIDATION',
        message: 'YouTube video details are unavailable',
        isBenign: true,
      });
    }
    return JSON.stringify({
      ok: true,
      title: videoDetails.title || null,
      author: videoDetails.author || null,
      description: videoDetails.shortDescription || null,
      viewCount: videoDetails.viewCount || null,
      publishDate: playerResponse.microformat?.playerMicroformatRenderer?.publishDate || null,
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

function isYouTubeWatchUrl(url: URL): boolean {
  const isYouTubeHost = url.hostname === 'youtube.com' || url.hostname.endsWith('.youtube.com')
  return isYouTubeHost && url.pathname === '/watch'
}

function parsePageResult(raw: string): PageVideoDetailsResult {
  try {
    return JSON.parse(raw) as PageVideoDetailsResult
  } catch {
    return {
      ok: false,
      category: 'PARSING',
      message: 'Failed to parse YouTube video details result',
      isBenign: true,
    }
  }
}

function errorFromPageResult(
  result: Extract<PageVideoDetailsResult, { ok: false }>,
  method: string,
): ContentFetchError {
  const opts = {
    integrationName: youtubeVideoDetailsFetcher.name,
    method,
    isBenign: result.isBenign,
  }
  switch (result.category) {
    case 'VALIDATION':
      return validationError(result.message, opts)
    case 'NOT_FOUND':
      return notFoundError(result.message, opts)
    case 'PARSING':
      return parsingError(result.message, opts)
    case 'TIMEOUT':
      return timeoutError(result.message, opts)
    case 'NETWORK':
      return networkError(result.message, opts)
    case 'INTERNAL':
    default:
      return new ContentFetchError('INTERNAL', result.message, opts)
  }
}

function formatVideoDetailsMarkdown(result: Extract<PageVideoDetailsResult, { ok: true }>): string {
  const lines: string[] = []
  const title = result.title?.trim() || 'YouTube Video'
  lines.push(`# ${title}`)
  lines.push('')
  if (result.author) lines.push(`- Author: ${result.author}`)
  if (result.viewCount !== undefined && result.viewCount !== null && result.viewCount !== '') {
    lines.push(`- Views: ${result.viewCount}`)
  }
  if (result.publishDate) lines.push(`- Published: ${result.publishDate}`)

  const description = result.description?.trim()
  if (description) {
    lines.push('')
    lines.push(description.slice(0, 2000))
  }

  return lines.join('\n')
}

export const youtubeVideoDetailsFetcher: ContentFetcher = {
  name: 'youtube-video-details',
  version: '1',
  match(url) {
    return isYouTubeWatchUrl(url)
  },
  async fetch(ctx) {
    const tabId = parseTabWebContentsId(ctx.descriptor.tabId ?? ctx.descriptor.tabIds[0])
    if (tabId === undefined) {
      return {
        ok: false,
        error: notFoundError('No tab id was provided for YouTube video details extraction', {
          integrationName: youtubeVideoDetailsFetcher.name,
          method: 'player-response',
          isBenign: true,
        }),
      }
    }

    const raw = await execInTab<string>(tabId, VIDEO_DETAILS_SCRIPT, ctx.signal)
    const result = parsePageResult(raw)
    if (!result.ok) {
      return {
        ok: false,
        error: errorFromPageResult(result, 'player-response'),
      }
    }

    const markdown = formatVideoDetailsMarkdown(result)
    return {
      ok: true,
      content: {
        markdown,
        raw,
        mediaType: 'application/json',
      },
      method: 'player-response',
    }
  },
}
