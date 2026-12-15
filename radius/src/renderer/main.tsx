type StartupErrorSummary = {
  name?: string
  message: string
  stack?: string
}

const RENDERER_IMPORT_STALL_MS = 8_000

function summarizeStartupError(error: unknown): StartupErrorSummary {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    }
  }
  return { message: String(error) }
}

function startupDebug(event: string, detail: Record<string, unknown> = {}): void {
  const payload = {
    event,
    source: 'renderer',
    at: new Date().toISOString(),
    performanceNowMs: Math.round(performance.now()),
    href: window.location.href,
    readyState: document.readyState,
    hasBrowserShell: Boolean(window.browserShell),
    ...detail,
  }
  try {
    console.info('[browser-shell:startup]', JSON.stringify(payload))
  } catch {
    console.info('[browser-shell:startup]', event, detail)
  }
}

function renderBootstrapFailure(error: unknown): void {
  const appElement = document.getElementById('app')
  if (!appElement) return

  const summary = summarizeStartupError(error)
  appElement.innerHTML = ''
  const shell = document.createElement('main')
  shell.className = 'radius-auth-splash'
  shell.setAttribute('aria-label', 'Radius Browser failed to start')

  const stack = document.createElement('div')
  stack.style.display = 'grid'
  stack.style.gap = '10px'
  stack.style.maxWidth = '560px'
  stack.style.padding = '24px'
  stack.style.color = '#2f3437'
  stack.style.fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
  stack.style.textAlign = 'center'

  const title = document.createElement('div')
  title.textContent = 'Radius could not finish loading.'
  title.style.fontSize = '15px'
  title.style.fontWeight = '600'

  const detail = document.createElement('pre')
  detail.textContent = summary.stack ?? summary.message
  detail.style.margin = '0'
  detail.style.maxHeight = '220px'
  detail.style.overflow = 'auto'
  detail.style.whiteSpace = 'pre-wrap'
  detail.style.textAlign = 'left'
  detail.style.fontSize = '11px'
  detail.style.lineHeight = '1.4'
  detail.style.color = '#586066'

  stack.append(title, detail)
  shell.append(stack)
  appElement.append(shell)
}

