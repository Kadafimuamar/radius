
export const CONTENTVIEW_HTML_FULLSCREEN_CHANGE_EVENT =
  'browser-shell:contentview-html-fullscreen-change'

export interface ContentViewHtmlFullscreenChangeDetail {
  webContentsId: number
  fullscreen: boolean
  source?: string
}

function normalizeWebContentsId(value: unknown): number | null {
  const webContentsId = Number(value)
  return Number.isInteger(webContentsId) && webContentsId > 0 ? webContentsId : null
}

export function parseContentViewHtmlFullscreenChangeDetail(
  value: unknown,
): ContentViewHtmlFullscreenChangeDetail | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const webContentsId = normalizeWebContentsId(record.webContentsId)
  if (webContentsId === null || typeof record.fullscreen !== 'boolean') return null
  return {
    webContentsId,
    fullscreen: record.fullscreen,
    source: typeof record.source === 'string' ? record.source : undefined,
  }
}

export function dispatchContentViewHtmlFullscreenChange(
  detail: ContentViewHtmlFullscreenChangeDetail,
): void {
  window.dispatchEvent(
    new CustomEvent<ContentViewHtmlFullscreenChangeDetail>(
      CONTENTVIEW_HTML_FULLSCREEN_CHANGE_EVENT,
      { detail },
    ),
  )
}

export function requestContentViewHtmlFullscreenSync({
  webContentsId,
  fullscreen,
  source,
}: ContentViewHtmlFullscreenChangeDetail): Promise<boolean> {
  const normalizedWebContentsId = normalizeWebContentsId(webContentsId)
  if (normalizedWebContentsId === null) {
    return Promise.resolve(false)
  }

  const detail: ContentViewHtmlFullscreenChangeDetail = {
    webContentsId: normalizedWebContentsId,
    fullscreen,
    source,
  }

  dispatchContentViewHtmlFullscreenChange(detail)
  return Promise.resolve(true)
}
