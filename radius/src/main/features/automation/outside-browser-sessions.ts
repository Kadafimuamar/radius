// Browser-use sessions for agents outside Radius, driven through `radius mcp`
// over the automation socket. Each session is the production twin of the eval
// harness's synthetic session (browser-harness/rpc/agent-harness-ipc.ts): a
// control lease it refreshes itself, a browser-harness turn registered against
// a browser window's renderer (where agent tabs live), and a context with an
// identity of its own. Tool calls go through the same definitions and
// `browserHarnessService.handleRpc` a Radius chat uses; nothing about the
// in-chat path changes.
//
// A session lives as long as the socket that opened it: when the MCP process
// exits, its tabs are released (not closed) and its lease is dropped. A user
// taking over the agent's tab flips the shared lease record, so it stops an
// outside agent exactly as it stops a chat.

import type { Socket } from 'node:net'
import { randomUUID } from 'node:crypto'

import type { WebContents } from 'electron'

import type { RadiusAutomationCommand } from '@sandbox-technologies/radius-cli/protocol'
import type { RadiusAgentHostBrowserHarnessContext } from '@shared/agent-runtime/agent-host-contracts'
import {
  mcpCallToolResultFromToolResult,
  type McpCallToolResult,
} from '@main/lib/browser-use/mcp-result.ts'
import type { ToolDefinition, ToolResult } from '@main/lib/browser-use/types.ts'

import {
  OUTSIDE_BROWSER_DEFAULT_GROUP_TITLE,
  OUTSIDE_BROWSER_LEASE_PROVIDER,
  OUTSIDE_BROWSER_OPEN_TAB_TOOL,
  OUTSIDE_BROWSER_SCOPE_ID,
  outsideBrowserContext,
  outsideBrowserTools,
  type OutsideBrowserTool,
} from './outside-browser-tools.ts'

const LEASE_REFRESH_MS = 5_000

export type OutsideBrowserHost = {
  /** The browser window a new session's tabs open in: its id and its renderer. */
  hostWindow(windowId?: string): { windowId: string; webContents: WebContents } | null
  /** A tab or group automation command, run with the person's access. */
  runCommand(command: RadiusAutomationCommand): Promise<unknown>
}

type OutsideBrowserSession = {
  id: string
  socket: Socket
  windowId: string
  context: RadiusAgentHostBrowserHarnessContext
  /** Throws once the user has taken control (or the lease lapsed), like every browser tool. */
  assertLeaseActive(method: string): void
  definitions: ToolDefinition[]
  groupId: string | null
  refreshTimer: ReturnType<typeof setInterval>
}

const sessions = new Map<string, OutsideBrowserSession>()

async function harnessModules() {
  const [service, redaction, factory, lease, cursor, browserSessions, agentTabs] = await Promise.all([
    import('@main/features/browser-harness/rpc/browser-harness-service.ts'),
    import('@main/lib/browser-use/redaction.ts'),
    import('@main/lib/browser-use/tool-factory.ts'),
    import('@main/features/browser-harness/rpc/browser-harness-control-lease.ts'),
    import('@main/features/browser-harness/cursor/browser-harness-cursor.ts'),
    import('@main/features/browser-harness/session/index.ts'),
    import('@main/features/browser-harness/agent-tabs/agent-tabs-controller.ts'),
  ])
  return { service, redaction, factory, lease, cursor, browserSessions, agentTabs }
}

function definitionsFor(
  modules: Awaited<ReturnType<typeof harnessModules>>,
  getContext: () => RadiusAgentHostBrowserHarnessContext,
): ToolDefinition[] {
  const execute = async (method: string, params: Record<string, unknown> | undefined): Promise<ToolResult> => (
    modules.redaction.browserHarnessToolResult(await modules.service.browserHarnessService.handleRpc({
      method,
      params: { input: params || {}, context: getContext() },
    }))
  )
  return [
    ...modules.factory.createBrowserHarnessToolDefinitions(execute),
    ...modules.factory.createFigmaBrowserToolDefinitions(execute),
  ]
}

/** The MCP tool list. Definitions are built with an unused executor: only names, schemas and text are read. */
export async function listOutsideBrowserTools(): Promise<OutsideBrowserTool[]> {
  const modules = await harnessModules()
  const unused = async (): Promise<ToolResult> => ({ content: [], isError: true })
  return outsideBrowserTools([
    ...modules.factory.createBrowserHarnessToolDefinitions(unused),
    ...modules.factory.createFigmaBrowserToolDefinitions(unused),
  ])
}

function automationError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

export async function openOutsideBrowserSession(
  socket: Socket,
  host: OutsideBrowserHost,
  options: { windowId?: string } = {},
): Promise<{ sessionId: string; windowId: string }> {
  const target = host.hostWindow(options.windowId)
  if (!target || target.webContents.isDestroyed()) {
    throw automationError('WINDOW_NOT_READY', 'No Radius browser window is open to host agent tabs')
  }
  const modules = await harnessModules()
  const id = randomUUID()
  const controlLease = modules.lease.createBrowserHarnessControlLease({
    requestId: `outside-${id}`,
    turnId: `outside-turn-${id}`,
    provider: OUTSIDE_BROWSER_LEASE_PROVIDER,
  })
  // A cursor turn registers the browser-harness turn too, so agent tabs can
  // open and claim in this window, and the agent's cursor shows on the page as
  // it does for a Radius chat.
  modules.cursor.registerBrowserHarnessCursorTurn(controlLease, target.webContents)
  const context = outsideBrowserContext({ sessionId: id, controlLease })
  const refreshTimer = setInterval(() => {
    // A user takeover makes refresh fail; the lease then stays stopped until the session ends.
    modules.lease.refreshBrowserHarnessControlLease(controlLease)
  }, LEASE_REFRESH_MS)
  refreshTimer.unref?.()
  const session: OutsideBrowserSession = {
    id,
    socket,
    windowId: target.windowId,
    context,
    assertLeaseActive: (method) => modules.lease.assertBrowserHarnessControlLeaseActive(controlLease, method),
    definitions: definitionsFor(modules, () => context),
    groupId: null,
    refreshTimer,
  }
  sessions.set(id, session)
  return { sessionId: id, windowId: target.windowId }
}

