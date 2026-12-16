import { chatCreationSeed } from './creation-bootstrap'
/**
 * Chat surface boot entry — the only JavaScript on the critical
 * first-paint path of the Radius newtab (the radius-core chat surface).
 *
 * Responsibilities, in order:
 *   1. Pull in the page stylesheet (extracted to CSS at build time, so it
 *      still loads as a <link> before first paint).
 *   2. Buffer any errors thrown before Sentry initializes in the app chunk.
 *   3. Paint the boot shell: canvas, glows, greeting logo and a real,
 *      focused composer placeholder that buffers keystrokes (see
 *      `boot-shell.ts` / `prelaunch-composer.ts`).
 *   4. Kick off the dynamic import of the full chat app (`./main`), which
 *      self-renders into #app and dismisses the shell once its TipTap
 *      composer has adopted the buffered input.
 *
 * Everything heavy (React, TipTap, chat-ui, xterm, Sentry, provider SDKs)
 * lives behind the `import('./main')` boundary.
 */

import '@renderer/shared/styles/browser-shell.css'

import {
  hasInitialChatComposerFocus,
  parseChatPageUrl,
  parseSubagentPageUrl,
  stripInitialChatComposerFocus,
} from '@shared/chat/chat-url'
import {
  cacheNewtabPresentationSeed,
  clearStagedNewtabPresentationSeed,
  readCachedNewtabPresentationSeed,
  readStagedNewtabPresentationSeed,
  readNewtabPresentationSeedFromUrl,
  selectNewtabPresentationSeed,
  stripNewtabPresentationSeedFromUrl,
  type NewtabPresentationSeed,
} from '@shared/internal-pages/newtab-presentation-seed'
import { applyInternalPagePrivateState } from '@renderer/lib/internal-pages/theme'
import { readChatRuntimePresentation } from '@shared/chat/chat-runtime-presentation-memory'
import type { ChatBootRuntime } from './chat-boot-runtime'

import { mountChatBootShell } from './boot-shell'
import { initialProjectAttachmentSource, parseProjectAttachmentFromQuery } from '../newtab/project-attachment-seed'
import { chatBootstrapSnapshot } from './bootstrap-snapshot'
import { chatPageContextBootstrap } from './page-context-bootstrap'
import { pageContextForChat } from '@shared/chat/chat-page-context'
import { dismissPrelaunchBootShell, isPrelaunchBootShellDismissed } from './prelaunch-composer'

// If the app never signals handoff (crash before the composer mounts,
// benchmark-like routes, "chat not found"), reveal whatever the app managed
// to render rather than keeping the shell on screen.
const BOOT_SHELL_FORCE_DISMISS_MS = 3000

type ChatBootErrorEntry = {
  message: string
  stack?: string
  source: 'error' | 'unhandledrejection'
  timestamp: number
}

// Buffered for `main.tsx` to flush into Sentry after initSentryRenderer().
const bootErrors: ChatBootErrorEntry[] = []
;(window as Window & { __radiusChatBootErrors?: ChatBootErrorEntry[] }).__radiusChatBootErrors = bootErrors

function recordBootError(entry: ChatBootErrorEntry): void {
  if (bootErrors.length >= 20) return
  bootErrors.push(entry)
}

window.addEventListener('error', (event) => {
  recordBootError({
    message: event.message || String(event.error ?? 'Unknown boot error'),
    stack: event.error instanceof Error ? event.error.stack : undefined,
    source: 'error',
    timestamp: Date.now(),
  })
})

window.addEventListener('unhandledrejection', (event) => {
  const reason: unknown = event.reason
  recordBootError({
    message: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
    source: 'unhandledrejection',
    timestamp: Date.now(),
  })
})

// Scope the page-level CSS variables before the shell paints (main.tsx sets
// this again; both are idempotent).
document.documentElement.dataset.page = 'chat'

let presentationSeedStorage: Storage | null = null
try {
  presentationSeedStorage = window.localStorage
} catch {
  presentationSeedStorage = null
}

const anyUrlPresentationSeed = readNewtabPresentationSeedFromUrl(window.location.href)
// A tab-scoped seed is this chat's own runtime. It must not take part in the
// shared new-chat default below, which is cached for the next new tab.
const tabScopedUrlSeed = anyUrlPresentationSeed?.runtime.scope === 'tab' ? anyUrlPresentationSeed : null
const urlPresentationSeed = tabScopedUrlSeed ? null : anyUrlPresentationSeed
const initialComposerFocus = hasInitialChatComposerFocus(window.location.href)
const stagedPresentationSeed = readStagedNewtabPresentationSeed(
  presentationSeedStorage,
  { profileId: urlPresentationSeed?.profile.id },
)
const cachedPresentationSeed = readCachedNewtabPresentationSeed(presentationSeedStorage)
const inheritedRuntimeSeed = chatCreationSeed?.runtimeInherited === true && urlPresentationSeed !== null
const selectedPresentationSeed = inheritedRuntimeSeed
  ? { seed: urlPresentationSeed, source: 'url' as const }
  : selectNewtabPresentationSeed({
  urlSeed: urlPresentationSeed,
  stagedSeed: stagedPresentationSeed,
  cachedSeed: cachedPresentationSeed,
})
// With nothing shared to fall back on, the tab's own seed still supplies the profile.
const presentationSeed = selectedPresentationSeed.seed ?? tabScopedUrlSeed
if (!inheritedRuntimeSeed && stagedPresentationSeed && selectedPresentationSeed.source === 'url') {
  clearStagedNewtabPresentationSeed(presentationSeedStorage, stagedPresentationSeed.generation)
}
if (presentationSeed && !inheritedRuntimeSeed && presentationSeed !== tabScopedUrlSeed) {
  cacheNewtabPresentationSeed(presentationSeedStorage, presentationSeed)
}
;(window as Window & { __radiusNewtabPresentationSeed?: NewtabPresentationSeed })
  .__radiusNewtabPresentationSeed = presentationSeed ?? undefined
