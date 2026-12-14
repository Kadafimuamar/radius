// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MCP_APPS_PROTOCOL_VERSION } from '@inspector/chat-core/mcp-apps'
import type { VisualizationHost, VisualizationReference, VisualizationSnapshot } from '@inspector/chat-core/visualization'
import VisualizationPreview from '../VisualizationPreview'
import { McpTool } from '../../tools/Mcp/Container'
import { ToolHostProvider } from '../../tools/ToolHostContext'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let container: HTMLDivElement
let root: Root
let host: VisualizationHost
let sentToFrame: unknown[]
let fakeFrameWindow: { postMessage: ReturnType<typeof vi.fn> }
const dialogDescriptors = new Map(['show', 'showModal', 'close'].map(name => [name, Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name)]))

const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === label)
const click = async (label: string) => {
  expect(button(label)).toBeDefined()
  await act(async () => button(label)!.click())
}

async function emitFromFrame(data: unknown, source: unknown = fakeFrameWindow) {
  await act(async () => {
    window.dispatchEvent(new MessageEvent('message', { data, source: source as MessageEventSource }))
  })
}

async function mountPreview(reference: VisualizationReference, snapshot: VisualizationSnapshot, frameUrl?: string) {
  host.load = vi.fn(async () => snapshot)
  if (frameUrl) {
    host.prepareFrame = vi.fn(async () => frameUrl)
    host.releaseFrame = vi.fn()
  }
  await act(async () => root.render(
    <ToolHostProvider value={{ visualization: host, isGlobalStreaming: false, pendingMcpToolCalls: [], approvalMode: 'run_everything' }}>
      <VisualizationPreview reference={reference} sourceId="run-1" isStreaming={false} />
    </ToolHostProvider>,
  ))
  const iframe = container.querySelector('iframe')
  if (iframe) {
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fakeFrameWindow })
    await act(async () => iframe.dispatchEvent(new Event('load')))
  }
}

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', undefined)
  for (const name of dialogDescriptors.keys()) {
    Object.defineProperty(HTMLDialogElement.prototype, name, {
      configurable: true,
      value: function (this: HTMLDialogElement) { this.open = name !== 'close' },
    })
  }
  sentToFrame = []
  fakeFrameWindow = { postMessage: vi.fn((msg: unknown) => { sentToFrame.push(msg) }) }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  host = {
    conversationId: 'conv-1',
    load: vi.fn(),
    saveWidgetState: vi.fn(async () => {}),
    saveDesignState: vi.fn(async () => {}),
    openExternal: vi.fn(),
    sendFollowUp: vi.fn(),
    callMcpTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }], structuredContent: { count: 42 } })),
    readMcpResource: vi.fn(async () => ({ contents: [{ uri: 'asset://asset-0', mimeType: 'image/png', blob: 'AQID' }] })),
  }
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const [name, descriptor] of dialogDescriptors) {
    if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
    else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
  }
})

