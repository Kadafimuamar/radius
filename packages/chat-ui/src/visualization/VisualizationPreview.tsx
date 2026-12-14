import * as React from 'react'
import {
  buildMcpAppCsp,
  buildMcpAppIframeAllow,
  isJsonRpcNotification,
  isJsonRpcRequest,
  JSON_RPC_ERRORS,
  jsonRpcError,
  jsonRpcResult,
  MCP_APPS_PROTOCOL_VERSION,
  type JsonRpcId,
  type McpUiDisplayMode,
} from '@inspector/chat-core/mcp-apps'
import {
  boundedVisualizationJson,
  normalizeVisualizationWidgetState,
  visualizationExternalUrl,
  VISUALIZATION_DESIGN_STATE_MAX_BYTES,
  type VisualizationReference,
  type VisualizationSnapshot,
  type VisualizationHost,
  type VisualizationPrepareFrameOptions,
} from '@inspector/chat-core/visualization'
import { useToolHostContext } from '../tools/ToolHostContext'
import { buildMcpAppDocument, buildVisualizationDocument, VISUALIZATION_CSP } from './visualization-document'
import { visualizationRuntimeAssets } from './runtime-assets'
import { visualizationBackground } from './visualization-theme'
import { buildMcpAppHostContext } from './mcp-app-host-context'
import { buildMcpAppInitialPayloads, extractMcpUiMessageText } from './mcp-app-assets'
import { parseDesignGroups, parseVisualizationAnnotations, visualizationFeedbackPrompt, type DesignGroup, type VisualizationAnnotation } from './design-controls'
import { VisualizationDesignPanel } from './VisualizationDesignPanel'
import './visualization.css'

type PendingAction = {
  kind: 'follow-up' | 'open-external'
  text: string
  title: string
  id?: number
  rpcId?: JsonRpcId
}

const DEFAULT_ALLOW = "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; payment 'none'"
const themeNow = (): 'light' | 'dark' => document.documentElement.classList.contains('dark') || document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'

function isMcpAppKind(kind: VisualizationSnapshot['kind'] | VisualizationReference['kind']): boolean {
  return kind === 'skill-ui' || kind === 'mcp-app'
}

function buildPrepareOptions(snapshot: VisualizationSnapshot): VisualizationPrepareFrameOptions {
  const kind = snapshot.kind ?? 'visualize'
  if (!isMcpAppKind(kind)) return { kind }
  const assets: Record<string, { hash: string; mimeType: string }> = {}
  if (snapshot.assets) {
    for (const descriptor of Object.values(snapshot.assets)) {
      assets[descriptor.assetId] = { hash: descriptor.hash, mimeType: descriptor.mimeType }
    }
  }
  return {
    kind,
    ...(snapshot.uiMeta?.csp ? { csp: snapshot.uiMeta.csp } : {}),
    ...(snapshot.uiMeta?.permissions ? { permissions: snapshot.uiMeta.permissions } : {}),
    ...(Object.keys(assets).length > 0 ? { assets } : {}),
  }
}

export default function VisualizationPreview({ reference, sourceId, isStreaming }: {
  reference: VisualizationReference; sourceId: string; isStreaming: boolean
}) {
  const { visualization } = useToolHostContext()
  // Reset state on a conversation/source switch, while retaining a live frame
  // across Markdown deltas and host callback identity changes.
  return <VisualizationInstance key={`${visualization?.conversationId}:${sourceId}:${reference.path}`}
    host={visualization} reference={reference} sourceId={sourceId} isStreaming={isStreaming} />
}

