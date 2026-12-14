// Canvas LMS file fetcher — when the user has a Canvas file/page/
// assignment URL open, walks the DOM to find the file ID, calls
// Canvas's authenticated `public_url` API to mint a downloadable URL,
// and returns it for downstream PDF processing.

import type { ContentFetchErrorCategory } from './errors.ts'
import {
  ContentFetchError,
  networkError,
  notFoundError,
  parsingError,
  validationError,
} from './errors.ts'
import { CONTENT_FETCH_FLAGS } from './feature-flags.ts'
import type { ContentFetcher } from './types.ts'
import { sessionFetch } from './session-fetch.ts'
import { execInTab, parseTabWebContentsId } from './webcontents-exec.ts'

type PageCanvasResult =
  | {
      ok: true
      fileId?: string | null
      hasOverlay: boolean
    }
  | {
      ok: false
      category: ContentFetchErrorCategory
      message: string
      isBenign?: boolean
    }

type CanvasPublicUrlResponse = {
  public_url?: string
  url?: string
}

const METHOD = 'canvas-public-url'

const CANVAS_FILE_ID_SCRIPT = `
(() => {
  try {
    const fileIdFrom = (value) => {
      if (!value) return null;
      const match = String(value).match(/\\/files\\/(\\d+)/);
      return match?.[1] || null;
    };
    const query = new URLSearchParams(location.search);
    const pathMatch = location.pathname.match(/\\/files\\/(\\d+)/);
    const previewId = query.get('preview');
    const downloadHref = document.querySelector('a.ef-file-preview-header-download')?.getAttribute('href');
    const iframeSrc = document.querySelector('iframe.ef-file-preview-frame')?.getAttribute('src');
    const fileId =
      pathMatch?.[1] ||
      (previewId && /^\\d+$/.test(previewId) ? previewId : null) ||
      fileIdFrom(downloadHref) ||
      fileIdFrom(iframeSrc);
    return JSON.stringify({
      ok: true,
      fileId,
      hasOverlay: Boolean(document.querySelector('.ef-file-preview-overlay')),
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

function isCanvasUrl(url: URL): boolean {
  return url.hostname === 'instructure.com' || url.hostname.endsWith('.instructure.com')
}

function hasCanvasPdfPath(url: URL): boolean {
  return ['/files/', '/pages/', '/assignments/'].some((part) => url.pathname.includes(part))
}

function parsePageResult(raw: string): PageCanvasResult {
  try {
    return JSON.parse(raw) as PageCanvasResult
  } catch {
    return {
      ok: false,
      category: 'PARSING',
      message: 'Failed to parse Canvas extraction result',
      isBenign: true,
    }
  }
}

function errorFromPageResult(result: Extract<PageCanvasResult, { ok: false }>): ContentFetchError {
  const opts = {
    integrationName: canvasLmsFetcher.name,
    method: METHOD,
    isBenign: result.isBenign,
  }
  if (result.category === 'VALIDATION') return validationError(result.message, opts)
  if (result.category === 'NOT_FOUND') return notFoundError(result.message, opts)
  if (result.category === 'PARSING') return parsingError(result.message, opts)
  if (result.category === 'NETWORK') return networkError(result.message, opts)
  return new ContentFetchError(result.category, result.message, opts)
}

function parsePublicUrl(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as CanvasPublicUrlResponse
    return parsed.public_url || parsed.url || null
  } catch {
    return null
  }
}

export const canvasLmsFetcher: ContentFetcher = {
  name: 'canvas-lms',
  version: '1',
  match(url, descriptor) {
    return isCanvasUrl(url) && hasCanvasPdfPath(url) && Boolean(descriptor.tabId)
  },
  async fetch(ctx) {
    if (!CONTENT_FETCH_FLAGS.CANVAS_PDF) {
      return {
        ok: false,
        error: validationError('Canvas PDF integration disabled', {
          integrationName: canvasLmsFetcher.name,
          method: METHOD,
          isBenign: true,
        }),
      }
    }

    const tabId = parseTabWebContentsId(ctx.descriptor.tabId)
    if (tabId === undefined) {
      return {
        ok: false,
        error: validationError('No tab id was provided for Canvas extraction', {
          integrationName: canvasLmsFetcher.name,
          method: METHOD,
          isBenign: true,
        }),
      }
    }

    const raw = await execInTab<string>(tabId, CANVAS_FILE_ID_SCRIPT, ctx.signal)
    const pageResult = parsePageResult(raw)
    if (!pageResult.ok) {
      return { ok: false, error: errorFromPageResult(pageResult) }
    }
    if (!pageResult.fileId) {
      if (!pageResult.hasOverlay) {
        return {
          ok: false,
          error: notFoundError('PDF overlay not found', {
            integrationName: canvasLmsFetcher.name,
            method: METHOD,
            isBenign: true,
          }),
        }
      }
      return {
        ok: false,
        error: parsingError('Could not extract file ID from overlay', {
          integrationName: canvasLmsFetcher.name,
          method: METHOD,
          isBenign: true,
        }),
      }
    }

    const publicUrlEndpoint = `${ctx.url.origin}/api/v1/files/${encodeURIComponent(pageResult.fileId)}/public_url`
    const publicUrlResponse = await sessionFetch(
      ctx.session,
      publicUrlEndpoint,
      { credentials: 'include', signal: ctx.signal },
      ctx.options,
    )
    if (publicUrlResponse.status < 200 || publicUrlResponse.status >= 300) {
      return {
        ok: false,
        error: networkError('Failed to get public URL', {
          integrationName: canvasLmsFetcher.name,
          method: METHOD,
        }),
      }
    }

    const publicUrl = parsePublicUrl(publicUrlResponse.body.toString('utf8'))
    if (!publicUrl) {
      return {
        ok: false,
        error: notFoundError('No public URL returned from API', {
          integrationName: canvasLmsFetcher.name,
          method: METHOD,
          isBenign: true,
        }),
      }
    }

    const headResponse = await sessionFetch(
      ctx.session,
      publicUrl,
      { credentials: 'include', method: 'HEAD', signal: ctx.signal },
      ctx.options,
    )
    if (headResponse.status < 200 || headResponse.status >= 300) {
      return {
        ok: false,
        error: networkError('Failed HEAD on public URL', {
          integrationName: canvasLmsFetcher.name,
          method: METHOD,
        }),
      }
    }

    const contentType = headResponse.headers['content-type'] ?? ''
    if (!contentType.toLowerCase().includes('application/pdf')) {
      return {
        ok: false,
        error: validationError('File is not a PDF', {
          integrationName: canvasLmsFetcher.name,
          method: METHOD,
          isBenign: true,
        }),
      }
    }

    return {
      ok: true,
      content: {
        // TODO: Download and parse the PDF body in a later content-fetch turn.
        markdown: `# Canvas File\n\n${publicUrl}`,
        raw: publicUrl,
        mediaType: 'application/pdf',
      },
      method: METHOD,
    }
  },
}