it('speaks standard MCP Apps JSON-RPC 2.0 handshake, rewrites skill assets, and handles resize + fullscreen', async () => {
  const ref: VisualizationReference = {
    kind: 'skill-ui',
    path: 'skill-ui:before-after:0',
    renderer: 'before-after',
    data: { before: 'shots/before.png', after: 'shots/after.png', labels: ['Before', 'After'] },
    rawBlock: '```radius-ui:before-after\n{"before":"shots/before.png"}\n```',
    title: 'Before / After',
  }
  const snapshot: VisualizationSnapshot = {
    artifactId: 'a'.repeat(64),
    html: '<div id="app"></div>',
    widgetState: null,
    designState: {},
    kind: 'skill-ui',
    rendererName: 'before-after',
    data: ref.data,
    uiMeta: { prefersBorder: true },
    assets: {
      'asset-0': { assetId: 'asset-0', hash: 'b'.repeat(64), mimeType: 'image/png', originalPath: 'shots/before.png' },
      'asset-1': { assetId: 'asset-1', hash: 'c'.repeat(64), mimeType: 'image/png', originalPath: 'shots/after.png' },
    },
  }

  await mountPreview(ref, snapshot, 'radius-visualization://frame-token/preview')
  // Skill UIs do not show legacy Feedback/Design controls button by default
  expect(button('Feedback')).toBeUndefined()
  expect(button('Expand')).toBeDefined()
  expect(container.querySelector('.radius-viz')?.getAttribute('data-border')).toBe('true')

  // Spoofed message from a foreign window must be ignored
  await emitFromFrame({ jsonrpc: '2.0', id: 99, method: 'ui/initialize', params: {} }, {})
  expect(sentToFrame).toHaveLength(0)

  // Real ui/initialize handshake
  await emitFromFrame({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION } })
  expect(sentToFrame[0]).toMatchObject({
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: MCP_APPS_PROTOCOL_VERSION,
      hostInfo: { name: 'radius' },
      hostContext: {
        theme: 'light',
        displayMode: 'inline',
        availableDisplayModes: ['inline', 'fullscreen'],
        platform: 'desktop',
      },
    },
  })
  const initVars = (sentToFrame[0] as { result: { hostContext: { styles: { variables: Record<string, string> } } } }).result.hostContext.styles.variables
  expect(initVars['--color-background-primary']).toBeTruthy()
  expect(initVars['--color-text-primary']).toBeTruthy()

  // Initialized notification triggers tool-input + tool-result with rewritten asset URLs
  await emitFromFrame({ jsonrpc: '2.0', method: 'ui/notifications/initialized' })
  const toolInput = sentToFrame.find((m: any) => m.method === 'ui/notifications/tool-input') as any
  const toolResult = sentToFrame.find((m: any) => m.method === 'ui/notifications/tool-result') as any
  expect(toolInput.params.arguments).toEqual({
    before: 'radius-visualization://frame-token/asset/asset-0',
    after: 'radius-visualization://frame-token/asset/asset-1',
    labels: ['Before', 'After'],
  })
  expect(toolResult.params._meta.assets).toEqual({
    'shots/before.png': 'radius-visualization://frame-token/asset/asset-0',
    'shots/after.png': 'radius-visualization://frame-token/asset/asset-1',
  })

  // Auto-height via size-changed
  await emitFromFrame({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { width: 600, height: 540 } })
  expect(container.querySelector('iframe')?.style.height).toBe('540px')

  // Display mode toggle preserves the same iframe element and emits host-context-changed
  const frameEl = container.querySelector('iframe')
  await emitFromFrame({ jsonrpc: '2.0', id: 2, method: 'ui/request-display-mode', params: { mode: 'fullscreen' } })
  expect(sentToFrame).toContainEqual({ jsonrpc: '2.0', id: 2, result: { mode: 'fullscreen' } })
  expect(sentToFrame).toContainEqual({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { displayMode: 'fullscreen' } })
  expect(container.querySelector('iframe')).toBe(frameEl)

  // Serverless skill-ui rejects tools/call cleanly with -32000
  await emitFromFrame({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'foo', arguments: {} } })
  expect(sentToFrame.at(-1)).toMatchObject({ jsonrpc: '2.0', id: 3, error: { code: -32000 } })
})

