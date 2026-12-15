import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import test from 'node:test'
import { buildChatPageUrl } from '../../src/shared/chat/chat-url'

import {
  RADIUS_CORE_EXTENSION_KIND,
  RADIUS_CORE_EXTENSION_ID,
  RADIUS_CORE_EXTENSION_NAME,
  RADIUS_CORE_EXTENSION_PUBLIC_KEY,
  RADIUS_CORE_SURFACES,
  RADIUS_CORE_SURFACE_PATHS,
  buildRadiusCoreExtensionSurfaceUrl,
  buildRadiusCoreSurfaceUrl,
  buildRadiusExtensionSurfaceUrl,
  createRadiusCoreSurfaceInstanceFromUrl,
  createRadiusCoreSurfaceManifest,
  isRadiusCoreSurfaceName,
  metadataWithRadiusCoreSurfaceInstance,
  parseRadiusCoreExtensionSurfaceUrl,
  parseRadiusCoreSurfaceUrl,
  parseRadiusExtensionSurfaceManifest,
  readRadiusCoreSurfaceInstanceFromMetadata,
} from '../../src/shared/radius-core-surfaces'
import {
  installRadiusCoreSurfaceHostApiBridge,
  setRadiusCoreSurfaceChatConversationScope,
} from '../../src/renderer/features/radius-core-surfaces/host-api-bridge'
import {
  isRadiusCoreHostApiPathAllowedForSurface,
} from '../../src/renderer/features/radius-core-surfaces/host-api-capabilities'
import {
  invokeRadiusCoreBrowserShellPath,
} from '../../src/renderer/features/radius-core-surfaces/host-api-dispatch'
import {
  RADIUS_CORE_API_EVENT_CHANNEL,
  RADIUS_CORE_API_REQUEST_CHANNEL,
  RADIUS_CORE_API_RESPONSE_CHANNEL,
  RADIUS_CORE_API_READY_CHANNEL,
  RADIUS_CORE_API_READY_REQUEST_CHANNEL,
  RADIUS_CORE_API_SUBSCRIBE_CHANNEL,
  RADIUS_CORE_API_UNSUBSCRIBE_CHANNEL,
} from '../../src/shared/radius-core-surfaces/api-bridge'
import {
  buildProjectGitDiffPageUrl,
  buildRadiusCoreFileViewerPageUrl,
  buildRadiusCoreProjectGitDiffPageUrl,
  buildRadiusCoreProjectSettingsPageUrl,
  buildRadiusCoreTerminalPopoutPageUrl,
  parseFileViewerPageUrl,
  parseLocalFileReferenceUrl,
  parseProjectGitDiffPageUrl,
  parseProjectSettingsPageUrl,
  parseTerminalPopoutPageUrl,
} from '../../src/shared/internal-pages/urls'
import { buildRadiusCoreChatPageUrl, parseChatPageUrl } from '../../src/shared/chat/chat-url'

const require = createRequire(import.meta.url)
const { chromeExtensionVersion } = require('../../scripts/lib/chrome-extension-version.cjs') as {
  chromeExtensionVersion: (version?: string) => string
}

const repoRoot = resolve(import.meta.dirname, '..', '..')
const buildScriptSource = readFileSync(
  resolve(repoRoot, 'scripts/build-radius-core-extension.cjs'),
  'utf8',
)
const webUiResourceBuildScriptSource = readFileSync(
  resolve(repoRoot, 'scripts/build-radius-webui-resources.cjs'),
  'utf8',
)
const webUiResourceDefineScriptSource = readFileSync(
  resolve(repoRoot, 'scripts/define-radius-webui-resource.cjs'),
  'utf8',
)
const radiusWebUiResourceLoaderSource = readFileSync(
  resolve(repoRoot, 'src/main/features/radius-webui-resource-bundles/loader.ts'),
  'utf8',
)
const mainSource = readFileSync(resolve(repoRoot, 'src/main/index.ts'), 'utf8')
const packageJsonSource = readFileSync(resolve(repoRoot, 'package.json'), 'utf8')
const builderConfigSource = readFileSync(resolve(repoRoot, 'electron-builder.yml'), 'utf8')
const browserCellContentSource = readFileSync(
  resolve(repoRoot, 'src/renderer/features/shell/components/browser-cell-content.tsx'),
  'utf8',
)
const browserShellStylesSource = readFileSync(
  resolve(repoRoot, 'src/renderer/shared/styles/browser-shell.css'),
  'utf8',
)
const radiusCoreHostApiBridgeSource = readFileSync(
  resolve(repoRoot, 'src/renderer/features/radius-core-surfaces/host-api-bridge.ts'),
  'utf8',
)
const radiusCoreHostApiCapabilitiesSource = readFileSync(
  resolve(repoRoot, 'src/renderer/features/radius-core-surfaces/host-api-capabilities.ts'),
  'utf8',
)
const radiusCoreHostApiDispatchSource = readFileSync(
  resolve(repoRoot, 'src/renderer/features/radius-core-surfaces/host-api-dispatch.ts'),
  'utf8',
)
const chatInternalPageBridgeSource = readFileSync(
  resolve(repoRoot, 'src/renderer/features/tabs/runtime/renderer-chat-internal-page-runtime.ts'),
  'utf8',
)
// Command-dispatch logic (incl. the chat conversation-scope push) lives in
// the chat-command bridge module the window runtime installs.
const chatCommandBridgeSource = readFileSync(
  resolve(repoRoot, 'src/renderer/features/tabs/hooks/chat-command-bridge.ts'),
  'utf8',
)
const radiusCoreSurfaceCapabilitiesSource = readFileSync(
  resolve(repoRoot, 'src/shared/radius-core-surfaces/capabilities.ts'),
  'utf8',
)
const radiusCoreSurfacesSource = readFileSync(
  resolve(repoRoot, 'src/shared/radius-core-surfaces/surfaces.json'),
  'utf8',
)
const radiusCoreSurfaceCapabilitiesConfigSource = readFileSync(
  resolve(repoRoot, 'src/shared/radius-core-surfaces/capabilities.json'),
  'utf8',
)
const radiusCoreThemeBootstrapSource = readFileSync(
  resolve(repoRoot, 'src/shared/radius-core-surfaces/bridge/theme-bootstrap.js'),
  'utf8',
)
const radiusCoreContentViewBridgeSource = readFileSync(
  resolve(repoRoot, 'src/shared/radius-core-surfaces/bridge/contentview-bridge.js'),
  'utf8',
)
const radiusCoreContentViewPreloadSource = readFileSync(
  resolve(repoRoot, 'src/shared/radius-core-surfaces/bridge/contentview-preload.js'),
  'utf8',
)

const CONTENT_VIEW_INTERNAL_PAGE_CHANNEL = '__electron_contentview_internal_page__'

type PostedMessage = {
  channel: string
  payload: unknown
}

type RadiusCoreSurfaceHostBridgeWebContents = Parameters<typeof installRadiusCoreSurfaceHostApiBridge>[0]

function waitForMicrotasks(): Promise<void> {
  return new Promise((resolveMicrotasks) => {
    setImmediate(resolveMicrotasks)
  })
}

function createFakeRadiusCoreWebContents(url: string, metadata?: unknown) {
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  const posted: PostedMessage[] = []
  let refreshCount = 0
  const wc = {
    id: 1,
    url,
    metadata,
    internalPages: {
      postMessage(channel: string, payload: unknown) {
        posted.push({ channel, payload })
      },
      refreshInfo: async () => {
        refreshCount += 1
      },
      whenReady: async () => undefined,
    },
    sendToInternalPage(channel: string, payload: unknown) {
      posted.push({ channel, payload })
    },
    addEventListener(type: string, listener: (event: unknown) => void) {
      const bucket = listeners.get(type) ?? new Set<(event: unknown) => void>()
      bucket.add(listener)
      listeners.set(type, bucket)
    },
    removeEventListener(type: string, listener: (event: unknown) => void) {
      listeners.get(type)?.delete(listener)
    },
    observeState() {
      return () => {}
    },
  }

  return {
    wc,
    posted,
    getRefreshCount: () => refreshCount,
    dispatchRaw(channel: string, args: unknown, page?: Record<string, unknown>) {
      for (const listener of listeners.get('ipc-message') ?? []) {
        listener({
          channel: CONTENT_VIEW_INTERNAL_PAGE_CHANNEL,
          args: [{ kind: 'message', channel, args, ...(page ? { page } : {}) }],
        })
      }
    },
  }
}

function radiusCoreBridgeWebContents(
  wc: ReturnType<typeof createFakeRadiusCoreWebContents>['wc'],
): RadiusCoreSurfaceHostBridgeWebContents {
  return wc as unknown as RadiusCoreSurfaceHostBridgeWebContents
}

function installFakeBrowserShell(value: unknown): () => void {
  const previousWindow = (globalThis as typeof globalThis & { window?: unknown }).window
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value,
  })
  return () => {
    if (previousWindow === undefined) {
      Reflect.deleteProperty(globalThis, 'window')
    } else {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: previousWindow,
      })
    }
  }
}

