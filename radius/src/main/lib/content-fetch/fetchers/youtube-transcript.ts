// YouTube transcript fetcher — opens the transcript pane via DOM
// click, polls for the transcript renderer, then walks segment nodes
// to assemble a `[hh:mm:ss] line` markdown transcript. Falls back to
// the video-details fetcher when no transcript is available so the
// caller still gets useful page content.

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
import { youtubeVideoDetailsFetcher } from './youtube-video-details.ts'

export const WAIT_TIMEOUT_MS = 4000
export const POLL_INTERVAL_MS = 150

type PageTranscriptResult =
  | {
      ok: true
      hasTranscript: boolean
      languageCode?: string | null
      transcript?: string | null
    }
  | {
      ok: false
      category: ContentFetchErrorCategory
      message: string
      isBenign?: boolean
    }

const TRANSCRIPT_SCRIPT = `
(async () => {
  const WAIT_TIMEOUT_MS = ${WAIT_TIMEOUT_MS};
  const POLL_INTERVAL_MS = ${POLL_INTERVAL_MS};
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (resolveValue) => {
    const start = Date.now();
    while (Date.now() - start < WAIT_TIMEOUT_MS) {
      const value = resolveValue();
      if (value) return value;
      await sleep(POLL_INTERVAL_MS);
    }
    return null;
  };

  try {
    if (!window.ytInitialPlayerResponse) {
      return JSON.stringify({
        ok: false,
        category: 'VALIDATION',
        message: 'Not on YouTube watch page',
        isBenign: true,
      });
    }

    const transcriptButton = await waitFor(() =>
      document.querySelector('div.ytd-video-description-transcript-section-renderer button')
    );
    if (!transcriptButton) {
      return JSON.stringify({
        ok: false,
        category: 'NOT_FOUND',
        message: 'Timed out waiting for transcript open button',
        isBenign: true,
      });
    }
    if (transcriptButton.disabled || transcriptButton.getAttribute('aria-disabled') === 'true') {
      return JSON.stringify({
        ok: false,
        category: 'NOT_FOUND',
        message: 'Transcript trigger is disabled',
        isBenign: true,
      });
    }

    transcriptButton.click();

    const transcriptRoot = await waitFor(() =>
      document.querySelector('div#content.ytd-transcript-renderer')
    );
    if (!transcriptRoot) {
      return JSON.stringify({
        ok: false,
        category: 'NOT_FOUND',
        message: 'Timed out waiting for transcript renderer content',
        isBenign: true,
      });
    }

    const lines = [...transcriptRoot.querySelectorAll('ytd-transcript-segment-renderer')]
      .map((segment) => {
        const timestamp = segment.querySelector('.segment-timestamp')?.textContent?.trim();
        const text = segment.querySelector('.segment-text')?.textContent?.trim();
        return timestamp && text ? '[' + timestamp + '] ' + text : null;
      })
      .filter(Boolean);
    const transcript = lines.join('\\n');

    if (!transcript) {
      return JSON.stringify({
        ok: false,
        category: 'NOT_FOUND',
        message: 'no transcript',
        isBenign: true,
      });
    }

    return JSON.stringify({
      ok: true,
      hasTranscript: true,
      languageCode: transcriptRoot.getAttribute('lang') || transcriptRoot.getAttribute('xml:lang') || null,
      transcript,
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

function parsePageResult(raw: string): PageTranscriptResult {
  try {
    return JSON.parse(raw) as PageTranscriptResult
  } catch {
    return {
      ok: false,
      category: 'PARSING',
      message: 'Failed to parse YouTube transcript result',
      isBenign: true,
    }
  }
}

function errorFromPageResult(
  result: Extract<PageTranscriptResult, { ok: false }>,
  method: string,
): ContentFetchError {
  const opts = {
    integrationName: youtubeTranscriptFetcher.name,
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

function formatTranscriptMarkdown(result: Extract<PageTranscriptResult, { ok: true }>): string {
  const lines = ['# YouTube Transcript']
  if (result.languageCode) {
    lines.push('')
    lines.push(`Language: ${result.languageCode}`)
  }
  lines.push('')
  lines.push(result.transcript?.trim() ?? '')
  return lines.join('\n')
}

function shouldFallbackToVideoDetails(result: Extract<PageTranscriptResult, { ok: false }>): boolean {
  return result.category === 'NOT_FOUND'
}

export const youtubeTranscriptFetcher: ContentFetcher = {
  name: 'youtube-transcript',
  version: '4',
  match(url, descriptor) {
    return isYouTubeWatchUrl(url) && Boolean(descriptor.tabId)
  },
  async fetch(ctx) {
    const tabId = parseTabWebContentsId(ctx.descriptor.tabId)
    if (tabId === undefined) {
      return {
        ok: false,
        error: notFoundError('No tab id was provided for YouTube transcript extraction', {
          integrationName: youtubeTranscriptFetcher.name,
          method: 'dom-transcript',
          isBenign: true,
        }),
      }
    }

    const raw = await execInTab<string>(tabId, TRANSCRIPT_SCRIPT, ctx.signal)
    const result = parsePageResult(raw)
    if (!result.ok) {
      if (shouldFallbackToVideoDetails(result)) {
        // TODO: Dia treats transcript and video details as separate integrations;
        // this pipeline merges them so YouTube watch pages can fall back cleanly.
        return youtubeVideoDetailsFetcher.fetch(ctx)
      }
      return {
        ok: false,
        error: errorFromPageResult(result, 'dom-transcript'),
      }
    }

    if (!result.hasTranscript || !result.transcript?.trim()) {
      return youtubeVideoDetailsFetcher.fetch(ctx)
    }

    const markdown = formatTranscriptMarkdown(result)
    return {
      ok: true,
      content: {
        markdown,
        raw,
        mediaType: 'text/markdown',
      },
      method: 'dom-transcript',
    }
  },
}