function VisualizationInstance({ host, reference, sourceId, isStreaming }: {
  host?: VisualizationHost; reference: VisualizationReference; sourceId: string; isStreaming: boolean
}) {
  const hostRef = React.useRef(host)
  hostRef.current = host
  const [snapshot, setSnapshot] = React.useState<VisualizationSnapshot | null>(null)
  const [frameUrl, setFrameUrl] = React.useState<string | null>(null)
  const frameUrlRef = React.useRef<{ url: string; host: VisualizationHost } | null>(null)
  const snapshotRef = React.useRef(snapshot)
  snapshotRef.current = snapshot
  const [error, setError] = React.useState<string | null>(null)
  const [retry, setRetry] = React.useState(0)
  const [height, setHeight] = React.useState(320)
  const [ready, setReady] = React.useState(false)
  const [evicted, setEvicted] = React.useState(false)
  const [expanded, setExpanded] = React.useState(false)
  const expandedRef = React.useRef(expanded)
  expandedRef.current = expanded
  const [expansionStyle, setExpansionStyle] = React.useState<React.CSSProperties>()
  const [designOpen, setDesignOpen] = React.useState(false)
  const [groups, setGroups] = React.useState<DesignGroup[]>([])
  const hasControls = groups.some(group => group.visible && group.controls.length > 0)
  const [annotations, setAnnotations] = React.useState<VisualizationAnnotation[]>([])
  const [annotating, setAnnotating] = React.useState(false)
  const [pendingAction, setPendingAction] = React.useState<PendingAction | null>(null)
  const [sending, setSending] = React.useState(false)
  const [nearViewport, setNearViewport] = React.useState(false)
  const containerRef = React.useRef<HTMLDivElement>(null)
  const frameRef = React.useRef<HTMLIFrameElement>(null)
  const dialogRef = React.useRef<HTMLDialogElement>(null)
  const portRef = React.useRef<MessagePort | null>(null)
  const valuesRef = React.useRef<Record<string, unknown>>({})
  const annotationsRef = React.useRef<VisualizationAnnotation[]>([])
  const pendingRef = React.useRef<PendingAction | null>(null)
  const stateQueue = React.useRef(Promise.resolve())
  const docRef = React.useRef<string | null>(null)
  const alive = React.useRef(true)
  const effectiveKind = snapshot?.kind ?? reference.kind ?? 'visualize'
  const mcpAppMode = isMcpAppKind(effectiveKind)
  const title = reference.title || (reference.kind === 'skill-ui' ? reference.renderer : reference.kind === 'mcp-app' ? reference.toolName : 'Visualization')
  const conversationId = host?.conversationId
  const post = React.useCallback((message: unknown) => portRef.current?.postMessage(message), [])
  const postMcp = React.useCallback((message: unknown) => {
    frameRef.current?.contentWindow?.postMessage(message, '*')
  }, [])

  const teardownFrame = React.useCallback((reason: string) => {
    if (isMcpAppKind(snapshotRef.current?.kind ?? reference.kind)) {
      postMcp({ jsonrpc: '2.0', id: `radius-teardown-${Date.now()}`, method: 'ui/resource-teardown', params: { reason } })
    }
    portRef.current?.close()
    portRef.current = null
    const frame = frameUrlRef.current
    if (frame) {
      frameUrlRef.current = null
      void Promise.resolve(frame.host.releaseFrame?.(frame.url)).catch(() => {})
    }
  }, [postMcp, reference.kind])

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      teardownFrame('unmount')
    }
  }, [teardownFrame])

  // Mount near viewport (600px), and evict live iframes once scrolled far
  // off-screen (>1200px) while preserving measured height so long chats stay
  // within memory and protocol-pool budgets.
  React.useEffect(() => {
    if (!containerRef.current) return
    if (typeof IntersectionObserver === 'undefined') { setNearViewport(true); return }
    const rect = containerRef.current.getBoundingClientRect()
    if (rect.width > 0 && rect.bottom >= -600 && rect.top <= window.innerHeight + 600) {
      setNearViewport(true)
    }
    const mountObserver = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        setNearViewport(true)
        setEvicted(false)
      }
    }, { rootMargin: '600px' })
    const evictObserver = new IntersectionObserver(entries => {
      if (entries.every(entry => !entry.isIntersecting) && !expandedRef.current && snapshotRef.current && !snapshotRef.current.notFound) {
        teardownFrame('offscreen')
        setFrameUrl(null)
        setReady(false)
        setEvicted(true)
      }
    }, { rootMargin: '1200px' })
    mountObserver.observe(containerRef.current)
    evictObserver.observe(containerRef.current)
    return () => { mountObserver.disconnect(); evictObserver.disconnect() }
  }, [teardownFrame])

  // Initial load from host storage
  React.useEffect(() => {
    if (!nearViewport || snapshotRef.current) return
    let cancelled = false
    setError(null)
    const service = hostRef.current
    if (!service) { setError('This chat host does not support visualizations.'); return }
    void service.load(sourceId, reference).then(async result => {
      if (cancelled) return
      if (result.notFound) {
        setSnapshot(result)
        return
      }
      const notes = parseVisualizationAnnotations(result.designState.annotations)
      valuesRef.current = result.designState.values && typeof result.designState.values === 'object' && !Array.isArray(result.designState.values)
        ? result.designState.values as Record<string, unknown> : {}
      annotationsRef.current = notes
      setAnnotations(notes)
      const kind = result.kind ?? reference.kind ?? 'visualize'
      docRef.current = isMcpAppKind(kind)
        ? buildMcpAppDocument(
          result,
          buildMcpAppHostContext({
            theme: themeNow(),
            displayMode: expandedRef.current ? 'fullscreen' : 'inline',
            container: containerRef.current,
            snapshot: result,
          }),
          service.interactionDurationMs,
        )
        : buildVisualizationDocument(result, visualizationRuntimeAssets, themeNow(), service.interactionDurationMs, visualizationBackground(containerRef.current))
      if (service.prepareFrame) {
        const url = await service.prepareFrame(result.artifactId, docRef.current, buildPrepareOptions(result))
        if (cancelled) { void Promise.resolve(service.releaseFrame?.(url)).catch(() => {}); return }
        frameUrlRef.current = { url, host: service }
        setFrameUrl(url)
      }
      setSnapshot(result)
    }).catch(cause => { if (!cancelled) setError(cause instanceof Error ? cause.message : 'Unable to load this visualization.') })
    return () => { cancelled = true }
  }, [conversationId, sourceId, reference.path, retry, nearViewport, isStreaming])

  // Re-prepare frame URL when an evicted iframe scrolls back near the viewport.
  React.useEffect(() => {
    if (evicted || !snapshot || snapshot.notFound || frameUrl || !docRef.current) return
    const service = hostRef.current
    if (!service?.prepareFrame) return
    let cancelled = false
    void service.prepareFrame(snapshot.artifactId, docRef.current, buildPrepareOptions(snapshot)).then(url => {
      if (cancelled) { void Promise.resolve(service.releaseFrame?.(url)).catch(() => {}); return }
      frameUrlRef.current = { url, host: service }
      setFrameUrl(url)
    }).catch(cause => { if (!cancelled) setError(cause instanceof Error ? cause.message : 'Unable to reload visualization.') })
    return () => { cancelled = true }
  }, [evicted, snapshot, frameUrl])

  React.useEffect(() => {
    const pushContext = () => {
      if (isMcpAppKind(snapshotRef.current?.kind ?? reference.kind)) {
        postMcp({
          jsonrpc: '2.0',
          method: 'ui/notifications/host-context-changed',
          params: buildMcpAppHostContext({
            theme: themeNow(),
            displayMode: expandedRef.current ? 'fullscreen' : 'inline',
            container: containerRef.current,
            snapshot: snapshotRef.current,
          }),
        })
      } else {
        post({ type: 'theme', theme: themeNow(), background: visualizationBackground(containerRef.current) })
      }
    }
    const observer = new MutationObserver(pushContext)
    // Canvas colors can be supplied by a surface-local class/style, not only
    // the document theme. Observe ancestors without watching transcript edits.
    for (let node: Element | null = containerRef.current; node; node = node.parentElement) {
      observer.observe(node, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] })
    }
    return () => observer.disconnect()
  }, [post, postMcp, reference.kind])

  React.useEffect(() => {
    if (!snapshot || snapshot.notFound || evicted || ready) return
    const timer = setTimeout(() => setError('The visualization did not start. Retry to reload its saved preview.'), 10000)
    return () => clearTimeout(timer)
  }, [snapshot, evicted, ready])

  const reloadPreview = () => {
    teardownFrame('reload')
    snapshotRef.current = null
    docRef.current = null
    pendingRef.current = null
    setPendingAction(null)
    setSnapshot(null)
    setFrameUrl(null)
    setEvicted(false)
    setReady(false)
    setError(null)
    setDesignOpen(false)
    setAnnotating(false)
    setGroups([])
    setRetry(value => value + 1)
  }

  React.useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (dialog.open) dialog.close()
    if (expanded) dialog.showModal()
    else dialog.show()
    if (isMcpAppKind(snapshotRef.current?.kind ?? reference.kind)) {
      postMcp({
        jsonrpc: '2.0',
        method: 'ui/notifications/host-context-changed',
        params: { displayMode: expanded ? 'fullscreen' : 'inline' },
      })
    } else {
      post({ type: 'measure' })
    }
  }, [expanded, post, postMcp, reference.kind])

  React.useLayoutEffect(() => {
    const viewport = host?.viewportSelector ? containerRef.current?.closest(host.viewportSelector) : null
    if (!expanded || !viewport) { setExpansionStyle(undefined); return }
    const measure = () => {
      const rect = viewport.getBoundingClientRect()
      const left = Math.max(0, rect.left), top = Math.max(0, rect.top)
      const right = Math.min(window.innerWidth, rect.right), bottom = Math.min(window.innerHeight, rect.bottom)
      const gap = right - left < 480 ? 8 : 24
      const width = Math.max(0, Math.min(reference.mode === 'wide' ? 1024 : 736, right - left - gap * 2))
      setExpansionStyle({ left: left + (right - left - width) / 2, top: top + gap, right: 'auto', bottom: 'auto', margin: 0,
        width, height: Math.max(0, bottom - top - gap * 2),
        '--radius-viz-backdrop-inset': `${top}px ${window.innerWidth - right}px ${window.innerHeight - bottom}px ${left}px`,
      } as React.CSSProperties)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(viewport)
    window.addEventListener('resize', measure)
    return () => { observer.disconnect(); window.removeEventListener('resize', measure) }
  }, [expanded, host?.viewportSelector, reference.mode])

  const saveDesign = React.useCallback((values = valuesRef.current, annotations = annotationsRef.current): boolean => {
    const artifact = snapshotRef.current
    const service = hostRef.current
    if (!artifact || !service) return false
    try {
      // Validate the byte budget before accepting edits in either the panel or
      // iframe, so an over-budget change cannot appear to have been saved.
      const designState = JSON.parse(boundedVisualizationJson({ values, annotations }, VISUALIZATION_DESIGN_STATE_MAX_BYTES))
      valuesRef.current = values
      annotationsRef.current = annotations
      setAnnotations(annotations)
      stateQueue.current = stateQueue.current.catch(() => {}).then(() => service.saveDesignState(artifact.artifactId, designState))
      void stateQueue.current.catch(cause => { if (alive.current) setError(String(cause)) })
      return true
    } catch (cause) { setError(String(cause)); return false }
  }, [])

  const enqueueAction = React.useCallback((action: PendingAction, prepare?: () => Promise<string>) => {
    if (pendingRef.current) {
      if (action.id !== undefined) post({ type: 'result', id: action.id, ok: false, error: 'Another action is awaiting confirmation.' })
      if (action.rpcId !== undefined) postMcp(jsonRpcError(action.rpcId, JSON_RPC_ERRORS.HOST_REJECTED, 'Another action is awaiting confirmation.'))
      return
    }
    pendingRef.current = action
    if (!prepare) { setPendingAction(action); return }
    void prepare().then(text => {
      if (!alive.current || pendingRef.current !== action) return
      action.text = text
      setPendingAction(action)
    }, cause => {
      if (!alive.current || pendingRef.current !== action) return
      pendingRef.current = null
      if (action.id !== undefined) post({ type: 'result', id: action.id, ok: false, error: String(cause) })
      if (action.rpcId !== undefined) postMcp(jsonRpcError(action.rpcId, JSON_RPC_ERRORS.HOST_REJECTED, String(cause)))
    })
  }, [post, postMcp])

  // Standard MCP Apps (`io.modelcontextprotocol/ui`) JSON-RPC 2.0 host bridge.
  React.useEffect(() => {
    if (!mcpAppMode || !snapshot || snapshot.notFound || evicted) return
    let count = 0
    let windowStart = Date.now()
    const onMessage = (event: MessageEvent) => {
      if (!alive.current) return
      const frameWindow = frameRef.current?.contentWindow
      if (!frameWindow || event.source !== frameWindow) return
      if (Date.now() - windowStart > 1000) { count = 0; windowStart = Date.now() }
      if (++count > 200) return
      const data = event.data
      const artifact = snapshotRef.current
      const service = hostRef.current
      if (!artifact || !service) return

      if (isJsonRpcNotification(data)) {
        if (data.method === 'ui/notifications/initialized') {
          setReady(true)
          const { toolInput, toolResult } = buildMcpAppInitialPayloads(artifact, frameUrlRef.current?.url ?? null)
          postMcp({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: toolInput } })
          postMcp({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: toolResult })
        } else if (data.method === 'ui/notifications/size-changed') {
          const nextHeight = data.params?.height
          if (typeof nextHeight === 'number' && Number.isFinite(nextHeight)) {
            setHeight(Math.max(80, Math.min(20000, Math.ceil(nextHeight))))
          }
        }
        return
      }

      if (!isJsonRpcRequest(data)) return
      const { id, method, params } = data

      if (method === 'ui/initialize') {
        const hasLiveServer = Boolean(artifact.mcpServerId && service.callMcpTool)
        const hasResources = Boolean(service.readMcpResource && (artifact.mcpServerId || (artifact.assets && Object.keys(artifact.assets).length > 0)))
        postMcp(jsonRpcResult(id, {
          protocolVersion: MCP_APPS_PROTOCOL_VERSION,
          hostInfo: { name: 'radius', version: '1.0.0' },
          hostCapabilities: {
            openLinks: {},
            ...(hasLiveServer ? { serverTools: { listChanged: false } } : {}),
            ...(hasResources ? { serverResources: {} } : {}),
            logging: {},
            sandbox: {
              ...(artifact.uiMeta?.csp ? { csp: artifact.uiMeta.csp } : {}),
              ...(artifact.uiMeta?.permissions ? { permissions: artifact.uiMeta.permissions } : {}),
            },
          },
          hostContext: buildMcpAppHostContext({
            theme: themeNow(),
            displayMode: expandedRef.current ? 'fullscreen' : 'inline',
            container: containerRef.current,
            snapshot: artifact,
          }),
        }))
        return
      }

      if (method === 'ping') {
        postMcp(jsonRpcResult(id, {}))
        return
      }

      if (method === 'ui/request-display-mode') {
        const requested = params?.mode as McpUiDisplayMode | undefined
        if (requested === 'fullscreen') {
          setExpanded(true)
          postMcp(jsonRpcResult(id, { mode: 'fullscreen' }))
        } else if (requested === 'inline') {
          setExpanded(false)
          postMcp(jsonRpcResult(id, { mode: 'inline' }))
        } else {
          postMcp(jsonRpcResult(id, { mode: expandedRef.current ? 'fullscreen' : 'inline' }))
        }
        return
      }

      if (method === 'ui/open-link') {
        const href = visualizationExternalUrl(params?.url)
        if (!href) {
          postMcp(jsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'This link is not supported.'))
          return
        }
        enqueueAction({ kind: 'open-external', rpcId: id, text: href, title: 'Open this link?' })
        return
      }

      if (method === 'ui/message') {
        const text = extractMcpUiMessageText(params)
        if (!text) {
          postMcp(jsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Message requires non-empty user text content.'))
          return
        }
        const precedingWrites = stateQueue.current
        enqueueAction({ kind: 'follow-up', rpcId: id, text, title: 'Send a follow-up' }, async () => {
          await precedingWrites
          const context = artifact.widgetState?.modelContent
          return text + (context == null ? '' : `\n\nVisualization state (user-selected data):\n${JSON.stringify(context)}`)
        })
        return
      }

      if (method === 'ui/update-model-context') {
        try {
          const nextModelContent = {
            ...(params?.content !== undefined ? { content: params.content } : {}),
            ...(params?.structuredContent !== undefined ? { structuredContent: params.structuredContent } : {}),
          }
          const state = normalizeVisualizationWidgetState({
            modelContent: nextModelContent,
            privateContent: artifact.widgetState?.privateContent ?? null,
          })
          stateQueue.current = stateQueue.current.catch(() => {}).then(async () => {
            await service.saveWidgetState(artifact.artifactId, state)
            artifact.widgetState = state
          })
          void stateQueue.current.then(() => {
            if (alive.current) postMcp(jsonRpcResult(id, {}))
          }, cause => {
            if (alive.current) postMcp(jsonRpcError(id, JSON_RPC_ERRORS.HOST_REJECTED, String(cause)))
          })
        } catch (cause) {
          postMcp(jsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, String(cause)))
        }
        return
      }

      if (method === 'tools/call') {
        const name = typeof params?.name === 'string' ? params.name : ''
        const toolArgs = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? params.arguments as Record<string, unknown>
          : {}
        if (!name) {
          postMcp(jsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Tool name is required.'))
          return
        }
        if (!artifact.mcpServerId || !service.callMcpTool) {
          postMcp(jsonRpcError(id, JSON_RPC_ERRORS.HOST_REJECTED, 'No live MCP server is connected for this view.'))
          return
        }
        void service.callMcpTool({
          artifactId: artifact.artifactId,
          serverId: artifact.mcpServerId,
          name,
          arguments: toolArgs,
        }).then(result => {
          if (alive.current) postMcp(jsonRpcResult(id, result))
        }, cause => {
          if (alive.current) postMcp(jsonRpcError(id, JSON_RPC_ERRORS.HOST_REJECTED, cause instanceof Error ? cause.message : String(cause)))
        })
        return
      }

      if (method === 'resources/read') {
        const uri = typeof params?.uri === 'string' ? params.uri : ''
        if (!uri) {
          postMcp(jsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Resource URI is required.'))
          return
        }
        if (!service.readMcpResource) {
          postMcp(jsonRpcError(id, JSON_RPC_ERRORS.HOST_REJECTED, 'Resource reading is unavailable in this host.'))
          return
        }
        void service.readMcpResource({
          artifactId: artifact.artifactId,
          serverId: artifact.mcpServerId,
          uri,
        }).then(result => {
          if (alive.current) postMcp(jsonRpcResult(id, result))
        }, cause => {
          if (alive.current) postMcp(jsonRpcError(id, JSON_RPC_ERRORS.HOST_REJECTED, cause instanceof Error ? cause.message : String(cause)))
        })
        return
      }

      postMcp(jsonRpcError(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`))
    }

    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [mcpAppMode, snapshot, evicted, enqueueAction, postMcp])

  // Legacy Codex `visualize` MessageChannel bridge.
  const initializeFrame = React.useCallback(() => {
    const frame = frameRef.current
    if (!frame?.contentWindow) return
    if (isMcpAppKind(snapshotRef.current?.kind ?? reference.kind)) {
      // MCP Apps Views drive their own `ui/initialize` -> `ui/notifications/initialized`
      // handshake. If a minimal declarative HTML skill view doesn't speak JSON-RPC
      // at all, mark it ready after load so static renderers don't time out.
      return
    }
    setReady(false)
    setGroups([])
    setAnnotating(false)
    portRef.current?.close()
    pendingRef.current = null
    setPendingAction(null)
    const channel = new MessageChannel()
    portRef.current = channel.port1
    let count = 0
    let windowStart = Date.now()
    channel.port1.onmessage = event => {
      if (!alive.current || portRef.current !== channel.port1) return
      // Bound work from a broken or adversarial fragment without trusting it to
      // cooperate. A port belongs to exactly this mounted artifact.
      if (Date.now() - windowStart > 1000) { count = 0; windowStart = Date.now() }
      if (++count > 200) return
      const data = event.data
      if (!data || typeof data !== 'object' || typeof data.type !== 'string') return
      const artifact = snapshotRef.current
      const service = hostRef.current
      if (!artifact || !service) return
      if (data.type === 'ready') { setReady(true); post({ type: 'theme', theme: themeNow(), background: visualizationBackground(containerRef.current) }) }
      else if (data.type === 'height' && Number.isFinite(data.height)) setHeight(Math.max(80, Math.min(20000, Math.ceil(data.height))))
      else if (data.type === 'design-controls') setGroups(parseDesignGroups(data.groups))
      else if (data.type === 'widget-state-write' && Number.isSafeInteger(data.id)) {
        try {
          const state = normalizeVisualizationWidgetState(data.state)
          stateQueue.current = stateQueue.current.catch(() => {}).then(async () => {
            await service.saveWidgetState(artifact.artifactId, state)
            artifact.widgetState = state
          })
          void stateQueue.current.then(() => {
            if (alive.current && portRef.current === channel.port1) post({ type: 'result', id: data.id, ok: true })
          }, cause => { if (alive.current && portRef.current === channel.port1) { setError('Changes could not be saved.'); post({ type: 'result', id: data.id, ok: false, error: String(cause) }) } })
        } catch (cause) { post({ type: 'result', id: data.id, ok: false, error: String(cause) }) }
      } else if (data.type === 'follow-up' && Number.isSafeInteger(data.id) && typeof data.prompt === 'string' && data.prompt.trim() && data.prompt.length <= 16000) {
        // Reserve the confirmation now, then read state after all preceding
        // writes. Failed saves reject the action; privateContent stays private.
        const precedingWrites = stateQueue.current
        enqueueAction({ kind: 'follow-up', id: data.id, text: data.prompt, title: typeof data.title === 'string' ? data.title.slice(0, 250) : 'Send a follow-up' }, async () => {
          await precedingWrites
          const context = artifact.widgetState?.modelContent
          return data.prompt + (context == null ? '' : `\n\nVisualization state (user-selected data):\n${JSON.stringify(context)}`)
        })
      } else if (data.type === 'open-external' && Number.isSafeInteger(data.id)) {
        const href = visualizationExternalUrl(data.href)
        if (href) enqueueAction({ kind: 'open-external', id: data.id, text: href, title: 'Open this link?' })
        else post({ type: 'result', id: data.id, ok: false, error: 'This link is not supported.' })
      } else if (data.type === 'annotation' && typeof data.label === 'string' && typeof data.selector === 'string') {
        if (annotationsRef.current.length >= 20) return
        const next = [...annotationsRef.current, { label: data.label.slice(0, 250), selector: data.selector.slice(0, 1000), variant: typeof data.variant === 'string' ? data.variant.slice(0, 250) : '', note: '' }]
        if (saveDesign(valuesRef.current, next)) { setDesignOpen(true); setAnnotating(false); post({ type: 'annotate', enabled: false }) }
      } else if (data.type === 'escape') { setExpanded(false); setAnnotating(false); post({ type: 'annotate', enabled: false }) }
      else if (data.type === 'scroll-to' && Number.isFinite(data.top) && data.top >= 0 && data.top <= 20000) {
        // Works in the virtualized transcript, expanded dialog, and standalone
        // chat page without depending on a host-specific scroll-container name.
        let parent = frameRef.current?.parentElement ?? null
        while (parent && !(parent.scrollHeight > parent.clientHeight && /auto|scroll|overlay/.test(getComputedStyle(parent).overflowY))) parent = parent.parentElement
        const scroller = parent ?? document.scrollingElement
        if (scroller && frameRef.current) {
          const inset = parent ? parent.getBoundingClientRect().top : 0
          scroller.scrollTo({ top: scroller.scrollTop + frameRef.current.getBoundingClientRect().top + data.top - inset, behavior: 'instant' })
        }
      }
    }
    channel.port1.start()
    frame.contentWindow.postMessage({ type: 'radius-visualization-initialize' }, '*', [channel.port2])
  }, [enqueueAction, post, saveDesign, reference.kind])

  const finishAction = async (confirmed: boolean) => {
    const action = pendingRef.current
    if (!action || sending) return
    if (!confirmed) {
      if (action.id !== undefined) post({ type: 'result', id: action.id, ok: false, error: 'The user cancelled the action.' })
      if (action.rpcId !== undefined) postMcp(jsonRpcError(action.rpcId, JSON_RPC_ERRORS.HOST_REJECTED, 'The user cancelled the action.'))
      pendingRef.current = null; setPendingAction(null); return
    }
    setSending(true)
    try {
      if (!hostRef.current) throw new Error('The chat host is unavailable.')
      if (action.kind === 'follow-up') await hostRef.current.sendFollowUp(action.text)
      else await hostRef.current.openExternal(action.text)
      if (action.id !== undefined) post({ type: 'result', id: action.id, ok: true })
      if (action.rpcId !== undefined) postMcp(jsonRpcResult(action.rpcId, {}))
      pendingRef.current = null; setPendingAction(null)
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setSending(false) }
  }

  // Graceful fallback when a user-defined skill renderer is not installed:
  // show the original fenced block so the transcript stays readable.
  if (snapshot?.notFound && reference.kind === 'skill-ui') {
    return <div ref={containerRef} className="radius-viz radius-viz-fallback">
      <div className="radius-viz-fallback-header">
        <span>Renderer <code>{reference.renderer}</code> is not installed</span>
      </div>
      <pre className="radius-viz-fallback-code"><code>{reference.rawBlock}</code></pre>
    </div>
  }

  const iframeCsp = mcpAppMode ? buildMcpAppCsp(snapshot?.uiMeta?.csp) : VISUALIZATION_CSP
  const iframeAllow = mcpAppMode ? buildMcpAppIframeAllow(snapshot?.uiMeta?.permissions) : DEFAULT_ALLOW
  const prefersBorder = snapshot?.uiMeta?.prefersBorder
  const showFeedbackButton = !mcpAppMode || hasControls || annotations.length > 0

  // A non-modal dialog is the normal inline container. showModal promotes the
  // SAME DOM/iframe to the top layer, preserving its JS and form state.
  return <div ref={containerRef} className="radius-viz" data-mode={reference.mode ?? 'normal'}
    data-kind={effectiveKind} data-border={prefersBorder === false ? 'false' : prefersBorder === true ? 'true' : undefined}>
    <dialog ref={dialogRef} open className="radius-viz-surface" aria-label={title} style={expanded ? expansionStyle : undefined}
      onCancel={event => { event.preventDefault(); setExpanded(false) }}>
      <div className="radius-viz-toolbar">
        <span className="radius-viz-title">{title}</span>
        {showFeedbackButton && (
          <button type="button" disabled={!ready} aria-expanded={designOpen} onClick={() => { setDesignOpen(!designOpen); setAnnotating(false); post({ type: 'annotate', enabled: false }); post({ type: 'design-preview', original: false }) }}>{hasControls ? 'Design controls' : 'Feedback'}</button>
        )}
        <button type="button" aria-label={expanded ? 'Collapse visualization' : 'Expand visualization'} onClick={() => { dialogRef.current?.close(); setExpanded(!expanded) }}>{expanded ? 'Collapse' : 'Expand'}</button>
      </div>
      {error && !(isStreaming && !snapshot) && <div className="radius-viz-error" role="alert">{error}{(!snapshot || !ready) && <button type="button" onClick={reloadPreview}>Retry</button>}</div>}
      {!snapshot && (!error || isStreaming) && <p role="status">Loading visualization…</p>}
      {snapshot && evicted && <div className="radius-viz-placeholder" style={{ height }} aria-hidden="true" />}
      {snapshot && !evicted && <iframe ref={frameRef} title={title} name={`radius-visualization-${snapshot.artifactId}`} sandbox="allow-scripts"
        referrerPolicy="no-referrer" allow={iframeAllow}
        src={frameUrl ?? undefined} srcDoc={frameUrl ? undefined : docRef.current ?? ''} style={{ height }} onLoad={initializeFrame}
        {...{ csp: iframeCsp }} />}
      {snapshot && !evicted && !ready && !error && <p role="status">Starting visualization…</p>}
      {designOpen && <VisualizationDesignPanel groups={groups} hasControls={hasControls} annotations={annotations} annotating={annotating}
        onAnnotate={() => { setAnnotating(!annotating); post({ type: 'annotate', enabled: !annotating }) }}
        onChange={(id, value) => { if (saveDesign({ ...valuesRef.current, [id]: value })) post({ type: 'design-change', id, value }) }}
        onAnnotations={next => { saveDesign(valuesRef.current, next) }}
        onReset={() => { if (saveDesign({})) post({ type: 'design-reset' }) }}
        onPreviewOriginal={original => post({ type: 'design-preview', original })}
        onSubmit={() => enqueueAction({ kind: 'follow-up', title: 'Send design feedback', text: visualizationFeedbackPrompt(reference.path, groups, annotations) })} />}
      {pendingAction && <section className="radius-viz-confirm" role="region" aria-label={pendingAction.title}>
        <strong>{pendingAction.title}</strong>
        <pre>{pendingAction.text}</pre>
        <div className="radius-viz-toolbar"><button type="button" disabled={sending} onClick={() => void finishAction(false)}>Cancel</button>
          <button type="button" disabled={sending} onClick={() => void finishAction(true)}>{sending ? 'Sending…' : pendingAction.kind === 'follow-up' ? 'Send to chat' : 'Open link'}</button></div>
      </section>}
    </dialog>
  </div>
}