test('Radius core extension manifest declares stable identity and surface metadata', () => {
  const manifest = createRadiusCoreSurfaceManifest()

  assert.equal(RADIUS_CORE_EXTENSION_ID, 'ipfpagldkkhnhogkiickbhfhealnoimd')
  assert.equal(RADIUS_CORE_EXTENSION_NAME, 'Radius Core')
  assert.equal(RADIUS_CORE_EXTENSION_KIND, 'first-party-radius-core')
  assert.match(RADIUS_CORE_EXTENSION_PUBLIC_KEY, /^MIIBIjANBgkqh/)
  assert.deepEqual(
    Object.keys(RADIUS_CORE_SURFACE_PATHS).sort(),
    ['chat', 'dialog-playground', 'diffs', 'file-viewer-lab', 'files', 'newtab', 'project-settings', 'terminal'],
  )
  assert.deepEqual(
    RADIUS_CORE_SURFACES.map((surface) => surface.sourcePage),
    ['chat', 'newtab', 'terminal', 'diffs', 'files', 'file-viewer-lab', 'project-settings', 'dialog-playground'],
  )
  assert.equal(manifest.schemaVersion, 1)
  assert.deepEqual(manifest.permissions, ['radius.chat', 'radius.terminal', 'radius.diffs', 'radius.files', 'radius.workspace'])
  assert.deepEqual(manifest.surfaces.chat.requiredPermissions, ['radius.chat', 'radius.terminal', 'radius.workspace'])
  assert.deepEqual(manifest.surfaces.newtab.requiredPermissions, ['radius.chat', 'radius.terminal', 'radius.workspace'])
  assert.deepEqual(manifest.surfaces.terminal.requiredPermissions, ['radius.terminal', 'radius.workspace'])
  assert.deepEqual(manifest.surfaces.diffs.requiredPermissions, ['radius.diffs', 'radius.workspace'])
  assert.deepEqual(manifest.surfaces.files.requiredPermissions, ['radius.files', 'radius.workspace'])
  assert.deepEqual(manifest.surfaces['file-viewer-lab'].requiredPermissions, [])
  assert.deepEqual(manifest.surfaces['project-settings'].requiredPermissions, ['radius.workspace'])
  assert.deepEqual(manifest.surfaces['dialog-playground'].requiredPermissions, [])
  assert.equal(manifest.surfaces.chat.path, 'pages/chat/index.html')
  assert.equal(manifest.surfaces.newtab.path, 'pages/newtab/index.html')
  assert.equal(manifest.surfaces.terminal.path, 'pages/terminal/index.html')
  assert.equal(manifest.surfaces.diffs.path, 'pages/diffs/index.html')
  assert.equal(manifest.surfaces.files.path, 'pages/files/index.html')
  assert.equal(manifest.surfaces['file-viewer-lab'].path, 'pages/file-viewer-lab/index.html')
  assert.equal(manifest.surfaces['project-settings'].path, 'pages/project-settings/index.html')

  assert.match(buildScriptSource, /src',\s*'shared',\s*'radius-core-surfaces',\s*'surfaces\.json'/)
  assert.match(buildScriptSource, /RADIUS_CORE_EXTENSION_NAME = radiusCoreSurfacesConfig\.extension\.name/)
  assert.match(buildScriptSource, /capabilities\.json/)
  assert.match(buildScriptSource, /resolveCapabilityGroups/)
  assert.match(buildScriptSource, /key: RADIUS_CORE_EXTENSION_PUBLIC_KEY/)
  assert.match(buildScriptSource, /incognito: 'split'/)
  assert.match(buildScriptSource, /web_accessible_resources/)
  assert.match(buildScriptSource, /'pages\/\*\/assets\/\*'/)
  assert.match(buildScriptSource, /matches: \['<all_urls>'\]/)
  assert.match(buildScriptSource, /radiusCoreBridgeSourceDir/)
  assert.match(buildScriptSource, /radius-core-contentview-bridge\.js/)
  assert.match(buildScriptSource, /radius-core-theme-bootstrap\.js/)
  assert.match(buildScriptSource, /radius-core-contentview-preload\.js/)
  assert.match(buildScriptSource, /radius-core-surface-redirect\.js/)
  assert.match(buildScriptSource, /window\.location\.replace\(target\.toString\(\)\)/)
  assert.match(buildScriptSource, /target\.search = window\.location\.search/)
  assert.match(buildScriptSource, /target\.hash = window\.location\.hash/)
  assert.doesNotMatch(buildScriptSource, /cpSync/)
  assert.doesNotMatch(radiusCoreSurfacesSource, /"name": "downloads"/)
  assert.doesNotMatch(radiusCoreSurfacesSource, /"radius\.downloads"/)
})

test('Radius core extension converts prerelease app versions to valid Chrome versions', () => {
  assert.equal(chromeExtensionVersion('0.1.61-preview.202608180804'), '0.1.61')
  assert.equal(chromeExtensionVersion('0.1.64+release-kit.42'), '0.1.64')
  assert.equal(chromeExtensionVersion('1.2'), '1.2.0')
  assert.equal(chromeExtensionVersion('70000.2.3'), '65535.2.3')
  assert.equal(chromeExtensionVersion(), '0.0.1')
})

test('Radius Core surface bridge scripts live beside the surface manifest', () => {
  assert.match(radiusCoreThemeBootstrapSource, /radius:internal-page:appearance:v1/)
  assert.match(radiusCoreThemeBootstrapSource, /__radiusPersistInternalPageAppearance/)
  assert.match(radiusCoreContentViewBridgeSource, /electron-contentview-page-config/)
  assert.match(radiusCoreContentViewBridgeSource, /__electronContentViewPagePostMessage/)
  assert.match(radiusCoreContentViewBridgeSource, /channel === 'theme:changed'/)
  assert.match(radiusCoreContentViewBridgeSource, /channel === 'profiles:updated'/)
  assert.match(radiusCoreContentViewBridgeSource, /TO_HOST_ATTRIBUTE/)
  assert.match(radiusCoreContentViewPreloadSource, /webUtils\.getPathForFile/)
  assert.match(radiusCoreSurfaceCapabilitiesConfigSource, /"radius-api:request"/)
  assert.match(radiusCoreSurfaceCapabilitiesConfigSource, /"chatPage"/)
  assert.doesNotMatch(buildScriptSource, /const RADIUS_CORE_API_PAGE_CHANNELS = \[/)
  assert.doesNotMatch(buildScriptSource, /const CHAT_PAGE_CHANNELS = \[/)
  assert.match(radiusCoreContentViewPreloadSource, /RADIUS_CORE_EXTENSION_HOST = '__RADIUS_CORE_EXTENSION_ID__'/)
  assert.match(radiusCoreContentViewPreloadSource, /window\.location\.hostname !== RADIUS_CORE_EXTENSION_HOST/)
  assert.match(radiusCoreContentViewPreloadSource, /__electron_contentview_internal_page__/)
  assert.match(radiusCoreContentViewPreloadSource, /ipcRendererRef\.sendToHost\(CHANNEL, payload\)/)
})

test('Radius core extension is built after internal pages and unpacked for packaged runtime', () => {
  assert.match(packageJsonSource, /"build:radius-core-extension": "node \.\/scripts\/build-radius-core-extension\.cjs"/)
  assert.match(packageJsonSource, /"build:radius-webui-resources": "node \.\/scripts\/build-radius-webui-resources\.cjs"/)
  assert.match(packageJsonSource, /build:internal-pages && pnpm build:radius-webui-resources && pnpm build:radius-core-extension/)
  assert.match(builderConfigSource, /out\/radius-core-extension\/\*\*/)
  assert.match(builderConfigSource, /out\/radius-webui-resources\/\*\*/)
  assert.match(webUiResourceBuildScriptSource, /radiusWebUiSchemeConfig/)
  assert.match(webUiResourceBuildScriptSource, /RADIUS_WEBUI_SCHEME = radiusWebUiSchemeConfig\.scheme/)
  assert.match(radiusCoreSurfacesSource, /"name": "newtab"/)
  assert.match(radiusCoreSurfacesSource, /"patterns": \[\s*"\/chat"\s*\]/)
  assert.match(radiusCoreSurfacesSource, /"patterns": \[\s*"\/newtab",\s*"\/new-tab-page"\s*\]/)
  assert.match(radiusWebUiResourceLoaderSource, /session\.contentViewPages/)
  assert.match(radiusWebUiResourceLoaderSource, /registerResourceBundleManifest/)
})

test('Radius WebUI resource generator scaffolds native internal-page shells', () => {
  assert.match(packageJsonSource, /"define:radius-webui-resource": "node \.\/scripts\/define-radius-webui-resource\.cjs"/)
  assert.match(webUiResourceDefineScriptSource, /--create-page/)
  assert.match(webUiResourceDefineScriptSource, /--scaffold-page/)
  assert.match(webUiResourceDefineScriptSource, /function scaffoldInternalPage/)
  assert.match(webUiResourceDefineScriptSource, /installRadiusCoreSurfaceBrowserShellShim/)
  assert.match(webUiResourceDefineScriptSource, /registerInternalPageThemeBootstrap/)
  assert.match(webUiResourceDefineScriptSource, /pnpm build:internal-pages && pnpm check:radius-webui-resources/)
})

test('Radius core extension pages compile shared renderer surface utilities', () => {
  assert.match(browserShellStylesSource, /@source '\.\.\/\.\.\/\*\*\/\*\.\{ts,tsx\}'/)
  assert.match(browserShellStylesSource, /@source '\.\.\/\.\.\/\.\.\/\.\.\/\.\.\/packages\/chat-ui\/src\/\*\*\/\*\.\{ts,tsx\}'/)
})

test('startup loads Radius core before user extensions', () => {
  assert.match(mainSource, /await registerRadiusWebUiResourceBundlesForProfiles\(profileRegistry\.listProfiles\(\)\)/)
  assert.match(mainSource, /await loadRadiusCoreExtensionForProfiles\(profileRegistry\.listProfiles\(\)\)/)
  assert.match(
    mainSource,
    /await registerRadiusWebUiResourceBundlesForProfiles\(profileRegistry\.listProfiles\(\)\)[\s\S]*await loadRadiusCoreExtensionForProfiles\(profileRegistry\.listProfiles\(\)\)[\s\S]*await loadPersistedExtensionsForAllProfiles\(\)[\s\S]*await loadStartupExtensionsForProfiles/,
  )
  assert.match(
    mainSource,
    /await loadRadiusCoreExtensionForProfiles\(profileRegistry\.listProfiles\(\)\)[\s\S]*await loadPersistedExtensionsForAllProfiles\(\)[\s\S]*await loadStartupExtensionsForProfiles/,
  )
})

test('contentview preload path is passed as a filesystem path', () => {
  assert.match(mainSource, /function getContentViewKeybindingsPreloadPath\(\): string/)
  assert.match(mainSource, /return join\(__dirname, '\.\.\/preload\/contentview-keybindings\.js'\)/)
  assert.match(
    mainSource,
    /event\.returnValue = getContentViewKeybindingsPreloadPath\(\)/,
  )
  assert.doesNotMatch(mainSource, /pathToFileURL\(join\(__dirname, '\.\.\/preload\/contentview-keybindings\.js'\)\)/)
})

test('radius.json parser builds extension surface URLs with query and hash', () => {
  const manifest = parseRadiusExtensionSurfaceManifest({
    schemaVersion: 1,
    extension: { kind: 'first-party-radius-core' },
    surfaces: {
      chat: {
        path: '/pages/chat/index.html',
        title: 'Chat',
        placements: ['tab', 'split'],
        restore: 'restorable',
        requiredPermissions: ['radius.chat', 'radius.terminal', 'radius.workspace'],
      },
      terminal: {
        path: 'pages/terminal/index.html',
        title: 'Terminal',
        placements: ['tab', 'split', 'dock', 'popout'],
        restore: 'restorable',
        requiredPermissions: ['radius.terminal', 'radius.workspace'],
      },
      diffs: {
        path: 'pages/diffs/index.html',
        title: 'Diffs',
        placements: ['tab', 'dock'],
        restore: 'restorable',
        requiredPermissions: ['radius.diffs', 'radius.workspace'],
      },
      files: {
        path: 'pages/files/index.html',
        title: 'Files',
        placements: ['tab', 'dock'],
        restore: 'restorable',
        requiredPermissions: ['radius.files', 'radius.workspace'],
      },
    },
    permissions: ['radius.chat', 'radius.terminal', 'radius.diffs', 'radius.files', 'radius.workspace'],
  })

  assert.ok(manifest)
  assert.deepEqual(manifest.surfaces.chat.requiredPermissions, ['radius.chat', 'radius.terminal', 'radius.workspace'])
  assert.deepEqual(manifest.surfaces.chat.placements, ['tab', 'split'])
  assert.deepEqual(manifest.surfaces.terminal.placements, ['tab', 'split', 'dock', 'popout'])
  assert.deepEqual(manifest.surfaces.diffs.requiredPermissions, ['radius.diffs', 'radius.workspace'])
  assert.deepEqual(manifest.surfaces.files.requiredPermissions, ['radius.files', 'radius.workspace'])
  assert.equal(
    buildRadiusExtensionSurfaceUrl(RADIUS_CORE_EXTENSION_ID, manifest, 'chat', {
      query: { id: 'chat:abc 123', ignored: null },
      hash: 'ready',
    }),
    'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/pages/chat/index.html?id=chat%3Aabc+123#ready',
  )
  assert.equal(
    buildRadiusExtensionSurfaceUrl(RADIUS_CORE_EXTENSION_ID, manifest, 'terminal', {
      query: { scopeId: 'scope-1' },
    }),
    'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/pages/terminal/index.html?scopeId=scope-1',
  )
  assert.equal(
    buildRadiusExtensionSurfaceUrl(RADIUS_CORE_EXTENSION_ID, manifest, 'diffs'),
    'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/pages/diffs/index.html',
  )
  assert.equal(
    buildRadiusExtensionSurfaceUrl(RADIUS_CORE_EXTENSION_ID, manifest, 'files', {
      query: { path: '/repo/app/page.jsx', line: 1 },
    }),
    'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/pages/files/index.html?path=%2Frepo%2Fapp%2Fpage.jsx&line=1',
  )
})

test('Radius core surface registry includes first-party tab surfaces', () => {
  assert.equal(isRadiusCoreSurfaceName('chat'), true)
  assert.equal(isRadiusCoreSurfaceName('newtab'), true)
  assert.equal(isRadiusCoreSurfaceName('terminal'), true)
  assert.equal(isRadiusCoreSurfaceName('diffs'), true)
  assert.equal(isRadiusCoreSurfaceName('files'), true)
  assert.equal(isRadiusCoreSurfaceName('file-viewer-lab'), true)
  assert.equal(isRadiusCoreSurfaceName('project-settings'), true)
  assert.equal(isRadiusCoreSurfaceName('dialog-playground'), true)
  assert.equal(isRadiusCoreSurfaceName('downloads'), false)
  assert.equal(
    buildRadiusCoreExtensionSurfaceUrl('diffs', {
      query: { projectPath: '/repo/app', mode: 'branch' },
    }),
    'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/pages/diffs/index.html?projectPath=%2Frepo%2Fapp&mode=branch',
  )
  assert.equal(
    buildRadiusCoreSurfaceUrl('diffs', {
      query: { projectPath: '/repo/app', mode: 'branch' },
    }),
    'radius://diffs/?projectPath=%2Frepo%2Fapp&mode=branch',
  )
  assert.equal(
    buildRadiusCoreSurfaceUrl('file-viewer-lab', {
      query: { workspacePath: '/repo/app' },
    }),
    'radius://file-viewer-lab/?workspacePath=%2Frepo%2Fapp',
  )
  assert.equal(
    buildRadiusCoreExtensionSurfaceUrl('dialog-playground'),
    'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/pages/dialog-playground/index.html',
  )
  assert.equal(buildRadiusCoreSurfaceUrl('dialog-playground'), 'radius://dialog-playground/')
  assert.equal(buildRadiusCoreExtensionSurfaceUrl('downloads'), null)
  assert.equal(buildRadiusCoreSurfaceUrl('downloads'), null)
})

test('Radius core surface URLs round-trip chat, terminal, diffs, and project settings payloads', () => {
  const chatUrl = buildRadiusCoreChatPageUrl('chat:abc')
  assert.equal(
    chatUrl,
    'radius://chat/?id=chat%3Aabc',
  )
  assert.equal(parseChatPageUrl(chatUrl), 'chat:abc')

  const terminalUrl = buildRadiusCoreTerminalPopoutPageUrl({
    scopeId: 'scope-1',
    conversationId: 'chat:abc',
    terminalInstanceId: 'term-1',
    projectPath: '/repo/app',
    projectLabel: 'App',
    allowHomeDirectory: true,
  })
  assert.deepEqual(parseTerminalPopoutPageUrl(terminalUrl), {
    scopeId: 'scope-1',
    conversationId: 'chat:abc',
    terminalInstanceId: 'term-1',
    projectPath: '/repo/app',
    projectLabel: 'App',
    allowHomeDirectory: true,
  })

  const diffUrl = buildRadiusCoreProjectGitDiffPageUrl({
    projectPath: '/repo/app',
    projectLabel: 'App',
    initialFilePath: 'src/index.ts',
    conversationId: 'conversation-1',
    turnId: 'turn-1',
    turnIndex: 1,
    mode: 'staged',
    baseBranch: 'release/next',
  })
  assert.deepEqual(parseProjectGitDiffPageUrl(diffUrl), {
    projectPath: '/repo/app',
    projectLabel: 'App',
    initialFilePath: 'src/index.ts',
    conversationId: 'conversation-1',
    turnId: 'turn-1',
    turnIndex: 1,
    mode: 'staged',
    baseBranch: 'release/next',
  })
  assert.equal(parseRadiusCoreSurfaceUrl(diffUrl)?.surfaceName, 'diffs')
  assert.equal(
    parseRadiusCoreExtensionSurfaceUrl(
      buildRadiusCoreExtensionSurfaceUrl('diffs', { query: { projectPath: '/repo/app' } }),
    )?.surfaceName,
    'diffs',
  )

  const fileUrl = buildRadiusCoreFileViewerPageUrl({
    filePath: '/repo/app/page.jsx',
    line: 12,
    column: 3,
    workspacePath: '/repo/app',
  })
  assert.equal(
    fileUrl,
    'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/pages/files/index.html?path=%2Frepo%2Fapp%2Fpage.jsx&line=12&column=3&workspacePath=%2Frepo%2Fapp',
  )
  assert.deepEqual(parseFileViewerPageUrl(fileUrl), {
    filePath: '/repo/app/page.jsx',
    line: 12,
    column: 3,
    workspacePath: '/repo/app',
  })
  assert.deepEqual(
    parseLocalFileReferenceUrl('chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/Users/dev/app/page.jsx:1'),
    {
      filePath: '/Users/dev/app/page.jsx',
      line: 1,
      column: null,
    },
  )

  const projectSettingsUrl = buildRadiusCoreProjectSettingsPageUrl({
    projectPath: '/repo/app',
    projectLabel: 'App',
    section: 'scripts',
  })
  assert.deepEqual(parseProjectSettingsPageUrl(projectSettingsUrl), {
    projectPath: '/repo/app',
    projectLabel: 'App',
    section: 'scripts',
  })
  assert.equal(parseRadiusCoreExtensionSurfaceUrl(projectSettingsUrl)?.surfaceName, 'project-settings')
})

test('project git diff URLs can carry fallback last-turn files', () => {
  const diffUrl = buildRadiusCoreProjectGitDiffPageUrl({
    projectPath: '/repo/app',
    projectLabel: 'App',
    initialFilePath: 'src/index.ts',
    conversationId: 'conversation-1',
    turnFiles: [{
      path: 'src/index.ts',
      projectPath: '/repo/app',
      additions: 2,
      deletions: 1,
      diffContent: '@@ -1,1 +1,2 @@\n-old\n+new\n+line\n',
      firstChangedLine: 1,
    }],
  })

  assert.deepEqual(parseProjectGitDiffPageUrl(diffUrl), {
    projectPath: '/repo/app',
    projectLabel: 'App',
    initialFilePath: 'src/index.ts',
    conversationId: 'conversation-1',
    turnId: null,
    turnFiles: [{
      path: 'src/index.ts',
      projectPath: '/repo/app',
      additions: 2,
      deletions: 1,
      diffContent: '@@ -1,1 +1,2 @@\n-old\n+new\n+line\n',
      firstChangedLine: 1,
    }],
    mode: null,
    baseBranch: null,
  })
})

test('Radius core surface instance metadata records host-owned surface authority', () => {
  const url = buildRadiusCoreProjectGitDiffPageUrl({
    projectPath: '/repo/app',
    projectLabel: 'App',
    mode: 'branch',
    baseBranch: 'main',
  })
  const instance = createRadiusCoreSurfaceInstanceFromUrl(url)
  const metadata = metadataWithRadiusCoreSurfaceInstance({
    radius: {
      chat: {
        conversationId: 'chat:abc',
      },
    },
  }, url)

  assert.deepEqual(instance, {
    schemaVersion: 1,
    extensionId: RADIUS_CORE_EXTENSION_ID,
    surfaceName: 'diffs',
    url,
  })
  assert.deepEqual(readRadiusCoreSurfaceInstanceFromMetadata(metadata), {
    schemaVersion: 1,
    extensionId: RADIUS_CORE_EXTENSION_ID,
    surfaceName: 'diffs',
    url,
  })
  assert.deepEqual(metadata, {
    radius: {
      chat: {
        conversationId: 'chat:abc',
      },
      coreSurface: {
        schemaVersion: 1,
        extensionId: RADIUS_CORE_EXTENSION_ID,
        surfaceName: 'diffs',
        url,
      },
    },
  })
})

test('Radius Core API paths are scoped to their first-party surface', () => {
  assert.match(radiusCoreHostApiCapabilitiesSource, /@shared\/radius-core-surfaces\/capabilities/)
  assert.match(radiusCoreSurfaceCapabilitiesSource, /capabilities\.json/)
  assert.match(radiusCoreSurfaceCapabilitiesConfigSource, /"runtime\.getContext"/)
  assert.match(radiusCoreSurfaceCapabilitiesConfigSource, /"runtime\.getSurfaceState"/)
  assert.match(radiusCoreSurfaceCapabilitiesConfigSource, /"runtime\.onSurfaceStateChanged"/)
  assert.match(radiusCoreSurfaceCapabilitiesConfigSource, /"capabilities\.require"/)
  assert.match(radiusCoreSurfaceCapabilitiesConfigSource, /"fs\.read"/)
  assert.match(radiusCoreSurfaceCapabilitiesConfigSource, /"fs\.list"/)
  assert.match(radiusCoreSurfaceCapabilitiesConfigSource, /"agent\.hydrateConversation"/)
  assert.match(radiusCoreSurfaceCapabilitiesConfigSource, /"credentials\.getSuggestions"/)
  assert.match(radiusCoreSurfaceCapabilitiesConfigSource, /"projectGitTelemetry"/)
  assert.match(radiusCoreSurfaceCapabilitiesConfigSource, /"debugLog\.record"/)
  assert.match(radiusCoreSurfaceCapabilitiesConfigSource, /"skills.onChanged"/)
  assert.doesNotMatch(radiusCoreSurfaceCapabilitiesConfigSource, /"downloads\.list"/)
  assert.doesNotMatch(radiusCoreSurfaceCapabilitiesConfigSource, /"downloads\.onUpdated"/)

  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'runtime.getContext', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'runtime.getSurfaceState', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'runtime.onSurfaceStateChanged', 'subscription'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'capabilities.require', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'permissions.query', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'tabs.getSnapshot', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'tabs.create', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'projectGit.status', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'projectGit.reportHeightTrace', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'debugLog.record', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'projectGit.onChanged', 'subscription'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'settings.getPreferences', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'settings.updatePreferences', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'settings.onPreferencesUpdated', 'subscription'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'fs.read', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'fs.list', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'credentials.getSuggestions', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'terminal.start', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'terminal.onData', 'subscription'), false)

  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('terminal', 'runtime.explain', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('terminal', 'runtime.onSurfaceStateChanged', 'subscription'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('terminal', 'tabs.list', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('terminal', 'tabs.close', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('terminal', 'terminal.start', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('terminal', 'terminal.onData', 'subscription'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('terminal', 'terminal.onState', 'subscription'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('terminal', 'projectGit.status', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('terminal', 'debugLog.record', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('terminal', 'projectGit.onChanged', 'subscription'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('terminal', 'settings.getPreferences', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('terminal', 'credentials.getSuggestions', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('terminal', 'agent.replyToPermission', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('terminal', 'agent.resolveQuestion', 'request'), false)

  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'runtime.getContext', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'runtime.onSurfaceStateChanged', 'subscription'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'agent.hydrateConversation', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'agent.replyToPermission', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'agent.resolveQuestion', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'agent.turnEvents', 'subscription'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'profiles.list', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'credentials.getSuggestions', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'credentials.choose', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'credentials.fill', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'projectGit.status', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'debugLog.record', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'terminal.start', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'skills.load', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'skills.get', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'settings.getPreferences', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'fs.read', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'fs.list', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'terminal.onData', 'subscription'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('chat', 'skills.onChanged', 'subscription'), true)

  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('files', 'runtime.getContext', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('files', 'fs.read', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('files', 'fs.list', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('files', 'projectGit.openFile', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('files', 'projectGit.status', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('files', 'settings.getPreferences', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('files', 'settings.updatePreferences', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('files', 'settings.onPreferencesUpdated', 'subscription'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('files', 'terminal.start', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('files', 'credentials.getSuggestions', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('files', 'tabs.onChanged', 'subscription'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('files', 'projectGit.onChanged', 'subscription'), false)

  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('project-settings', 'runtime.getContext', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('project-settings', 'capabilities.require', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('project-settings', 'permissions.query', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('project-settings', 'tabs.list', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('project-settings', 'projectGit.status', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('project-settings', 'settings.getPreferences', 'request'), true)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('project-settings', 'settings.updatePreferences', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('project-settings', 'settings.onPreferencesUpdated', 'subscription'), true)

  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'downloads.list', 'request'), false)
  assert.equal(isRadiusCoreHostApiPathAllowedForSurface('diffs', 'downloads.onUpdated', 'subscription'), false)
})

test('Corona credentials host path delegates refs to native and remains fill-only', async () => {
  const fillRequests: unknown[] = []
  const chooseRequests: unknown[] = []
  const suggestion = {
    id: 'credential-ref:native-choice',
    kind: 'password',
    username: 'quentin@example.test',
    site: 'example.test',
  }
  const restoreWindow = installFakeBrowserShell({
    browserShell: {
      nativeBrowser: {
        getTabsSnapshot: async () => ({
          tabs: [{ id: 7, url: 'https://example.test/login' }],
          surfaceTabs: [],
          groups: [],
          windowId: 1,
        }),
        getCredentialSuggestions: async () => ({ suggestions: [suggestion] }),
        chooseCredential: async (request: unknown) => {
          chooseRequests.push(request)
          return {
            credentialRef: 'credential-ref:native-choice',
            username: 'quentin@example.test',
          }
        },
        fillCredential: async (request: unknown) => {
          fillRequests.push(request)
          return { success: true, filledFields: ['password'] }
        },
      },
    },
  })
  try {
    const scope = {
      surfaceName: 'chat',
      chatConversationId: 'chat:abc',
      href: 'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/pages/chat/index.html?id=chat%3Aabc',
    } as const
    assert.deepEqual(
      await invokeRadiusCoreBrowserShellPath('credentials.getSuggestions', [{ tabId: 7, reason: 'login' }], scope),
      { suggestions: [suggestion] },
    )
    const choice = await invokeRadiusCoreBrowserShellPath(
      'credentials.choose',
      [{ tabId: 7, suggestionId: 'credential-ref:native-choice' }],
      scope,
    ) as { credentialRef: string; username: string }
    assert.equal(choice.username, 'quentin@example.test')
    assert.equal(choice.credentialRef, 'credential-ref:native-choice')

    assert.deepEqual(
      await invokeRadiusCoreBrowserShellPath(
        'credentials.fill',
        [{
          tabId: 7,
          credentialRef: choice.credentialRef,
          suggestionId: 'attempted-other-row',
          fieldHint: 'password',
          submit: true,
          password: 'must-not-cross-native-browser',
        }],
        scope,
      ),
      { success: true, filledFields: ['password'] },
    )
    assert.deepEqual(chooseRequests, [{
      tabId: 7,
      suggestionId: 'credential-ref:native-choice',
    }])
    assert.deepEqual(fillRequests, [{
      tabId: 7,
      credentialRef: 'credential-ref:native-choice',
      suggestionId: 'attempted-other-row',
      fieldHint: 'password',
      submit: true,
    }])
  } finally {
    restoreWindow()
  }
})

test('visualization APIs use the bound chat conversation for storage and frame URLs', async () => {
  const requests: unknown[] = []
  const restoreWindow = installFakeBrowserShell({ browserShell: {
    visualizations: {
      load: async (request: unknown) => { requests.push(request); return { html: '<p>Saved</p>' } },
      saveState: async (request: unknown) => { requests.push(request) },
      prepareFrame: async (request: unknown) => { requests.push(request); return 'radius-visualization://token/preview' },
      releaseFrame: async (request: unknown) => { requests.push(request) },
    },
  } })
  try {
    const scope = { surfaceName: 'chat' as const, chatConversationId: 'chat:bound', href: buildRadiusCoreExtensionSurfaceUrl('chat') ?? '' }
    for (const method of ['Load', 'SaveState', 'PrepareFrame', 'ReleaseFrame']) {
      await invokeRadiusCoreBrowserShellPath(`chat.visualization${method}`, [{ conversationId: 'chat:forged', sourceId: 'run' }], scope)
    }
    assert.deepEqual(requests, Array.from({ length: 4 }, () => ({ conversationId: 'chat:bound', sourceId: 'run' })))
    await assert.rejects(() => invokeRadiusCoreBrowserShellPath('chat.visualizationLoad', [{}], { ...scope, chatConversationId: null }), /bound conversation/)
  } finally { restoreWindow() }
})

test('Corona fs host paths delegate to the browser shell file APIs', async () => {
  const readRequests: unknown[] = []
  const listRequests: unknown[] = []
  const readResponse = {
    success: true,
    path: '/repo/app/page.jsx',
    content: 'export default function Page() {}\n',
    sizeBytes: 32,
    readBytes: 32,
    truncated: false,
    mtimeMs: 123,
  }
  const listResponse = {
    success: true,
    rootPath: '/repo',
    files: [{ path: 'app/page.jsx', absolutePath: '/repo/app/page.jsx' }],
    truncated: false,
    source: 'git',
  }
  const restoreWindow = installFakeBrowserShell({
    browserShell: {
      readTextFile: async (request: unknown) => {
        readRequests.push(request)
        return readResponse
      },
      listWorkspaceFiles: async (request: unknown) => {
        listRequests.push(request)
        return listResponse
      },
    },
  })
  try {
    assert.deepEqual(
      await invokeRadiusCoreBrowserShellPath(
        'fs.read',
        [{ path: '/repo/app/page.jsx', maxBytes: 128 }],
        {
          surfaceName: 'files',
          chatConversationId: null,
          href: 'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/pages/files/index.html?path=%2Frepo%2Fapp%2Fpage.jsx',
        },
      ),
      readResponse,
    )
    assert.deepEqual(
      await invokeRadiusCoreBrowserShellPath(
        'fs.list',
        [{ rootPath: '/repo', selectedPath: '/repo/app/page.jsx', maxFiles: 100 }],
        {
          surfaceName: 'files',
          chatConversationId: null,
          href: 'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/pages/files/index.html?path=%2Frepo%2Fapp%2Fpage.jsx',
        },
      ),
      listResponse,
    )
    assert.deepEqual(readRequests, [{ path: '/repo/app/page.jsx', maxBytes: 128 }])
    assert.deepEqual(listRequests, [{ rootPath: '/repo', selectedPath: '/repo/app/page.jsx', maxFiles: 100 }])
  } finally {
    restoreWindow()
  }
})

test('Corona settings update path delegates file viewer preferences to the browser shell', async () => {
  const updates: unknown[] = []
  const restoreWindow = installFakeBrowserShell({
    browserShell: {
      updateSettingsPreferences: async (request: unknown) => {
        updates.push(request)
        return { preferredEditor: 'vscode' }
      },
    },
  })
  try {
    assert.deepEqual(
      await invokeRadiusCoreBrowserShellPath(
        'settings.updatePreferences',
        [{ preferredEditor: 'vscode' }],
        {
          surfaceName: 'files',
          chatConversationId: null,
          href: 'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/pages/files/index.html?path=%2Frepo%2Fapp%2Fpage.jsx',
        },
      ),
      { preferredEditor: 'vscode' },
    )
    assert.deepEqual(updates, [{ preferredEditor: 'vscode' }])
  } finally {
    restoreWindow()
  }
})

test('Radius Core surface host API bridge waits for extension contentview readiness', () => {
  assert.match(radiusCoreHostApiBridgeSource, /attachRadiusCoreSurfaceHostApiBridgeHandlers/)
  assert.match(radiusCoreHostApiBridgeSource, /BRIDGE_ATTACH_ATTEMPTS = 40/)
  assert.match(radiusCoreHostApiBridgeSource, /waitForRadiusCoreSurfaceHostApiBridge/)
  assert.match(radiusCoreHostApiBridgeSource, /invokeRadiusCoreBrowserShellPath/)
  assert.match(radiusCoreHostApiBridgeSource, /subscribeRadiusCoreBrowserShellPath/)
  assert.match(radiusCoreHostApiBridgeSource, /CONTENT_VIEW_INTERNAL_PAGE_CHANNEL/)
  assert.match(radiusCoreHostApiBridgeSource, /addEventListener\('ipc-message'/)
  assert.match(radiusCoreHostApiBridgeSource, /toInternalPageMessageEnvelope/)
  assert.match(radiusCoreHostApiBridgeSource, /await wc\.internalPages\?\.refreshInfo\?\.\(\)/)
  assert.match(radiusCoreHostApiBridgeSource, /await wc\.internalPages\?\.whenReady\?\.\(\)/)
  assert.match(radiusCoreHostApiBridgeSource, /await delay\(BRIDGE_ATTACH_RETRY_MS\)/)
  assert.doesNotMatch(radiusCoreHostApiBridgeSource, /PROJECT_GIT_REQUEST_PATHS/)
  assert.match(radiusCoreHostApiDispatchSource, /getRadiusCoreHostApiRequestGroupPaths/)
  assert.match(chatInternalPageBridgeSource, /installChatCommandBridge/)
  assert.match(chatCommandBridgeSource, /setRadiusCoreSurfaceChatConversationScope\(wc, exists \? chatId : null\)/)
  assert.match(chatCommandBridgeSource, /settingsPreferencesStore\.subscribe/)
  assert.match(chatCommandBridgeSource, /settingsPreferencesRuntimeSignature/)
  assert.match(chatCommandBridgeSource, /runChatReadyForUrl\(getTab\(\)\?\.url, false\)/)
  assert.doesNotMatch(chatInternalPageBridgeSource, /chatBridgeRef/)
  assert.doesNotMatch(chatInternalPageBridgeSource, /host\.defaultInferenceProvider/)
})

test('Radius Core surface host API bridge refreshes internal-page info for an already-loaded Radius Core URL', () => {
  const { wc, getRefreshCount } = createFakeRadiusCoreWebContents(
    buildRadiusCoreExtensionSurfaceUrl('diffs', {
      query: { projectPath: '/repo/app' },
    }) ?? '',
  )
  const cleanup = installRadiusCoreSurfaceHostApiBridge(radiusCoreBridgeWebContents(wc))

  assert.ok(getRefreshCount() >= 1)
  cleanup()
})

test('platform host readiness generations survive duplicate polls and retire on cleanup', () => {
  const { wc, posted } = createFakeRadiusCoreWebContents('radius://terminal')
  const host = radiusCoreBridgeWebContents(wc)
  let stateChanged: (state: { ready?: boolean }) => void = () => {}
  let readyRequested: () => void = () => {}
  let cleanups = 0
  host.platformApis = { install: () => () => { cleanups++ } }
  host.observeState = callback => { stateChanged = callback; return () => { cleanups++ } }
  host.internalPages!.onMessage = (_channel, callback) => {
    readyRequested = () => callback({})
    return () => { cleanups++ }
  }
  const cleanup = installRadiusCoreSurfaceHostApiBridge(host)
  const generations = () => posted.filter(entry => entry.channel === RADIUS_CORE_API_READY_CHANNEL)
    .map(entry => (entry.payload as { hostGeneration: string }).hostGeneration)
  const first = generations().at(-1)
  assert.equal(typeof first, 'string')
  readyRequested()
  stateChanged({ ready: true })
  assert.deepEqual([...new Set(generations())], [first])
  stateChanged({ ready: false })
  stateChanged({ ready: false })
  stateChanged({})
  assert.deepEqual([...new Set(generations())], [first], 'partial state is not a ready transition')
  stateChanged({ ready: true })
  const second = generations().at(-1)
  assert.notEqual(second, first)
  readyRequested()
  assert.deepEqual([...new Set(generations())], [first, second])
  cleanup()
  cleanup()
  const count = posted.length
  readyRequested()
  stateChanged({ ready: false })
  stateChanged({ ready: true })
  assert.equal(posted.length, count)
  assert.equal(cleanups, 3)
})

test('Radius Core surface host API bridge delegates generic lifecycle plumbing to Electron platform APIs', async () => {
  const { wc, getRefreshCount } = createFakeRadiusCoreWebContents(
    buildRadiusCoreExtensionSurfaceUrl('diffs', {
      query: { projectPath: '/repo/app' },
    }) ?? '',
  )
  const installs: unknown[] = []
  let platformCleanupCalled = false
  ;(wc as typeof wc & { platformApis?: unknown }).platformApis = {
    install(options: unknown) {
      installs.push(options)
      return () => {
        platformCleanupCalled = true
      }
    },
  }

  const cleanup = installRadiusCoreSurfaceHostApiBridge(radiusCoreBridgeWebContents(wc))
  assert.equal(installs.length, 1)
  assert.equal(getRefreshCount(), 0)

  const options = installs[0] as {
    namespace: string
    channels: Record<string, string>
    resolveContext(input: { webContents: unknown; page: Record<string, unknown> | null }): Promise<Record<string, unknown>> | Record<string, unknown>
    getCapabilities(context: Record<string, unknown>): { actions: string[] }
    isAllowed(path: string, kind: 'request' | 'subscription', context: Record<string, unknown>, capabilities: unknown): boolean
    isContextCurrent(context: Record<string, unknown>, page: Record<string, unknown> | null): boolean
  }
  assert.equal(options.namespace, 'corona')
  assert.deepEqual(options.channels, {
    request: RADIUS_CORE_API_REQUEST_CHANNEL,
    response: RADIUS_CORE_API_RESPONSE_CHANNEL,
    subscribe: RADIUS_CORE_API_SUBSCRIBE_CHANNEL,
    unsubscribe: RADIUS_CORE_API_UNSUBSCRIBE_CHANNEL,
    event: RADIUS_CORE_API_EVENT_CHANNEL,
    readyRequest: RADIUS_CORE_API_READY_REQUEST_CHANNEL,
    ready: RADIUS_CORE_API_READY_CHANNEL,
  })

  const context = await options.resolveContext({ webContents: wc, page: null })
  assert.equal(context.surfaceName, 'diffs')
  assert.equal(context.namespace, 'corona')
  assert.equal(context.authorizationSource, 'url')
  const capabilities = options.getCapabilities(context)
  assert.equal(capabilities.actions.includes('projectGit.status'), true)
  assert.equal(options.isAllowed('projectGit.status', 'request', context, capabilities), true)
  assert.equal(options.isAllowed('agent.send', 'request', context, capabilities), false)
  assert.equal(options.isContextCurrent(context, null), true)

  wc.url = buildRadiusCoreExtensionSurfaceUrl('chat', {
    query: { id: 'chat:abc' },
  }) ?? ''
  assert.equal(options.isContextCurrent(context, null), false)

  wc.url = 'about:blank'
  const terminalPageContext = await options.resolveContext({
    webContents: wc,
    page: {
      url: buildRadiusCoreExtensionSurfaceUrl('terminal', {
        query: {
          scopeId: 'scope-1',
          conversationId: 'chat:abc',
          terminalInstanceId: 'terminal-1',
        },
      }) ?? '',
    },
  })
  assert.equal(terminalPageContext.surfaceName, 'terminal')
  assert.equal(terminalPageContext.authorizationSource, 'page-info')
  assert.equal(options.isContextCurrent(terminalPageContext, null), true)

  cleanup()
  assert.equal(platformCleanupCalled, true)
})

test('Radius Core surface platform API authorizes against the live URL when page info is stale', async () => {
  const diffsUrl = buildRadiusCoreExtensionSurfaceUrl('diffs') ?? ''
  const chatUrl = buildRadiusCoreExtensionSurfaceUrl('chat') ?? ''
  assert.ok(diffsUrl)
  assert.ok(chatUrl)

  const { wc } = createFakeRadiusCoreWebContents(diffsUrl)
  const installs: unknown[] = []
  ;(wc as typeof wc & { platformApis?: unknown }).platformApis = {
    install(options: unknown) {
      installs.push(options)
      return () => {}
    },
  }

  const cleanup = installRadiusCoreSurfaceHostApiBridge(radiusCoreBridgeWebContents(wc))
  const options = installs[0] as {
    resolveContext(input: { webContents: unknown; page: Record<string, unknown> | null }): Promise<Record<string, unknown>> | Record<string, unknown>
    getCapabilities(context: Record<string, unknown>): { actions: string[] }
    isAllowed(path: string, kind: 'request' | 'subscription', context: Record<string, unknown>, capabilities: unknown): boolean
  }

  const staleChatPageInfo = {
    scheme: 'chrome-extension',
    url: chatUrl,
    path: '/pages/chat/index.html',
    pattern: '/pages/chat/index.html',
    params: {},
    query: {},
    allowedEmbedderChannels: [],
    allowedPageChannels: [],
  }
  const context = await options.resolveContext({ webContents: wc, page: staleChatPageInfo })
  assert.equal(context.surfaceName, 'diffs')
  assert.equal(context.authorizationSource, 'url')

  const capabilities = options.getCapabilities(context)
  assert.equal(capabilities.actions.includes('projectGit.status'), true)
  assert.equal(options.isAllowed('projectGit.status', 'request', context, capabilities), true)
  assert.equal(options.isAllowed('chat.hydrateConversation', 'request', context, capabilities), false)

  cleanup()
})

test('Radius Core surface host API bridge recognizes restored Diffs display aliases', async () => {
  const restoreWindow = installFakeBrowserShell({
    browserShell: {
      projectGit: {
        status: async (request: unknown) => ({ ok: true, request }),
      },
      terminal: {},
      getSettingsPreferences: async () => ({}),
    },
  })
  try {
    const { wc, posted, dispatchRaw, getRefreshCount } = createFakeRadiusCoreWebContents(
      buildProjectGitDiffPageUrl({
        projectPath: '/repo/app',
        projectLabel: 'App',
        mode: 'branch',
        baseBranch: 'main',
      }),
    )
    const cleanup = installRadiusCoreSurfaceHostApiBridge(radiusCoreBridgeWebContents(wc))

    assert.ok(getRefreshCount() >= 1)

    dispatchRaw(RADIUS_CORE_API_REQUEST_CHANNEL, {
      requestId: 'request-1',
      path: 'projectGit.status',
      args: [{ projectPath: '/repo/app' }],
    })
    await waitForMicrotasks()

    assert.deepEqual(posted.filter((message) => message.channel === RADIUS_CORE_API_RESPONSE_CHANNEL), [
      {
        channel: RADIUS_CORE_API_RESPONSE_CHANNEL,
        payload: {
          requestId: 'request-1',
          success: true,
          result: {
            ok: true,
            request: { projectPath: '/repo/app' },
          },
        },
      },
    ])

    cleanup()
  } finally {
    restoreWindow()
  }
})

test('Radius Core surface host API bridge answers in-flight restore requests after URL transitions', async () => {
  let resolveStatus: ((value: unknown) => void) | null = null
  const restoreWindow = installFakeBrowserShell({
    browserShell: {
      projectGit: {
        status: async (request: unknown) => new Promise((resolve) => {
          resolveStatus = resolve
          setImmediate(() => resolve({ ok: true, request }))
        }),
      },
      terminal: {},
      getSettingsPreferences: async () => ({}),
    },
  })
  try {
    const { wc, posted, dispatchRaw } = createFakeRadiusCoreWebContents(
      buildProjectGitDiffPageUrl({
        projectPath: '/repo/app',
        projectLabel: 'App',
        mode: 'branch',
        baseBranch: 'main',
      }),
    )
    const cleanup = installRadiusCoreSurfaceHostApiBridge(radiusCoreBridgeWebContents(wc))

    dispatchRaw(RADIUS_CORE_API_REQUEST_CHANNEL, {
      requestId: 'request-restore-race',
      path: 'projectGit.status',
      args: [{ projectPath: '/repo/app' }],
    })
    assert.ok(resolveStatus)
    ;(wc as { url: string }).url = 'about:blank'
    const resolvePendingStatus = resolveStatus as ((value: unknown) => void) | null
    assert.ok(resolvePendingStatus)
    resolvePendingStatus({ ok: true, request: { projectPath: '/repo/app' } })
    await waitForMicrotasks()

    assert.deepEqual(posted.filter((message) => message.channel === RADIUS_CORE_API_RESPONSE_CHANNEL), [
      {
        channel: RADIUS_CORE_API_RESPONSE_CHANNEL,
        payload: {
          requestId: 'request-restore-race',
          success: true,
          result: {
            ok: true,
            request: { projectPath: '/repo/app' },
          },
        },
      },
    ])

    cleanup()
  } finally {
    restoreWindow()
  }
})

test('Radius Core surface host API bridge handles raw IPC requests for the active surface', async () => {
  const restoreWindow = installFakeBrowserShell({
    browserShell: {
      projectGit: {
        status: async (request: unknown) => ({ ok: true, request }),
      },
      terminal: {},
      getSettingsPreferences: async () => ({ themePreference: 'system' }),
    },
  })
  try {
    const { wc, posted, dispatchRaw } = createFakeRadiusCoreWebContents(
      buildRadiusCoreExtensionSurfaceUrl('diffs', {
        query: { projectPath: '/repo/app' },
      }) ?? '',
    )
    const cleanup = installRadiusCoreSurfaceHostApiBridge(radiusCoreBridgeWebContents(wc))

    dispatchRaw(RADIUS_CORE_API_REQUEST_CHANNEL, {
      requestId: 'request-1',
      path: 'projectGit.status',
      args: [{ projectPath: '/repo/app' }],
    })
    await waitForMicrotasks()

    assert.deepEqual(posted.filter((message) => message.channel === RADIUS_CORE_API_RESPONSE_CHANNEL), [
      {
        channel: RADIUS_CORE_API_RESPONSE_CHANNEL,
        payload: {
          requestId: 'request-1',
          success: true,
          result: {
            ok: true,
            request: { projectPath: '/repo/app' },
          },
        },
      },
    ])

    cleanup()
  } finally {
    restoreWindow()
  }
})

test('Radius Core surface host API bridge authorizes restore requests from host-owned metadata while wc url is stale', async () => {
  const restoreWindow = installFakeBrowserShell({
    browserShell: {
      projectGit: {
        status: async (request: unknown) => ({ ok: true, request }),
      },
      terminal: {},
      getSettingsPreferences: async () => ({ themePreference: 'system' }),
    },
  })
  try {
    const surfaceUrl = buildRadiusCoreExtensionSurfaceUrl('diffs', {
      query: { projectPath: '/repo/app' },
    }) ?? ''
    const { wc, posted, dispatchRaw } = createFakeRadiusCoreWebContents(
      'about:blank',
      metadataWithRadiusCoreSurfaceInstance(undefined, surfaceUrl),
    )
    const cleanup = installRadiusCoreSurfaceHostApiBridge(radiusCoreBridgeWebContents(wc))

    dispatchRaw(RADIUS_CORE_API_REQUEST_CHANNEL, {
      requestId: 'request-host-owned-metadata-restore',
      path: 'projectGit.status',
      args: [{ projectPath: '/repo/app' }],
    })
    await waitForMicrotasks()

    assert.deepEqual(posted.filter((message) => message.channel === RADIUS_CORE_API_RESPONSE_CHANNEL), [
      {
        channel: RADIUS_CORE_API_RESPONSE_CHANNEL,
        payload: {
          requestId: 'request-host-owned-metadata-restore',
          success: true,
          result: {
            ok: true,
            request: { projectPath: '/repo/app' },
          },
        },
      },
    ])

    cleanup()
  } finally {
    restoreWindow()
  }
})

test('Radius Core surface host API bridge authorizes raw restore requests from page info while wc url is stale', async () => {
  const restoreWindow = installFakeBrowserShell({
    browserShell: {
      projectGit: {
        status: async (request: unknown) => ({ ok: true, request }),
      },
      terminal: {},
      getSettingsPreferences: async () => ({ themePreference: 'system' }),
    },
  })
  try {
    const { wc, posted, dispatchRaw } = createFakeRadiusCoreWebContents('about:blank')
    const cleanup = installRadiusCoreSurfaceHostApiBridge(radiusCoreBridgeWebContents(wc))

    dispatchRaw(RADIUS_CORE_API_REQUEST_CHANNEL, {
      requestId: 'request-page-info-restore',
      path: 'projectGit.status',
      args: [{ projectPath: '/repo/app' }],
    }, {
      url: buildRadiusCoreExtensionSurfaceUrl('diffs', {
        query: { projectPath: '/repo/app' },
      }) ?? '',
      path: '/pages/diffs/index.html',
      pattern: '/pages/diffs/index.html',
    })
    await waitForMicrotasks()

    assert.deepEqual(posted.filter((message) => message.channel === RADIUS_CORE_API_RESPONSE_CHANNEL), [
      {
        channel: RADIUS_CORE_API_RESPONSE_CHANNEL,
        payload: {
          requestId: 'request-page-info-restore',
          success: true,
          result: {
            ok: true,
            request: { projectPath: '/repo/app' },
          },
        },
      },
    ])

    cleanup()
  } finally {
    restoreWindow()
  }
})

test('surface debug logs reach the host only from chat, newtab, and diffs', async () => {
  const entries: unknown[] = []
  const restoreWindow = installFakeBrowserShell({
    browserShell: {
      debugLog: async (payload: unknown) => { entries.push(payload); return true },
    },
  })
  try {
    for (const { name } of RADIUS_CORE_SURFACES) {
      const { wc, posted, dispatchRaw } = createFakeRadiusCoreWebContents(buildRadiusCoreExtensionSurfaceUrl(name))
      const cleanup = installRadiusCoreSurfaceHostApiBridge(radiusCoreBridgeWebContents(wc))
      try {
        const payload = { runId: 'project-git-branch-sync', hypothesisId: 'branch-sync',
          location: name, message: 'workflow:status-received', data: { branch: 'example' } }
        const previousCount = entries.length
        dispatchRaw(RADIUS_CORE_API_REQUEST_CHANNEL, {
          requestId: name, path: 'debugLog.record', args: [payload],
        })
        await waitForMicrotasks()
        const replies = posted.filter(message => message.channel === RADIUS_CORE_API_RESPONSE_CHANNEL)
        const allowed = ['chat', 'newtab', 'diffs'].includes(name)
        assert.equal(replies.length, 1)
        if (allowed) {
          assert.deepEqual(replies[0].payload, { requestId: name, success: true, result: true })
          assert.deepEqual(entries.slice(previousCount), [payload])
        } else {
          assert.equal((replies[0].payload as { errorCode: string }).errorCode, 'MISSING_CAPABILITY')
          assert.equal(entries.length, previousCount)
        }
      } finally {
        cleanup()
      }
    }
  } finally {
    restoreWindow()
  }
})

test('Radius Core surface host API bridge rejects privileged paths from chat', async () => {
  const restoreWindow = installFakeBrowserShell({
    browserShell: {
      projectGit: {
        status: async () => ({ ok: true }),
      },
      terminal: {},
      getSettingsPreferences: async () => ({}),
    },
  })
  try {
    const { wc, posted, dispatchRaw } = createFakeRadiusCoreWebContents(
      buildRadiusCoreExtensionSurfaceUrl('chat', {
        query: { id: 'chat:abc' },
      }) ?? '',
    )
    const cleanup = installRadiusCoreSurfaceHostApiBridge(radiusCoreBridgeWebContents(wc))

    dispatchRaw(RADIUS_CORE_API_REQUEST_CHANNEL, {
      requestId: 'request-1',
      path: 'projectGit.status',
      args: [],
    })
    await waitForMicrotasks()

    assert.deepEqual(posted.filter((message) => message.channel === RADIUS_CORE_API_RESPONSE_CHANNEL), [
      {
        channel: RADIUS_CORE_API_RESPONSE_CHANNEL,
        payload: {
          requestId: 'request-1',
          success: false,
          error: 'Corona API path is not allowed for this surface: projectGit.status',
          errorCode: 'MISSING_CAPABILITY',
          errorDetails: { path: 'projectGit.status', surfaceName: 'chat' },
        },
      },
    ])

    cleanup()
  } finally {
    restoreWindow()
  }
})

test('Radius Core host bridge returns application icons only to chat-capable surfaces', async () => {
  for (const surface of ['chat', 'newtab', 'diffs'] as const) {
    const lookups: unknown[] = []
    const icon = 'data:image/png;base64,cHJldmlldw=='
    const restoreWindow = installFakeBrowserShell({
      browserShell: {
        projectGit: {},
        terminal: {},
        getSettingsPreferences: async () => ({}),
        resolveChatApplicationIcon: async (request: unknown) => {
          lookups.push(request)
          return icon
        },
      },
    })
    let cleanup: (() => void) | undefined
    try {
      const { wc, posted, dispatchRaw } = createFakeRadiusCoreWebContents(
        buildRadiusCoreExtensionSurfaceUrl(surface) ?? '',
      )
      cleanup = installRadiusCoreSurfaceHostApiBridge(radiusCoreBridgeWebContents(wc))
      dispatchRaw(RADIUS_CORE_API_REQUEST_CHANNEL, {
        requestId: 'app-icon-request',
        path: 'agent.resolveApplicationIcon',
        args: [{ applicationId: 'com.apple.Preview' }],
      })
      await waitForMicrotasks()

      const responses = posted.filter((message) => message.channel === RADIUS_CORE_API_RESPONSE_CHANNEL)
      assert.ok(responses.length > 0)
      for (const { payload } of responses) {
        assert.deepEqual(payload, surface === 'diffs' ? {
          requestId: 'app-icon-request',
          success: false,
          error: 'Corona API path is not allowed for this surface: agent.resolveApplicationIcon',
          errorCode: 'MISSING_CAPABILITY',
          errorDetails: { path: 'agent.resolveApplicationIcon', surfaceName: surface },
        } : {
          requestId: 'app-icon-request',
          success: true,
          result: icon,
        })
      }
      assert.deepEqual(lookups, surface === 'diffs' ? [] : [{ applicationId: 'com.apple.Preview' }])
    } finally {
      cleanup?.()
      restoreWindow()
    }
  }
})

test('Radius Core surface host API bridge forwards skill requests from chat', async () => {
  const restoreWindow = installFakeBrowserShell({
    browserShell: {
      projectGit: {},
      terminal: {},
      skills: {
        load: async () => ({ success: true, skills: [{ id: 'github', name: 'GitHub' }] }),
        get: async (skillId: string) => ({ success: true, content: `# ${skillId}` }),
      },
      getSettingsPreferences: async () => ({}),
    },
  })
  try {
    const { wc, posted, dispatchRaw } = createFakeRadiusCoreWebContents(
      buildRadiusCoreExtensionSurfaceUrl('chat', {
        query: { id: 'chat:abc' },
      }) ?? '',
    )
    const cleanup = installRadiusCoreSurfaceHostApiBridge(radiusCoreBridgeWebContents(wc))

    dispatchRaw(RADIUS_CORE_API_REQUEST_CHANNEL, {
      requestId: 'request-1',
      path: 'skills.load',
      args: [],
    })
    dispatchRaw(RADIUS_CORE_API_REQUEST_CHANNEL, {
      requestId: 'request-2',
      path: 'skills.get',
      args: ['github'],
    })
    await waitForMicrotasks()

    assert.deepEqual(posted.filter((message) => message.channel === RADIUS_CORE_API_RESPONSE_CHANNEL), [
      {
        channel: RADIUS_CORE_API_RESPONSE_CHANNEL,
        payload: {
          requestId: 'request-1',
          success: true,
          result: {
            success: true,
            skills: [{ id: 'github', name: 'GitHub' }],
          },
        },
      },
      {
        channel: RADIUS_CORE_API_RESPONSE_CHANNEL,
        payload: {
          requestId: 'request-2',
          success: true,
          result: {
            success: true,
            content: '# github',
          },
        },
      },
    ])

    cleanup()
  } finally {
    restoreWindow()
  }
})

test('Radius Core chat APIs use the host-bound conversation when the page URL is bare', async () => {
  const restoreWindow = installFakeBrowserShell({
    browserShell: {
      projectGit: {},
      terminal: {},
      chatTurnHydrate: async (request: unknown) => ({ ok: true, request }),
      getSettingsPreferences: async () => ({}),
    },
  })
  try {
    const { wc, posted, dispatchRaw } = createFakeRadiusCoreWebContents(
      buildRadiusCoreExtensionSurfaceUrl('chat') ?? '',
    )
    const cleanup = installRadiusCoreSurfaceHostApiBridge(radiusCoreBridgeWebContents(wc))
    setRadiusCoreSurfaceChatConversationScope(wc, 'chat:restored')

    dispatchRaw(RADIUS_CORE_API_REQUEST_CHANNEL, {
      requestId: 'request-1',
      path: 'chat.hydrateConversation',
      args: [{ conversationId: 'chat:victim' }],
    })
    await waitForMicrotasks()

    assert.deepEqual(posted.filter((message) => message.channel === RADIUS_CORE_API_RESPONSE_CHANNEL), [
      {
        channel: RADIUS_CORE_API_RESPONSE_CHANNEL,
        payload: {
          requestId: 'request-1',
          success: true,
          result: {
            ok: true,
            request: { conversationId: 'chat:restored' },
          },
        },
      },
    ])

    cleanup()
  } finally {
    restoreWindow()
  }
})

test('an explicit unavailable-chat revocation cannot be bypassed by the old id in the page URL', async () => {
  let reads = 0
  const restoreWindow = installFakeBrowserShell({ browserShell: {
    projectGit: {}, terminal: {}, chatTurnHydrate: async (request: unknown) => { reads++; return { ok: true, request } },
    getSettingsPreferences: async () => ({}),
  } })
  try {
    const { wc, posted, dispatchRaw } = createFakeRadiusCoreWebContents(buildChatPageUrl('chat:restored'))
    const cleanup = installRadiusCoreSurfaceHostApiBridge(radiusCoreBridgeWebContents(wc))
    try {
      const send = (requestId: string) => dispatchRaw(RADIUS_CORE_API_REQUEST_CHANNEL, {
        requestId, path: 'chat.hydrateConversation', args: [{ conversationId: 'chat:victim' }],
      })
      send('before'); await waitForMicrotasks()
      assert.equal(reads, 1)
      setRadiusCoreSurfaceChatConversationScope(wc, null)
      send('revoked'); await waitForMicrotasks()
      assert.equal(reads, 1)
      const denied = posted.find(message => message.channel === RADIUS_CORE_API_RESPONSE_CHANNEL
        && (message.payload as { requestId: string }).requestId === 'revoked')
      assert.equal((denied?.payload as { success: boolean }).success, false)
      setRadiusCoreSurfaceChatConversationScope(wc, 'chat:restored')
      send('available'); await waitForMicrotasks()
      assert.equal(reads, 2)
    } finally { cleanup() }
  } finally { restoreWindow() }
})

for (const transport of ['raw', 'platform'] as const) {
  test(`${transport} chat subscriptions stop delivering after host revocation or rebind`, async () => {
    let listener: ((payload: unknown) => void) | undefined
    let reads = 0
    const restoreWindow = installFakeBrowserShell({ browserShell: {
      projectGit: {}, terminal: {}, getSettingsPreferences: async () => ({}),
      chatTurnHydrate: async () => { reads++; return {} },
      onChatConversationTurnStarted: (id: string, next: (payload: unknown) => void) => {
        assert.equal(id, 'chat:restored'); listener = next
        return () => { listener = undefined }
      },
    } })
    const { wc, posted, dispatchRaw } = createFakeRadiusCoreWebContents(buildChatPageUrl('chat:restored'))
    let installed: unknown
    if (transport === 'platform') {
      ;(wc as typeof wc & { platformApis?: unknown }).platformApis = {
        install: (options: unknown) => { installed = options; return () => {} },
      }
    }
    const cleanup = installRadiusCoreSurfaceHostApiBridge(radiusCoreBridgeWebContents(wc))
    let unsubscribe: (() => void) | null = null
    try {
      const received: unknown[] = []
      const api = installed as {
        resolveContext(input: { page: null }): Record<string, unknown>
        invoke(path: string, args: unknown[], context: Record<string, unknown>): Promise<unknown>
        subscribe(path: string, args: unknown[], emit: (payload: unknown) => void, context: Record<string, unknown>): (() => void) | null
      }
      if (transport === 'platform') {
        const context = api.resolveContext({ page: null })
        assert.equal(context.chatConversationId, 'chat:restored')
        unsubscribe = api.subscribe('chat.turnStarted', [], payload => received.push(payload), context)
        await api.invoke('chat.hydrateConversation', [], context)
        assert.equal(reads, 1)
      } else {
        dispatchRaw(RADIUS_CORE_API_SUBSCRIBE_CHANNEL, { subscriptionId: 'chat-events', path: 'chat.turnStarted', args: [] })
      }
      const count = () => transport === 'platform' ? received.length
        : posted.filter(message => message.channel === RADIUS_CORE_API_EVENT_CHANNEL).length
      assert(listener)
      listener({ turnId: 'before' })
      assert.equal(count(), 1)
      setRadiusCoreSurfaceChatConversationScope(wc, null)
      listener({ turnId: 'revoked' })
      assert.equal(count(), 1)
      if (transport === 'platform') {
        const context = api.resolveContext({ page: null })
        assert.equal(context.chatConversationId, null)
        await assert.rejects(() => api.invoke('chat.hydrateConversation', [], context), /bound conversation/)
        assert.equal(reads, 1)
      }
      wc.url = buildChatPageUrl('chat:different')
      setRadiusCoreSurfaceChatConversationScope(wc, 'chat:different')
      listener({ turnId: 'old-after-rebind' })
      assert.equal(count(), 1)
    } finally { unsubscribe?.(); cleanup(); restoreWindow() }
  })
}

test('Radius Core surface host API bridge unsubscribes terminal events from raw IPC', async () => {
  let terminalListener: ((payload: unknown) => void) | null = null
  let unsubscribeCount = 0
  const restoreWindow = installFakeBrowserShell({
    browserShell: {
      projectGit: {},
      terminal: {
        onData: (terminalId: string, listener: (payload: unknown) => void) => {
          assert.equal(terminalId, 'terminal-1')
          terminalListener = listener
          return () => {
            unsubscribeCount += 1
            terminalListener = null
          }
        },
      },
      getSettingsPreferences: async () => ({}),
    },
  })
  try {
    const { wc, posted, dispatchRaw } = createFakeRadiusCoreWebContents(
      buildRadiusCoreExtensionSurfaceUrl('terminal', {
        query: {
          scopeId: 'scope-1',
          conversationId: 'chat:abc',
          terminalInstanceId: 'terminal-1',
        },
      }) ?? '',
    )
    const cleanup = installRadiusCoreSurfaceHostApiBridge(radiusCoreBridgeWebContents(wc))

    dispatchRaw(RADIUS_CORE_API_SUBSCRIBE_CHANNEL, {
      subscriptionId: 'subscription-1',
      path: 'terminal.onData',
      args: ['terminal-1'],
    })
    const emitTerminalData = terminalListener as ((payload: unknown) => void) | null
    assert.ok(emitTerminalData)
    emitTerminalData({ data: 'hello' })

    dispatchRaw(RADIUS_CORE_API_UNSUBSCRIBE_CHANNEL, {
      subscriptionId: 'subscription-1',
    })
    const emitAfterUnsubscribe = terminalListener as ((payload: unknown) => void) | null
    emitAfterUnsubscribe?.({ data: 'after-unsubscribe' })

    assert.equal(unsubscribeCount, 1)
    assert.deepEqual(posted.filter((message) => message.channel === RADIUS_CORE_API_EVENT_CHANNEL), [
      {
        channel: RADIUS_CORE_API_EVENT_CHANNEL,
        payload: {
          subscriptionId: 'subscription-1',
          payload: { data: 'hello' },
        },
      },
    ])

    cleanup()
    assert.equal(unsubscribeCount, 1)
  } finally {
    restoreWindow()
  }
})

test('Radius Core surface host API bridge keeps page-authorized terminal subscriptions alive under a chat host URL', async () => {
  let terminalListener: ((payload: unknown) => void) | null = null
  let unsubscribeCount = 0
  const restoreWindow = installFakeBrowserShell({
    browserShell: {
      projectGit: {},
      terminal: {
        onData: (terminalId: string, listener: (payload: unknown) => void) => {
          assert.equal(terminalId, 'terminal-1')
          terminalListener = listener
          return () => {
            unsubscribeCount += 1
            terminalListener = null
          }
        },
      },
      getSettingsPreferences: async () => ({}),
    },
  })
  try {
    const { wc, posted, dispatchRaw } = createFakeRadiusCoreWebContents(
      buildRadiusCoreExtensionSurfaceUrl('chat', {
        query: { id: 'chat:abc' },
      }) ?? '',
    )
    const cleanup = installRadiusCoreSurfaceHostApiBridge(radiusCoreBridgeWebContents(wc))
    const pageUrl = buildRadiusCoreExtensionSurfaceUrl('terminal', {
      query: {
        scopeId: 'scope-1',
        conversationId: 'chat:abc',
        terminalInstanceId: 'terminal-1',
      },
    }) ?? ''

    dispatchRaw(
      RADIUS_CORE_API_SUBSCRIBE_CHANNEL,
      {
        subscriptionId: 'subscription-1',
        path: 'terminal.onData',
        args: ['terminal-1'],
      },
      { url: pageUrl },
    )
    const emitTerminalData = terminalListener as ((payload: unknown) => void) | null
    assert.ok(emitTerminalData)
    emitTerminalData({ data: 'hello' })
    emitTerminalData({ data: 'still-live' })

    assert.equal(unsubscribeCount, 0)
    assert.deepEqual(posted.filter((message) => message.channel === RADIUS_CORE_API_EVENT_CHANNEL), [
      {
        channel: RADIUS_CORE_API_EVENT_CHANNEL,
        payload: {
          subscriptionId: 'subscription-1',
          payload: { data: 'hello' },
        },
      },
      {
        channel: RADIUS_CORE_API_EVENT_CHANNEL,
        payload: {
          subscriptionId: 'subscription-1',
          payload: { data: 'still-live' },
        },
      },
    ])

    cleanup()
    assert.equal(unsubscribeCount, 1)
  } finally {
    restoreWindow()
  }
})

test('Radius Core display aliases still render the extension-owned contentview', () => {
  assert.match(browserCellContentSource, /\{webContents \? \(/)
  assert.match(browserCellContentSource, /<ContentViewportPane/)
  assert.doesNotMatch(browserCellContentSource, /StartChatSplitSurface/)
  assert.doesNotMatch(browserCellContentSource, /hasActiveChatConversation/)
  assert.doesNotMatch(browserCellContentSource, /shouldShowStartChat/)
  assert.doesNotMatch(browserCellContentSource, /import \{ ChatSplitSurface \}/)
  assert.doesNotMatch(browserCellContentSource, /<ChatSplitSurface/)
  assert.doesNotMatch(browserCellContentSource, /TerminalPopoutSurface/)
})