// An existing chat repaints the runtime it last presented. The seed above is
// the shared new-chat default: restored tabs are born from it (or from the
// cache) before their host can report the chat's own model.
const bootChatId = parseChatPageUrl(window.location.href)
const chatBootRuntime: ChatBootRuntime | null = (() => {
  // The host knows this chat's runtime now; what the page remembers may be older.
  if (tabScopedUrlSeed) return { chatId: bootChatId, runtime: tabScopedUrlSeed.runtime }
  if (!bootChatId || inheritedRuntimeSeed) return null
  const runtime = readChatRuntimePresentation(presentationSeedStorage, bootChatId)
  return runtime ? { chatId: bootChatId, runtime } : null
})()
;(window as Window & { __radiusChatBootRuntime?: ChatBootRuntime })
  .__radiusChatBootRuntime = chatBootRuntime ?? undefined
applyInternalPagePrivateState(presentationSeed?.profile.offTheRecord === true)

if (anyUrlPresentationSeed || initialComposerFocus) {
  const cleanUrl = stripInitialChatComposerFocus(
    stripNewtabPresentationSeedFromUrl(window.location.href),
  )
  if (cleanUrl !== window.location.href) {
    try {
      window.history.replaceState(window.history.state, '', cleanUrl)
    } catch {
      // The presentation seed is already cached; URL cleanup is cosmetic.
    }
  }
}

// Mirrors isChatRenderBenchmarkMode in ./chat-render-benchmark.tsx without
// importing it (that module drags the transcript/render graph into the
// critical chunk). The benchmark page has no composer, so no shell.
function isChatRenderBenchmarkUrl(): boolean {
  try {
    const url = new URL(window.location.href)
    return (
      url.searchParams.get('benchmark') === 'render'
      || url.searchParams.get('chatRenderBenchmark') === '1'
    )
  } catch {
    return false
  }
}

// Child pages never mount a composer, including during the initial bundle load.
const isSubagentPage = parseSubagentPageUrl(window.location.href) !== null
if (isChatRenderBenchmarkUrl() || isSubagentPage) {
  dismissPrelaunchBootShell()
} else {
  // A new page-chat split already has an id, but its birth seed identifies it
  // as a pristine start surface. Only existing conversations wait at the
  // bottom for their transcript; boot and React must make the same decision.
  mountChatBootShell({
    creationSeed: chatCreationSeed,
    projectAttachment: parseProjectAttachmentFromQuery(initialProjectAttachmentSource(null, window.location.search)),
    initialComposerFocus,
    startSurface: chatPageContextBootstrap.read().fresh || parseChatPageUrl(window.location.href) === null,
    presentationSeed,
    chatId: bootChatId,
    chatRuntime: chatBootRuntime?.runtime,
    pageContext: pageContextForChat(chatPageContextBootstrap.read().seed,
      parseChatPageUrl(window.location.href), chatPageContextBootstrap.read().dismissedPageContextId),
    onRemovePageContext: chatPageContextBootstrap.dismiss,
  })
}

const connectBootstrapSnapshot = () => chatBootstrapSnapshot.connect(
  window.contentViewPage,
  parseChatPageUrl(window.location.href),
  presentationSeed?.generation ?? null,
)
if (!isSubagentPage) {
  window.addEventListener('electron-contentview-page-ready', connectBootstrapSnapshot, { once: true })
  connectBootstrapSnapshot()
}

if (bootChatId && !isSubagentPage && !isChatRenderBenchmarkUrl() && !chatPageContextBootstrap.read().fresh) {
  void import('./open-transcript').then(({ openTranscript }) => openTranscript(bootChatId))
}

// Start fetching/parsing the app immediately behind first paint. The build
// also emits a <link rel="modulepreload"> for this chunk so the fetch begins
// during HTML parse.
import('./main')
  .then(() => {
    window.setTimeout(() => {
      if (isPrelaunchBootShellDismissed()) return
      console.warn('[radius-chat-boot] composer handoff did not complete; force-dismissing boot shell')
      dismissPrelaunchBootShell()
    }, BOOT_SHELL_FORCE_DISMISS_MS)
  })
  .catch((error) => {
    console.error('[radius-chat-boot] failed to load the chat app module', error)
    dismissPrelaunchBootShell()
  })