it('gates ui/open-link and ui/message behind confirmation, persists ui/update-model-context, and proxies live MCP tools/call', async () => {
  const ref: VisualizationReference = {
    kind: 'mcp-app',
    path: 'mcp-app:demo:show_dashboard:call-1',
    serverId: 'demo',
    toolName: 'show_dashboard',
    callId: 'call-1',
    resourceUri: 'ui://demo/dashboard',
    toolInput: { region: 'us-west' },
    toolResult: { content: [{ type: 'text', text: 'Ready' }], structuredContent: { ok: true } },
  }
  const snapshot: VisualizationSnapshot = {
    artifactId: 'd'.repeat(64),
    html: '<!doctype html><html><body><p>Dashboard</p></body></html>',
    widgetState: null,
    designState: {},
    kind: 'mcp-app',
    mcpServerId: 'demo',
    mcpToolName: 'show_dashboard',
    resourceUri: 'ui://demo/dashboard',
    toolInput: ref.toolInput,
    toolResult: ref.toolResult,
  }

  await mountPreview(ref, snapshot)
  await emitFromFrame({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {} })
  expect((sentToFrame[0] as any).result.hostCapabilities.serverTools).toBeDefined()
  await emitFromFrame({ jsonrpc: '2.0', method: 'ui/notifications/initialized' })

  // Model context update saves into widgetState.modelContent
  await emitFromFrame({
    jsonrpc: '2.0',
    id: 2,
    method: 'ui/update-model-context',
    params: { structuredContent: { selectedRow: 7 } },
  })
  expect(host.saveWidgetState).toHaveBeenCalledWith('d'.repeat(64), {
    modelContent: { structuredContent: { selectedRow: 7 } },
    privateContent: null,
  })
  expect(sentToFrame.at(-1)).toEqual({ jsonrpc: '2.0', id: 2, result: {} })

  // ui/message requires confirmation and attaches saved modelContent
  await emitFromFrame({
    jsonrpc: '2.0',
    id: 3,
    method: 'ui/message',
    params: { role: 'user', content: { type: 'text', text: 'Investigate row 7' } },
  })
  expect(host.sendFollowUp).not.toHaveBeenCalled()
  await click('Send to chat')
  expect(host.sendFollowUp).toHaveBeenCalledWith(expect.stringContaining('Investigate row 7'))
  expect(host.sendFollowUp).toHaveBeenCalledWith(expect.stringContaining('"selectedRow":7'))
  expect(sentToFrame.at(-1)).toEqual({ jsonrpc: '2.0', id: 3, result: {} })

  // ui/open-link cancellation returns -32000
  await emitFromFrame({ jsonrpc: '2.0', id: 4, method: 'ui/open-link', params: { url: 'https://example.com' } })
  await click('Cancel')
  expect(host.openExternal).not.toHaveBeenCalled()
  expect(sentToFrame.at(-1)).toMatchObject({ jsonrpc: '2.0', id: 4, error: { code: -32000 } })

  // Live tools/call proxies through host.callMcpTool
  await emitFromFrame({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'refresh', arguments: { force: true } } })
  expect(host.callMcpTool).toHaveBeenCalledWith({
    artifactId: 'd'.repeat(64),
    serverId: 'demo',
    name: 'refresh',
    arguments: { force: true },
  })
  expect(sentToFrame.at(-1)).toEqual({
    jsonrpc: '2.0',
    id: 5,
    result: { content: [{ type: 'text', text: 'ok' }], structuredContent: { count: 42 } },
  })
})

it('falls back to a readable code block when a skill renderer is not installed', async () => {
  const ref: VisualizationReference = {
    kind: 'skill-ui',
    path: 'skill-ui:missing-widget:0',
    renderer: 'missing-widget',
    data: { hello: 'world' },
    rawBlock: '```radius-ui:missing-widget\n{"hello":"world"}\n```',
  }
  await mountPreview(ref, {
    artifactId: '',
    html: '',
    widgetState: null,
    designState: {},
    kind: 'skill-ui',
    notFound: true,
    rendererName: 'missing-widget',
    data: ref.data,
  })
  expect(container.querySelector('iframe')).toBeNull()
  expect(container.querySelector('.radius-viz-fallback')?.textContent).toContain('missing-widget')
  expect(container.querySelector('code')?.textContent).toContain('missing-widget')
  expect(container.querySelector('pre code')?.textContent).toContain('"hello":"world"')
})

it('McpTool renders an inline MCP App preview when a completed tool result includes _meta.ui.resourceUri', async () => {
  host.load = vi.fn(async () => ({
    artifactId: 'e'.repeat(64),
    html: '<div>Inline MCP App</div>',
    widgetState: null,
    designState: {},
    kind: 'mcp-app',
    mcpServerId: 'analytics',
    mcpToolName: 'query_chart',
    resourceUri: 'ui://analytics/chart',
  }))

  await act(async () => root.render(
    <ToolHostProvider value={{ visualization: host, isGlobalStreaming: false, pendingMcpToolCalls: [], approvalMode: 'run_everything' }}>
      <McpTool
        item={{
          id: 'tool-1',
          kind: 'tool',
          callId: 'call-99',
          runId: 'run-99',
          toolName: 'mcp__analytics__query_chart',
          status: 'completed',
          tool: { kind: 'unknown', protocol: 'mcp', mcp: { serverId: 'analytics', toolName: 'query_chart' } },
        } as any}
        payload={{
          args: { metric: 'dau' },
          result: {
            success: {
              content: [{ type: 'text', text: '1200' }],
              structuredContent: { dau: 1200 },
              _meta: { ui: { resourceUri: 'ui://analytics/chart' } },
            },
          },
        }}
      />
    </ToolHostProvider>,
  ))

  // Lazy VisualizationPreview mounts and calls host.load with mcp-app reference
  await act(async () => { await Promise.resolve() })
  expect(host.load).toHaveBeenCalledWith('run-99', expect.objectContaining({
    kind: 'mcp-app',
    serverId: 'analytics',
    toolName: 'query_chart',
    callId: 'call-99',
    resourceUri: 'ui://analytics/chart',
  }))
})