async function importStartupModule<T>(label: string, load: () => Promise<T>): Promise<T> {
  try {
    const module = await load()
    startupDebug('renderer:import:resolved', { label })
    return module
  } catch (error) {
    startupDebug('renderer:import:failed', {
      label,
      error: summarizeStartupError(error),
    })
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to import ${label}: ${message}`)
  }
}

startupDebug('renderer:module-start')

window.addEventListener('error', (event) => {
  startupDebug('renderer:window-error', {
    message: event.message,
    filename: event.filename,
    lineno: event.lineno,
    colno: event.colno,
    error: summarizeStartupError(event.error),
  })
})

window.addEventListener('unhandledrejection', (event) => {
  startupDebug('renderer:unhandled-rejection', {
    reason: summarizeStartupError(event.reason),
  })
})

document.addEventListener('readystatechange', () => {
  startupDebug('renderer:document-readystatechange')
})
window.addEventListener('DOMContentLoaded', () => {
  startupDebug('renderer:dom-content-loaded')
})
window.addEventListener('load', () => {
  startupDebug('renderer:window-load')
})

async function bootstrapRenderer(): Promise<void> {
  const startedAt = performance.now()
  const importStallTimer = window.setTimeout(() => {
    startupDebug('renderer:imports:still-pending', {
      elapsedMs: Math.round(performance.now() - startedAt),
      timeoutMs: RENDERER_IMPORT_STALL_MS,
    })
  }, RENDERER_IMPORT_STALL_MS)

  try {
    // This dependency graph must remain independent of every UI adapter and
    // optional product service. A stalled React import cannot own its lifetime.
    const { startWindowSession, isMainOwnedWindow } = await importStartupModule(
      '@renderer/browser-runtime/window-session',
      () => import('@renderer/browser-runtime/window-session'),
    )
    const windowSession = await startWindowSession()
    startupDebug('renderer:window-session-started')

    const { startRadiusWindowBootstrap } = await importStartupModule(
      '@renderer/browser-runtime/radius-window-bootstrap',
      () => import('@renderer/browser-runtime/radius-window-bootstrap'),
    )
    const bootstrapConfiguration = {
      mainOwned: isMainOwnedWindow(),
      nativeShellPreference: import.meta.env.VITE_RADIUS_NATIVE_SHELL,
      nativeSplitControlPreference: import.meta.env.VITE_RADIUS_NATIVE_SPLIT_CONTROL,
    }
    let windowBootstrap: ReturnType<typeof startRadiusWindowBootstrap> | undefined
    const startBootstrap = () => windowBootstrap ??= startRadiusWindowBootstrap(windowSession, bootstrapConfiguration)
    // Native recovery identity is available before application code. A cold
    // host must install its checkpoint before bootstrap providers or writers.
    if (!window.browserShell.hostProductLifecycle.isRecovery) startBootstrap()

    startupDebug('renderer:imports:start')
    const [
      React,
      { createRoot },
      { default: RendererRoot },
      { SentryErrorBoundary },
      { initSentryRenderer },
      { initializeWindowRendererAuthSession },
      { initializeWindowRendererChatHost },
      { initializeWindowRendererChatRuntime },
      { initializeWindowRendererAppearanceApplication },
      { initializeWindowNativeBrowserShellRenderer },
      { installBrowserHarnessCursorBridge },
      { installProductCheckpointStartup },
      { createRadiusProductCheckpointOwner },
      { flushSync },
    ] = await Promise.all([
      importStartupModule('react', () => import('react')),
      importStartupModule('react-dom/client', () => import('react-dom/client')),
      importStartupModule(
        '@renderer/app/renderer-root',
        () => import('@renderer/app/renderer-root'),
      ),
      importStartupModule(
        '@renderer/lib/observability/SentryErrorBoundary',
        () => import('@renderer/lib/observability/SentryErrorBoundary'),
      ),
      importStartupModule(
        '@renderer/lib/observability/sentry-runtime',
        () => import('@renderer/lib/observability/sentry-runtime'),
      ),
      importStartupModule(
        '@renderer/features/auth/renderer-auth-session-store',
        () => import('@renderer/features/auth/renderer-auth-session-store'),
      ),
      importStartupModule(
        '@renderer/features/chat/host/renderer-chat-host-store',
        () => import('@renderer/features/chat/host/renderer-chat-host-store'),
      ),
      importStartupModule(
        '@renderer/features/chat/host/renderer-chat-runtime-service',
        () => import('@renderer/features/chat/host/renderer-chat-runtime-service'),
      ),
      importStartupModule(
        '@renderer/shared/appearance/renderer-appearance-application-service',
        () => import(
          '@renderer/shared/appearance/renderer-appearance-application-service'
        ),
      ),
      importStartupModule(
        '@renderer/features/native-shell/native-browser-shell-renderer-bootstrap',
        () => import(
          '@renderer/features/native-shell/native-browser-shell-renderer-bootstrap'
        ),
      ),
      importStartupModule(
        '@renderer/features/browser-harness/browser-harness-cursor-registry',
        () => import(
          '@renderer/features/browser-harness/browser-harness-cursor-registry'
        ),
      ),
      importStartupModule(
        '@renderer/shared/styles/browser-shell.css',
        () => import('@renderer/shared/styles/browser-shell.css'),
      ),
      importStartupModule('@renderer/browser-runtime/product-checkpoint-startup',
        () => import('@renderer/browser-runtime/product-checkpoint-startup')),
      importStartupModule('@renderer/browser-runtime/radius-product-checkpoint-owner',
        () => import('@renderer/browser-runtime/radius-product-checkpoint-owner')),
      importStartupModule('react-dom', () => import('react-dom')),
    ]).then(([
      React,
      reactDomClient,
      RendererRoot,
      sentryBoundary,
      sentryRuntime,
      authSessionStore,
      chatHostStore,
      chatRuntimeService,
      appearanceApplicationService,
      nativeShellRendererBootstrap,
      cursorRegistry,
      _styles,
      productCheckpointStartup,
      radiusCheckpointOwner,
      reactDom,
    ]) => [
      React,
      reactDomClient,
      RendererRoot,
      sentryBoundary,
      sentryRuntime,
      authSessionStore,
      chatHostStore,
      chatRuntimeService,
      appearanceApplicationService,
      nativeShellRendererBootstrap,
      cursorRegistry,
      productCheckpointStartup,
      radiusCheckpointOwner,
      reactDom,
    ] as const)
    window.clearTimeout(importStallTimer)
    startupDebug('renderer:imports:resolved', {
      elapsedMs: Math.round(performance.now() - startedAt),
    })

    initSentryRenderer()
    startupDebug('renderer:sentry-initialized')

    const appElement = document.getElementById('app')
    if (!appElement) throw new Error('Missing #app root for host renderer')
    // Main already owns observation; its renderer projection is lazy. Start it
    // at product attachment, before recovery reads or mounted-service waits.
    // Scheduling React cannot guarantee an adapter has started it yet.
    windowSession.start()
    const root = createRoot(appElement)
    const application = React.createElement(
      SentryErrorBoundary,
      { boundaryName: 'host-renderer' },
      React.createElement(RendererRoot),
    )
    const mountProduct = async (signal: AbortSignal) => {
      signal.throwIfAborted()
      root.render(application)
      if (isMainOwnedWindow()) await windowSession.whenApplicationServicesRetained('radius-content', signal)
      signal.throwIfAborted()
    }
    const startProduct = async (signal: AbortSignal) => {
      signal.throwIfAborted()
      startBootstrap()
      initializeWindowRendererAuthSession()
      startupDebug('renderer:auth-session-initialized')
      initializeWindowRendererChatHost()
      startupDebug('renderer:chat-host-initialized')
      initializeWindowRendererChatRuntime()
      startupDebug('renderer:chat-runtime-initialized')
      initializeWindowRendererAppearanceApplication()
      startupDebug('renderer:appearance-application-initialized')

      installBrowserHarnessCursorBridge()
      startupDebug('renderer:browser-harness-cursor-initialized')

      await initializeWindowNativeBrowserShellRenderer({
        allowLegacyReactFallback: window.browserShell.isTestBridgeEnabled,
        nativeShellPreference: import.meta.env.VITE_RADIUS_NATIVE_SHELL,
        nativeSplitControlPreference: import.meta.env.VITE_RADIUS_NATIVE_SPLIT_CONTROL,
      })
      signal.throwIfAborted()
      startupDebug('renderer:native-shell-initialized')

      if (window.browserShell.isAgentHarnessEnabled) {
        const { installRendererAgentHarnessBridge } = await import(
          '@renderer/features/browser-harness/renderer-agent-harness-bridge'
        )
        signal.throwIfAborted()
        installRendererAgentHarnessBridge()
      }
      startupDebug('renderer:root-render-start')
      await mountProduct(signal)
    }
    const lifecycle = installProductCheckpointStartup(window.browserShell.hostProductLifecycle,
      createRadiusProductCheckpointOwner({
        session: windowSession,
        bootstrap: () => windowBootstrap,
        readScope: async () => (await window.browserShell.profiles.getCurrentProfile()).hostCheckpointScope ?? null,
        start: startProduct,
        // This is a checkpoint barrier, never an input-path render. Effect
        // cleanup must finish before retained producers can be stopped.
        unmount: () => flushSync(() => root.render(null)),
        mount: mountProduct,
      }))
    window.addEventListener('unload', () => lifecycle.dispose(), { once: true })
    await lifecycle.start()
    if (window.browserShell.isTestBridgeEnabled) {
      Object.defineProperty(window, '__radiusTestUiAdapter', {
        configurable: true, value: (mounted: boolean) => root.render(mounted ? application : null),
      })
    }
    startupDebug('renderer:root-render-scheduled')
    queueMicrotask(() => {
      startupDebug('renderer:microtask-after-root-render')
    })
    requestAnimationFrame(() => {
      startupDebug('renderer:first-animation-frame', {
        appElementChildCount: appElement.childElementCount,
        bodyChildCount: document.body.childElementCount,
      })
    })
  } catch (error) {
    window.clearTimeout(importStallTimer)

    startupDebug('renderer:bootstrap:failed', {
      elapsedMs: Math.round(performance.now() - startedAt),
      error: summarizeStartupError(error),
    })
    console.error('[browser-shell:startup] renderer bootstrap failed', error)
    renderBootstrapFailure(error)
  }
}

void bootstrapRenderer()