function requireSession(sessionId: unknown, socket: Socket): OutsideBrowserSession {
  const session = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined
  // A session answers only on the connection that opened it.
  if (!session || session.socket !== socket) {
    throw automationError('INVALID_REQUEST', 'Unknown browser session; open a new one')
  }
  return session
}

function errorResult(error: unknown): McpCallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
  }
}

async function callDefinition(
  session: OutsideBrowserSession,
  name: string,
  args: Record<string, unknown>,
): Promise<McpCallToolResult> {
  const definition = session.definitions.find((candidate) => candidate.name === name)
  if (!definition) return errorResult(new Error(`Unknown Radius browser tool: ${name}`))
  try {
    const prepared = definition.prepareArguments(args)
    const result = await definition.execute(`outside-tool-${Date.now()}`, prepared)
    return mcpCallToolResultFromToolResult(result)
  } catch (error) {
    return errorResult(error)
  }
}

function idOf(value: unknown): string | null {
  const id = value && typeof value === 'object' ? (value as Record<string, unknown>).id : undefined
  return typeof id === 'string' && id ? id : null
}

/** browser_open_tab: a background tab in the session's group, then the ordinary claim. */
async function openTab(
  session: OutsideBrowserSession,
  host: OutsideBrowserHost,
  args: Record<string, unknown>,
): Promise<McpCallToolResult> {
  const url = typeof args.url === 'string' ? args.url.trim() : ''
  if (!url) return errorResult(new Error('browser_open_tab requires url'))
  let tabId: string | null
  try {
    // Tab and group commands run with the person's access, so they skip the
    // lease check every browser tool makes: make it here, before anything opens.
    session.assertLeaseActive(OUTSIDE_BROWSER_OPEN_TAB_TOOL)
    tabId = idOf(await host.runCommand({
      resource: 'tab',
      verb: 'open',
      subject: url,
      options: {
        background: true,
        windowId: session.windowId,
        ...(session.groupId ? { groupId: session.groupId } : {}),
      },
    }))
  } catch (error) {
    return errorResult(error)
  }
  if (!tabId) return errorResult(new Error('Radius opened no tab'))
  const notes = [`Opened ${url} in background tab ${tabId}.`]
  if (!session.groupId) {
    const title = typeof args.groupTitle === 'string' && args.groupTitle.trim()
      ? args.groupTitle.trim()
      : OUTSIDE_BROWSER_DEFAULT_GROUP_TITLE
    try {
      session.assertLeaseActive(OUTSIDE_BROWSER_OPEN_TAB_TOOL)
      session.groupId = idOf(await host.runCommand({
        resource: 'group',
        verb: 'create',
        subject: title,
        options: { tabId, windowId: session.windowId },
      }))
      if (session.groupId) notes.push(`Tabs from this session go in the "${title}" group.`)
    } catch {
      // The tab is usable without a group; the next open tries again.
    }
  }
  const claimed = await callDefinition(session, 'browser_claim_tab', { tabId })
  return {
    ...claimed,
    content: [{ type: 'text', text: notes.join(' ') }, ...claimed.content],
  }
}

export async function callOutsideBrowserTool(
  socket: Socket,
  host: OutsideBrowserHost,
  input: { sessionId: unknown; name: unknown; arguments: unknown },
): Promise<McpCallToolResult> {
  const session = requireSession(input.sessionId, socket)
  const name = typeof input.name === 'string' ? input.name : ''
  const args = input.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments)
    ? input.arguments as Record<string, unknown>
    : {}
  if (name === OUTSIDE_BROWSER_OPEN_TAB_TOOL) return openTab(session, host, args)
  return callDefinition(session, name, args)
}

export async function closeOutsideBrowserSession(sessionId: string): Promise<void> {
  const session = sessions.get(sessionId)
  if (!session) return
  sessions.delete(sessionId)
  clearInterval(session.refreshTimer)
  const modules = await harnessModules()
  const lease = session.context.controlLease
  // Stop input immediately, and finish page cleanup before any other agent
  // can acquire a tab this session was driving.
  modules.lease.releaseBrowserHarnessControlLease(lease)
  modules.cursor.unregisterBrowserHarnessCursorTurn(lease)
  await modules.browserSessions.browserSessions.disposeByConversation(
    OUTSIDE_BROWSER_SCOPE_ID,
    session.context.identity.conversationId,
    'conversation-closed',
  ).catch(() => undefined)
  await modules.agentTabs.agentTabsController.releaseOwner({ controlLease: lease }).catch(() => undefined)
}

export async function closeOutsideBrowserSessionsForSocket(socket: Socket): Promise<void> {
  const owned = [...sessions.values()].filter((session) => session.socket === socket)
  await Promise.all(owned.map((session) => closeOutsideBrowserSession(session.id)))
}

export async function closeOutsideBrowserSessionOnSocket(socket: Socket, sessionId: unknown): Promise<void> {
  await closeOutsideBrowserSession(requireSession(sessionId, socket).id)
}

export async function closeAllOutsideBrowserSessions(): Promise<void> {
  await Promise.all([...sessions.keys()].map((id) => closeOutsideBrowserSession(id)))
}
