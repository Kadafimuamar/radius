import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

import { buildBrowserWindowOptions } from '../../src/main/windows/browser-window-options.ts'

const radiusRoot = resolve(import.meta.dirname, '../..')

function readRadiusSource(relativePath: string): string {
  return readFileSync(resolve(radiusRoot, relativePath), 'utf8')
}

test('Radius keeps Space projects out of the profile-wide persistent template model', () => {
  const windowOptions = readRadiusSource('src/main/windows/browser-window-options.ts')

  assert.match(windowOptions, /profilePersistentTabs\?: boolean/)
  assert.match(windowOptions, /!isPagePopup \? \{ profilePersistentTabs: false \} : \{\}/)
})

test('normal windows configure the persistent restore partition without an initial snapshot', () => {
  const options = buildBrowserWindowOptions(
    undefined,
    '/tmp/radius-host-preload.js',
    '/tmp/radius-content-preload.js',
    true,
    'top-of-window',
    [],
    null,
    'persist:radius-content',
  ) as Record<string, unknown>

  assert.equal(options['profilePersistentTabs'], false)
  assert.deepEqual(options['browserTabSessionOptions'], {
    allowPopups: true,
    allowChromeHistory: true,
    allowChromeSettings: true,
    allowChromeWebUI: true,
    preloadPath: '/tmp/radius-content-preload.js',
    webPreferences: 'plugins=yes',
    maxTabs: 1,
    partition: 'persist:radius-content',
  })
  assert.equal(options['browserTabSessionWindow'], undefined)

  const popupOptions = buildBrowserWindowOptions(
    undefined,
    '/tmp/radius-host-preload.js',
    '/tmp/radius-content-preload.js',
    true,
    'top-of-window',
    [],
    null,
    'persist:radius-content',
    'page-popup',
  ) as Record<string, unknown>

  assert.equal(popupOptions['profilePersistentTabs'], undefined)
  assert.deepEqual(popupOptions['browserTabSessionOptions'], {
    allowPopups: true,
    allowChromeHistory: true,
    allowChromeSettings: true,
    allowChromeWebUI: true,
    preloadPath: '/tmp/radius-content-preload.js',
    webPreferences: 'plugins=yes',
    maxTabs: 1,
    partition: 'persist:radius-content',
  })
})

test('Radius projects project identity and tab extras through native WebContents metadata', () => {
  const metadataSync = readRadiusSource('src/renderer/features/tabs/runtime/renderer-tab-metadata-sync-service.ts')
  const tabExtras = readRadiusSource('src/shared/tabs/tab-extras.ts')
  const adapter = readRadiusSource('src/renderer/features/tabs/state/tab-extras-store.ts')

  assert.match(adapter, /export \* from '@shared\/tabs\/tab-extras'/)
  assert.match(metadataSync, /resolveBrowserShellTabExtrasSync/)
  assert.match(metadataSync, /handle\.setMetadata\?\.\(metadata\)/)
  assert.match(tabExtras, /electronPersistentTab/)
  assert.match(tabExtras, /kind: 'project'/)
  assert.match(tabExtras, /kind: 'group'/)
  assert.match(tabExtras, /kind: pinned \? 'pinned' : 'none'/)
})

test('the deferred sidebar context exposes project attachment actions', () => {
  const tabsContext = readRadiusSource('src/renderer/features/tabs/context/tabs-context.tsx')
  const tabsContextState = readRadiusSource('src/renderer/features/tabs/context/tabs-context-state.ts')

  assert.match(
    tabsContextState,
    /type TabsBarContextProps = Pick<[\s\S]*?\| 'attachProjectToBrowserTabAndGroup'/,
  )
  assert.match(
    tabsContext,
    /attachProjectToBrowserTabAndGroup: \(\.\.\.args\) =>[\s\S]*?currentActions\(\)\.attachProjectToBrowserTabAndGroup\(\.\.\.args\)/,
  )
})


test('a Space still restores its own saved project group without profile templates', () => {
  const metadata = { radius: { tabExtras: { projectPath: '/projects/own-space' } } }
  const options = buildBrowserWindowOptions(undefined, '/tmp/host.js', '/tmp/content.js', false,
    'sidebar', [], { version: 3, activeTabId: 'own-tab',
      tabs: [{ id: 'own-tab', url: 'https://example.com/own', groupId: 'own-project', metadata }],
      groups: [{ id: 'own-project', name: 'Own project', collapsed: false, createdAt: 1, tabIds: ['own-tab'] }],
    }, 'persist:shared-profile')
  assert(options.browserTabSessionWindow)
  assert(options.browserTabSessionOptions)
  assert.equal(options.profilePersistentTabs, false)
  assert.equal(options.browserTabSessionWindow.tabs.length, 1)
  assert.deepEqual(options.browserTabSessionWindow.tabs[0].metadata, metadata)
  assert.equal(options.browserTabSessionWindow.groups.length, 1)
  assert.equal(options.browserTabSessionOptions.partition, 'persist:shared-profile')
})
