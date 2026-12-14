// Run JavaScript inside a tab's renderer and get its serialized result
// back. Mirrors electron-dev's `webcontents-exec.ts`.
//
// Radius's tab system uses string IDs (e.g. "tab:42"). `parseTabWebContentsId()`
// strips the prefix and parses to the numeric Electron WebContents id this
// function expects.
//
// Tests can stub the executor entirely via `setExecInTabForTesting`
// without spinning up a real Electron WebContents.

import type { WebContents } from 'electron'

import { ContentFetchError, notFoundError, timeoutError } from './errors.ts'

export type ExecInTabFunction = <T>(
  tabId: number,
  code: string,
  signal?: AbortSignal,
) => Promise<T>

export function parseTabWebContentsId(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const parsed = Number.parseInt(raw.trim().replace(/^tab:/, ''), 10)
  return Number.isFinite(parsed) ? parsed : undefined
}

let execInTabOverride: ExecInTabFunction | null = null

export function setExecInTabForTesting(override: ExecInTabFunction | null): void {
  execInTabOverride = override
}

function getElectronWebContents(): { fromId(id: number): WebContents | null } {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const electron = require('electron') as {
    webContents?: { fromId(id: number): WebContents | null }
  }
  if (!electron.webContents) {
    throw notFoundError('Electron webContents API is unavailable', {
      isBenign: true,
      method: 'webcontents-exec',
    })
  }
  return electron.webContents
}

export async function withTabContents<T>(
  tabId: number | undefined,
  run: (wc: WebContents) => Promise<T>,
): Promise<T> {
  if (typeof tabId !== 'number' || !Number.isFinite(tabId)) {
    throw notFoundError('No tab id was provided for content extraction', {
      isBenign: true,
      method: 'webcontents-exec',
    })
  }

  const wc = getElectronWebContents().fromId(tabId)
  if (!wc || wc.isDestroyed()) {
    throw notFoundError(`No WebContents found for tab ${tabId}`, {
      isBenign: true,
      method: 'webcontents-exec',
    })
  }

  return run(wc)
}

export async function execInTab<T>(
  tabId: number,
  code: string,
  signal?: AbortSignal,
): Promise<T> {
  if (execInTabOverride) {
    return execInTabOverride<T>(tabId, code, signal)
  }

  if (signal?.aborted) {
    throw timeoutError(`Tab ${tabId} content extraction was aborted`, {
      isBenign: true,
      method: 'webcontents-exec',
    })
  }

  try {
    return await withTabContents(tabId, async (wc) => {
      const execution = wc.executeJavaScript(code, false) as Promise<T>

      // Always apply a hard internal timeout, even if no external
      // signal was passed. Electron's executeJavaScript queues script
      // execution behind any pending navigation in the renderer; pages
      // stuck loading (e.g. anti-bot challenge redirect chains) will
      // never settle the executeJavaScript promise. We must guarantee
      // the function eventually returns so the adapter's
      // fallback-to-generic path can run.
      const HARD_INTERNAL_TIMEOUT_MS = 8000
      let internalTimer: NodeJS.Timeout | null = null
      const internalTimeoutPromise = new Promise<T>((_resolve, reject) => {
        internalTimer = setTimeout(() => {
          reject(
            timeoutError(
              `Tab ${tabId} executeJavaScript did not settle within ${HARD_INTERNAL_TIMEOUT_MS}ms (renderer likely busy with pending navigation)`,
              { isBenign: true, method: 'webcontents-exec' },
            ),
          )
        }, HARD_INTERNAL_TIMEOUT_MS)
      })
      const settledExecution = execution.finally(() => {
        if (internalTimer) clearTimeout(internalTimer)
      })

      const racers: Promise<T>[] = [settledExecution, internalTimeoutPromise]
      if (signal) {
        racers.push(
          new Promise<T>((_resolve, reject) => {
            if (signal.aborted) {
              reject(
                timeoutError(`Tab ${tabId} content extraction was aborted (already)`, {
                  isBenign: true,
                  method: 'webcontents-exec',
                }),
              )
              return
            }
            signal.addEventListener(
              'abort',
              () =>
                reject(
                  timeoutError(`Tab ${tabId} content extraction was aborted`, {
                    isBenign: true,
                    method: 'webcontents-exec',
                  }),
                ),
              { once: true },
            )
          }),
        )
      }

      return Promise.race(racers)
    })
  } catch (error) {
    if (error instanceof ContentFetchError) throw error
    throw new ContentFetchError('INTERNAL', `Tab ${tabId} script execution failed`, {
      cause: error,
      method: 'webcontents-exec',
    })
  }
}
