import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

const repoRoot = resolve(import.meta.dirname, '../..')

function source(path: string): string {
  return readFileSync(resolve(repoRoot, path), 'utf8')
}

test('contentview HTML fullscreen is reflected from authoritative WebContents events', () => {
  const tabManagerSource = source('src/renderer/features/tabs/runtime/tab-manager.ts')
  const fullscreenEventsSource = source('src/renderer/features/contentview/lib/html-fullscreen-events.ts')
  const controllerSource = source(
    'src/renderer/features/contentview/runtime/renderer-content-fullscreen-controller.ts',
  )
  const viewportSource = source(
    'src/renderer/features/contentview/components/content-viewport.tsx',
  )
  const preloadSource = source('src/preload/lib/browser-shell.ts')
  const mainSource = source('src/main/index.ts')

  assert.match(tabManagerSource, /wc\.addEventListener\('enter-html-full-screen', onEnterHtmlFullScreen\)/)
  assert.match(tabManagerSource, /wc\.addEventListener\('leave-html-full-screen', onLeaveHtmlFullScreen\)/)
  assert.match(tabManagerSource, /requestContentViewHtmlFullscreenSync\(\{\s*webContentsId: wc\.id,/s)
  const destroyedStart = tabManagerSource.indexOf('const onDestroyed = () => {')
  const nextHandler = tabManagerSource.indexOf('\n    const on', destroyedStart + 10)
  assert.ok(destroyedStart >= 0 && nextHandler > destroyedStart)
  const destroyedHandler = tabManagerSource.slice(destroyedStart, nextHandler)
  assert.match(destroyedHandler, /requestContentViewHtmlFullscreen\(false\)/)
  assert.match(destroyedHandler, /replacement && replacement !== wc && !replacement\.isDestroyed/)
  assert.match(fullscreenEventsSource, /dispatchContentViewHtmlFullscreenChange\(detail\)/)
  assert.match(controllerSource, /host\.onChange\(this\.handleChange\)/)
  assert.doesNotMatch(viewportSource, /'fullscreen-changed'/)
  assert.doesNotMatch(viewportSource, /'enter-html-full-screen'/)
  assert.doesNotMatch(viewportSource, /'leave-html-full-screen'/)

  assert.doesNotMatch(preloadSource, /WINDOW_CONTROLS_SET_CONTENTVIEW_HTML_FULLSCREEN_CHANNEL/)
  assert.doesNotMatch(preloadSource, /setContentViewHtmlFullscreen/)

  assert.doesNotMatch(mainSource, /WINDOW_CONTROLS_SET_CONTENTVIEW_HTML_FULLSCREEN_CHANNEL/)
  assert.doesNotMatch(mainSource, /setContentViewHtmlFullscreen/)
})

test('contentview HTML fullscreen clears outside React when the owner leaves the visible tab set', () => {
  const controllerSource = source(
    'src/renderer/features/contentview/runtime/renderer-content-fullscreen-controller.ts',
  )
  const sessionSource = source('src/renderer/features/shell/hooks/use-browser-shell-frame-session.ts')

  assert.match(controllerSource, /visibleWebContentsIds\(this\.source\)/)
  assert.match(
    controllerSource,
    /if \(!visibleIds \|\| visibleIds\.has\(this\.webContentsId\)\) return\s+this\.setWebContentsId\(null\)/,
  )
  assert.match(sessionSource, /React\.useSyncExternalStore\(/)
  assert.doesNotMatch(sessionSource, /setHtmlFullscreenWebContentsId/)
})

test('nested split fullscreen collapses every non-owner branch', () => {
  const styles = source('src/renderer/shared/styles/browser-shell.css')

  assert.match(
    styles,
    /browser-split-child:not\(:has\(\.browser-split-cell\[data-html-fullscreen='true'\]\)\)[\s\S]*display:\s*none\s*!important/,
  )
  assert.match(
    styles,
    /browser-split-child:has\(\.browser-split-cell\[data-html-fullscreen='true'\]\)[\s\S]*flex:\s*1 1 100%\s*!important/,
  )
})
