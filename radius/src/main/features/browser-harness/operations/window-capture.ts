import { BrowserWindow, nativeImage } from 'electron'

import type { RadiusAgentHostBrowserHarnessContext } from '@shared/agent-runtime/agent-host-contracts'
import { getNativeBrowserShellCursorPresentation } from '@main/features/native-shell/native-browser-shell'

import { browserSessions } from '../session/index.ts'
import { captureNativeWindow } from '../window-capture/native-window-capture-bridge.ts'

import { BROWSER_SCREENSHOT_TIMEOUT_MS } from './browser-harness-constants.ts'
import { normalizeBrowserHarnessTab } from './browser-harness-observation.ts'
import { withTimeout } from './browser-harness-utils.ts'
import { inspectScreenshotPixels } from './screenshot-evidence.ts'
import { parseWindowCaptureInput } from './window-capture-input.ts'

/**
 * Backing implementation for `browser_window_capture`: a frame of the whole
 * browser window that owns the session's active page, native tab strip
 * included. It exists for eval evidence (rubrics that ask which tabs are open)
 * and is not an agent tool: it is refused outside harness runs, and the result
 * never enters the agent's transcript.
 *
 * The result has the same `image` / `screenshot` shape as `browser_screenshot`
 * so the harness stores it with the same writer.
 */
export async function windowCapture(
  context: RadiusAgentHostBrowserHarnessContext | undefined,
  input: unknown,
): Promise<Record<string, unknown>> {
  if (process.env.INSPECTOR_AGENT_HARNESS !== '1') {
    throw new Error('browser_window_capture is available only in eval harness runs')
  }
  const { maxPixelWidth } = parseWindowCaptureInput(input)
  const { page } = await browserSessions.for(context).ensureActivePageWithInfo(context, { allowCreate: false, readOnly: true })
  const wc = page.wc
  // A page tab lives in the native shell's window; older shells own the page's
  // WebContents directly.
  const window = getNativeBrowserShellCursorPresentation(wc.id)?.window ?? BrowserWindow.fromWebContents(wc)
  if (!window || window.isDestroyed()) throw new Error('The active page has no browser window to capture')

  const capture = await withTimeout(
    captureNativeWindow(window.getNativeWindowHandle(), maxPixelWidth),
    BROWSER_SCREENSHOT_TIMEOUT_MS,
    'browser_window_capture',
  )
  const screenshot = {
    scope: 'window',
    width: capture.width,
    height: capture.height,
    deviceScaleFactor: capture.pointWidth > 0 ? capture.width / capture.pointWidth : 1,
    mimeType: 'image/png',
    dataBytes: capture.png.byteLength,
    captureMethod: capture.method,
    // A uniform frame means the window server had nothing composited for this
    // window (another Space, display asleep). Flag it; never present it as
    // evidence of a blank page.
    evidence: inspectScreenshotPixels(nativeImage.createFromBuffer(capture.png).toBitmap()),
  }
  return {
    ok: true,
    tab: normalizeBrowserHarnessTab(context, wc),
    window: { id: window.id, pointWidth: capture.pointWidth, pointHeight: capture.pointHeight },
    screenshot,
    image: { mimeType: 'image/png', data: capture.png.toString('base64') },
  }
}
