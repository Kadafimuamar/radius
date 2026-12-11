import { existsSync } from 'fs'
import { join } from 'path'

import { app, BrowserWindow, nativeImage, nativeTheme, screen, type NativeImage } from 'electron'

import { findHostBrowserShellWindow } from '@main/lib/browser-shell-windows'
import type { BrowserShellUpdateState } from '@shared/updates/contracts'

const UPDATE_PROGRESS_WINDOW_WIDTH = 420
const UPDATE_PROGRESS_WINDOW_HEIGHT = 132

let progressWindow: BrowserWindow | null = null
let progressWindowReady = false
let pendingState: BrowserShellUpdateState | null = null

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function isUsableProgressWindowParent(
  candidateWindow: BrowserWindow | null | undefined,
): candidateWindow is BrowserWindow {
  return Boolean(
    candidateWindow &&
    candidateWindow !== progressWindow &&
    !candidateWindow.isDestroyed() &&
    candidateWindow.isVisible()
  )
}

function getProgressWindowParent(): BrowserWindow | undefined {
  const browserShellWindow = findHostBrowserShellWindow()
  if (isUsableProgressWindowParent(browserShellWindow)) {
    return browserShellWindow
  }

  return BrowserWindow.getAllWindows().find((candidate) => {
    return isUsableProgressWindowParent(candidate)
  })
}

function getProgressWindowBounds(
  parent: BrowserWindow | undefined = getProgressWindowParent(),
): { x: number; y: number; width: number; height: number } {
  const parentBounds = isUsableProgressWindowParent(parent) ? parent.getBounds() : undefined
  const display = parentBounds
    ? screen.getDisplayMatching(parentBounds)
    : screen.getPrimaryDisplay()
  const workArea = display.workArea
  const baseX = parentBounds
    ? parentBounds.x + Math.round((parentBounds.width - UPDATE_PROGRESS_WINDOW_WIDTH) / 2)
    : workArea.x + Math.round((workArea.width - UPDATE_PROGRESS_WINDOW_WIDTH) / 2)
  const baseY = parentBounds
    ? parentBounds.y + Math.round(Math.min(140, parentBounds.height * 0.24))
    : workArea.y + Math.round((workArea.height - UPDATE_PROGRESS_WINDOW_HEIGHT) / 2)

  return {
    x: clamp(baseX, workArea.x + 12, workArea.x + workArea.width - UPDATE_PROGRESS_WINDOW_WIDTH - 12),
    y: clamp(baseY, workArea.y + 12, workArea.y + workArea.height - UPDATE_PROGRESS_WINDOW_HEIGHT - 12),
    width: UPDATE_PROGRESS_WINDOW_WIDTH,
    height: UPDATE_PROGRESS_WINDOW_HEIGHT,
  }
}

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

function getRadiusAppIconImage(): NativeImage | null {
  const resourcesPath = typeof process.resourcesPath === 'string' ? process.resourcesPath : ''
  const appPath = typeof app?.getAppPath === 'function' ? app.getAppPath() : process.cwd()
  const candidates = [
    join(resourcesPath, 'icons/radius-prod.png'),
    join(resourcesPath, 'radius-prod.png'),
    join(appPath, 'resources/build/icons/radius-prod.png'),
    join(appPath, 'resources/build/icons/radius-prod.icns'),
    join(appPath, 'src/renderer/assets/brand/app-icon.png'),
    join(appPath, '../packages/brand/src/assets/icons/app-icon.png'),
    join(resourcesPath, 'radius-prod.icns'),
    join(resourcesPath, 'Radius.icns'),
    join(resourcesPath, 'icon.icns'),
  ]

  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue
    const image = nativeImage.createFromPath(candidate)
    if (!image.isEmpty()) {
      return image
    }
  }

  return null
}

function getRadiusAppIconDataUrl(): string {
  return getRadiusAppIconImage()?.resize({ width: 128, height: 128, quality: 'best' }).toDataURL() ?? ''
}

