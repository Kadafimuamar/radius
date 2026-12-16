import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

const root = join(import.meta.dirname, '../..')

function readSource(relativePath) {
  return readFileSync(join(root, relativePath), 'utf8')
}

test('content tabs enable the Chromium PDF viewer plugin', () => {
  const tabManagerSource = readSource('src/renderer/features/tabs/runtime/content-web-preferences.ts')
  const windowOptionsSource = readSource('src/main/windows/browser-window-options.ts')

  assert.match(
    tabManagerSource,
    /RADIUS_CONTENT_WEB_PREFERENCES\s*=\s*['"][^'"]*plugins=yes/,
    'Radius content tabs should enable plugins so PDF navigations render inline instead of downloading',
  )
  assert.match(
    windowOptionsSource,
    /browserTabSessionOptions[\s\S]*webPreferences:\s*['"][^'"]*plugins=yes/,
    'restored Radius browser tabs should enable plugins so PDF navigations render inline instead of downloading',
  )
})

test('fresh and restored tabs inherit Blink features from the shared renderer command line', () => {
  const main = readSource('src/main/index.ts')
  assert.match(main, /RADIUS_ENABLED_BLINK_FEATURES = \['WebBluetooth', 'AIPromptAPI'\]/)
  assert.match(main, /appendUniqueCommaSeparatedSwitch\('enable-blink-features', RADIUS_ENABLED_BLINK_FEATURES\)/)
  for (const source of [
    main,
    readSource('src/main/windows/browser-window-options.ts'),
    readSource('src/renderer/features/tabs/runtime/content-web-preferences.ts'),
  ]) {
    assert.doesNotMatch(source, /enableBlinkFeatures=/)
  }
})

test('restored content tabs retain the Radius shortcut preload', () => {
  const windowOptionsSource = readSource('src/main/windows/browser-window-options.ts')
  const createWindowSource = readSource('src/main/windows/create-browser-window.ts')

  assert.match(
    windowOptionsSource,
    /browserTabSessionOptions[\s\S]*preloadPath:\s*contentPreloadPath/,
    'restored Radius browser tabs should use the dedicated content preload',
  )
  assert.match(
    createWindowSource,
    /buildBrowserWindowOptions\([\s\S]*contentview-keybindings\.js/,
    'window creation should pass the shortcut preload into native tab restore',
  )
})