function statusTitle(state: BrowserShellUpdateState): string {
  if (state.status === 'installing') return 'Installing update...'
  return 'Downloading update...'
}

function statusDetail(state: BrowserShellUpdateState): string {
  if (state.status === 'installing') return 'Radius will restart when the update is ready.'
  if (state.version) return `Version ${state.version}`
  return 'Getting the latest Radius build.'
}

function toWindowPayload(state: BrowserShellUpdateState) {
  const progress = typeof state.progress === 'number'
    ? Math.max(0, Math.min(100, state.progress))
    : null
  return {
    title: statusTitle(state),
    detail: statusDetail(state),
    progress,
    percent: progress === null ? '' : `${Math.round(progress)}%`,
    indeterminate: progress === null || state.status === 'installing',
    dark: nativeTheme.shouldUseDarkColors,
  }
}

function updateWindowState(state: BrowserShellUpdateState): void {
  pendingState = state
  if (!progressWindow || progressWindow.isDestroyed() || !progressWindowReady) return

  const payload = escapeScriptJson(toWindowPayload(state))
  void progressWindow.webContents.executeJavaScript(`window.__setRadiusUpdateProgress(${payload})`, true)
    .catch((error) => {
      console.warn('[updates] Failed to update progress window:', error)
    })
}

function createProgressWindow(parent: BrowserWindow): BrowserWindow {
  const icon = getRadiusAppIconImage()
  const window = new BrowserWindow({
    ...getProgressWindowBounds(parent),
    parent,
    modal: false,
    show: false,
    frame: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#242428' : '#f5f5f7',
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: true,
    skipTaskbar: true,
    title: 'Radius Updater',
    hasShadow: true,
    ...(icon ? { icon } : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  progressWindow = window
  progressWindowReady = false
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.once('closed', () => {
    if (progressWindow === window) {
      progressWindow = null
      progressWindowReady = false
    }
  })
  window.webContents.once('did-finish-load', () => {
    if (progressWindow !== window || window.isDestroyed()) return
    progressWindowReady = true
    if (pendingState) updateWindowState(pendingState)
    window.showInactive()
  })
  void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(updateProgressWindowHtml())}`)
    .catch((error) => {
      console.warn('[updates] Failed to load progress window:', error)
    })
  return window
}

function closeProgressWindow(options: { preservePendingState?: boolean } = {}): void {
  if (!options.preservePendingState) {
    pendingState = null
  }
  progressWindowReady = false
  if (!progressWindow || progressWindow.isDestroyed()) {
    progressWindow = null
    return
  }
  progressWindow.close()
  progressWindow = null
}

export function syncUpdateProgressWindow(
  state: BrowserShellUpdateState,
  options: { showProgress: boolean } = { showProgress: false },
): void {
  const shouldShow = options.showProgress && (state.status === 'downloading' || state.status === 'installing')
  if (!shouldShow) {
    closeProgressWindow()
    return
  }

  const parent = getProgressWindowParent()
  if (!parent) {
    pendingState = state
    closeProgressWindow({ preservePendingState: true })
    return
  }

  if (!progressWindow || progressWindow.isDestroyed()) {
    createProgressWindow(parent)
  } else {
    const currentParent = progressWindow.getParentWindow()
    if (currentParent !== parent) {
      progressWindow.setParentWindow(parent)
    }
    // Only choose a computed position when creating the window. Re-applying
    // bounds on every progress tick snaps the status window back after the
    // user drags it somewhere else.
    if (!progressWindow.isVisible()) progressWindow.showInactive()
  }
  updateWindowState(state)
}

function updateProgressWindowHtml(): string {
  const iconDataUrl = getRadiusAppIconDataUrl()
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:"
    >
    <style>
      :root {
        color-scheme: light dark;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Arial, sans-serif;
        letter-spacing: 0;
        --system-blue: #0a84ff;
        --panel-bg: rgba(248, 249, 253, 0.92);
        --panel-border: rgba(0, 0, 0, 0.16);
        --separator: rgba(60, 60, 67, 0.16);
        --text-primary: #17171f;
        --text-secondary: rgba(60, 60, 67, 0.72);
        --track: rgba(10, 132, 255, 0.14);
      }

      html,
      body {
        width: 100%;
        height: 100%;
        margin: 0;
        overflow: hidden;
      }

      body {
        display: grid;
        place-items: stretch;
        background: var(--panel-bg);
        color: var(--text-primary);
        user-select: none;
      }

      body.dark {
        --panel-bg: rgba(38, 38, 46, 0.92);
        --panel-border: rgba(255, 255, 255, 0.14);
        --separator: rgba(255, 255, 255, 0.11);
        --text-primary: #f6f6f8;
        --text-secondary: rgba(235, 235, 245, 0.68);
        --track: rgba(10, 132, 255, 0.26);
      }

      .content {
        display: grid;
        grid-template-columns: 46px 1fr;
        column-gap: 10px;
        box-sizing: border-box;
        height: 100vh;
        padding: 14px 20px 13px 18px;
      }

      .app-icon {
        width: 42px;
        height: 42px;
        align-self: start;
        border-radius: 10px;
        filter: drop-shadow(0 3px 7px rgba(0, 0, 0, 0.12));
      }

      .main {
        min-width: 0;
        padding-top: 1px;
      }

      .headline {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 16px;
        min-width: 0;
      }

      .status {
        overflow: hidden;
        color: inherit;
        font-size: 14px;
        font-weight: 700;
        line-height: 1.18;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .percent {
        flex: 0 0 auto;
        color: var(--text-secondary);
        font-size: 12px;
        font-weight: 700;
        line-height: 1;
      }

      .track {
        position: relative;
        height: 5px;
        margin-top: 8px;
        overflow: hidden;
        border-radius: 999px;
        background: var(--track);
      }

      .bar {
        position: absolute;
        inset: 0 auto 0 0;
        width: 0%;
        border-radius: inherit;
        background: var(--system-blue);
        box-shadow: 0 0 12px rgba(10, 132, 255, 0.36);
        transition: width 180ms ease;
      }

      .track[data-indeterminate="true"] .bar {
        animation: indeterminate 1.15s ease-in-out infinite;
      }

      .detail {
        margin-top: 8px;
        overflow: hidden;
        color: var(--text-secondary);
        font-size: 11px;
        font-weight: 600;
        line-height: 1.2;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      @keyframes indeterminate {
        0% {
          left: -42%;
          width: 34%;
        }

        50% {
          width: 52%;
        }

        100% {
          left: 108%;
          width: 34%;
        }
      }
    </style>
  </head>
  <body>
    <section class="content" aria-live="polite">
      <img class="app-icon" src="${iconDataUrl}" alt="" aria-hidden="true">
      <div class="main">
        <div class="headline">
          <div class="status" id="status">Downloading update...</div>
          <div class="percent" id="percent"></div>
        </div>
        <div class="track" id="track">
          <div class="bar" id="bar"></div>
        </div>
        <div class="detail" id="detail">Getting the latest Radius build.</div>
      </div>
    </section>
    <script>
      const statusEl = document.getElementById('status')
      const percentEl = document.getElementById('percent')
      const detailEl = document.getElementById('detail')
      const trackEl = document.getElementById('track')
      const barEl = document.getElementById('bar')

      window.__setRadiusUpdateProgress = (payload) => {
        document.body.classList.toggle('dark', payload.dark)
        statusEl.textContent = payload.title
        percentEl.textContent = payload.percent
        detailEl.textContent = payload.detail
        trackEl.dataset.indeterminate = payload.indeterminate ? 'true' : 'false'
        if (!payload.indeterminate && typeof payload.progress === 'number') {
          barEl.style.width = payload.progress + '%'
        }
      }
    </script>
  </body>
</html>`
}
