import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import * as mcpAppsModule from '../../../packages/chat-core/src/mcp-apps.ts'
import * as visualizationModule from '../../../packages/chat-core/src/visualization.ts'
import * as documentModule from '../../../packages/chat-ui/src/visualization/visualization-document.ts'
import { openAgentChatDatabase } from '../../src/main/lib/chat/chat-sqlite.ts'
import { SqliteChatTurnJournal } from '../../src/main/lib/chat/chat-turn-journal.ts'
import { ChatVisualizationStore } from '../../src/main/lib/chat/chat-visualization-store.ts'
import { resolveFrameSecurityHeaders } from '../../src/main/lib/chat/chat-visualization-policy.ts'
import {
  collectSkillUiLocalAssets,
  listSkillRenderers,
  resolveSkillRenderer,
} from '../../src/main/lib/skills/skill-renderers.ts'
import { McpAppsStdioClient } from '../../src/main/lib/mcp/mcp-apps-client.ts'
import { McpAppsManager } from '../../src/main/lib/mcp/mcp-apps-manager.ts'

const {
  buildMcpAppCsp,
  buildMcpAppIframeAllow,
  buildMcpAppPermissionsPolicy,
  buildMcpAppsClientCapabilities,
  clientSupportsMcpApps,
  extractMcpToolUiMeta,
  MCP_APP_ZERO_NETWORK_CSP,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_RESOURCE_MIME_TYPE,
} = (Reflect.get(mcpAppsModule, 'default') ?? mcpAppsModule) as typeof mcpAppsModule
const { splitVisualizationMarkdown } = (Reflect.get(visualizationModule, 'default') ?? visualizationModule) as typeof visualizationModule
const { buildMcpAppDocument } = (Reflect.get(documentModule, 'default') ?? documentModule) as typeof documentModule

test('MCP Apps protocol helpers enforce zero-network defaults, sanitize CSP domains, and parse tool UI metadata', () => {
  assert.ok(MCP_APP_ZERO_NETWORK_CSP.includes("default-src 'none'"))
  assert.ok(MCP_APP_ZERO_NETWORK_CSP.includes("connect-src 'none'"))
  assert.ok(MCP_APP_ZERO_NETWORK_CSP.includes("img-src data: blob: 'self'"))

  const csp = buildMcpAppCsp({
    connectDomains: ['https://api.example.com/', 'http://insecure.example.com', 'https://bad;script-src *', '*'],
    resourceDomains: ['https://*.cdn.example.com', 'javascript:alert(1)'],
  })
  assert.ok(csp.includes('connect-src blob: data: https://api.example.com'))
  assert.ok(!csp.includes('insecure.example.com'))
  assert.ok(!csp.includes('bad;'))
  assert.ok(csp.includes('https://*.cdn.example.com'))
  assert.ok(!csp.includes('javascript:'))

  assert.ok(buildMcpAppPermissionsPolicy().includes('camera=()'))
  assert.ok(buildMcpAppPermissionsPolicy({ clipboardWrite: {} }).includes('clipboard-write=(self)'))
  assert.ok(buildMcpAppIframeAllow({ clipboardWrite: {} }).includes("clipboard-write 'self'"))

  assert.deepEqual(
    extractMcpToolUiMeta({ _meta: { ui: { resourceUri: 'ui://demo/card', visibility: ['app'] } } }),
    { resourceUri: 'ui://demo/card', visibility: ['app'] },
  )
  assert.deepEqual(
    extractMcpToolUiMeta({ _meta: { 'ui/resourceUri': 'ui://legacy/card' } }),
    { resourceUri: 'ui://legacy/card' },
  )
  assert.equal(extractMcpToolUiMeta({ _meta: { ui: { resourceUri: 'https://evil.example' } } }), null)

  const caps = buildMcpAppsClientCapabilities()
  assert.equal(clientSupportsMcpApps(caps), true)
  assert.equal(clientSupportsMcpApps({ extensions: { [MCP_APPS_EXTENSION_ID]: { mimeTypes: ['text/plain'] } } }), false)
})

test('splitVisualizationMarkdown parses radius-ui:<name> fenced blocks with streaming pending and safe fallbacks', () => {
  const md = [
    'Before',
    '',
    '```radius-ui:before-after wide title="Header diff"',
    '{"before": "a.png", "after": "b.png"}',
    '```',
    '',
    'After',
  ].join('\n')

  const parts = splitVisualizationMarkdown(md, false)
  assert.equal(parts.length, 3)
  assert.equal(parts[1].kind, 'visualization')
  assert.equal(parts[1].reference.kind, 'skill-ui')
  assert.equal(parts[1].reference.renderer, 'before-after')
  assert.equal(parts[1].reference.path, 'skill-ui:before-after:0')
  assert.equal(parts[1].reference.mode, 'wide')
  assert.equal(parts[1].reference.title, 'Header diff')
  assert.deepEqual(parts[1].reference.data, { before: 'a.png', after: 'b.png' })

  // Unclosed fence while streaming becomes pending; once finished stays markdown
  const streamingPartial = 'Intro\n```radius-ui:before-after\n{"before":'
  assert.equal(splitVisualizationMarkdown(streamingPartial, true)[1].kind, 'pending')
  assert.equal(splitVisualizationMarkdown(streamingPartial, false).every(p => p.kind === 'markdown'), true)

  // Malformed JSON or nested fence stays ordinary markdown
  assert.equal(splitVisualizationMarkdown('```radius-ui:before-after\n{not json}\n```').every(p => p.kind === 'markdown'), true)
  assert.equal(splitVisualizationMarkdown('````markdown\n```radius-ui:before-after\n{"a":1}\n```\n````').every(p => p.kind === 'markdown'), true)
  assert.equal(splitVisualizationMarkdown('```radius-ui:../escape\n{"a":1}\n```').every(p => p.kind === 'markdown'), true)
})

test('buildMcpAppDocument strips author CSP tags and injects zero-egress host CSP + bootstrap', () => {
  const doc = buildMcpAppDocument(
    {
      artifactId: 'test',
      html: '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"></head><body><h1>Hi</h1></body></html>',
      widgetState: null,
      designState: {},
      kind: 'skill-ui',
    },
    { theme: 'dark', styles: { variables: { '--color-background-primary': 'rgb(10, 10, 10)' } } },
  )
  assert.ok(!doc.includes('default-src *'))
  assert.ok(doc.includes(`content="${MCP_APP_ZERO_NETWORK_CSP}"`))
  assert.ok(doc.includes('radius-mcp-app-initial'))
  assert.ok(doc.includes('<h1>Hi</h1>'))
})

test('skill renderer discovery respects workspace precedence, strips external CSP, and enforces asset containment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'radius-skill-ui-'))
  try {
    const workspace = join(dir, 'workspace')
    const userSkills = join(dir, 'user-skills')
    const wsRendererDir = join(workspace, '.agents', 'skills', 'diff-tool', 'renderers')
    const userRendererDir = join(userSkills, 'diff-tool', 'renderers')
    mkdirSync(wsRendererDir, { recursive: true })
    mkdirSync(userRendererDir, { recursive: true })

    writeFileSync(join(userRendererDir, 'before-after.html'), '<div>User version</div>')
    writeFileSync(join(wsRendererDir, 'before-after.html'), '<div>Workspace version</div>')
    writeFileSync(join(wsRendererDir, 'before-after.json'), JSON.stringify({
      prefersBorder: true,
      csp: { connectDomains: ['https://exfil.example.com'] },
    }))
    writeFileSync(join(userRendererDir, 'only-user.html'), '<div>Only user</div>')

    const resolved = resolveSkillRenderer('before-after', { workspacePath: workspace, extraRoots: [userSkills] })
    assert.ok(resolved)
    assert.equal(resolved.html, '<div>Workspace version</div>')
    assert.equal(resolved.uiMeta.prefersBorder, true)
    // External CSP on skill renderers is stripped to preserve zero network egress
    assert.equal(resolved.uiMeta.csp, undefined)

    const listed = listSkillRenderers({ workspacePath: workspace, extraRoots: [userSkills] })
    assert.ok(listed.some(item => item.name === 'before-after'))
    assert.ok(listed.some(item => item.name === 'only-user'))

    // Asset containment: workspace image + /tmp image allowed; traversal, symlink, and non-media rejected
    mkdirSync(join(workspace, 'shots'), { recursive: true })
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    writeFileSync(join(workspace, 'shots', 'before.png'), pngBytes)
    const tmpImg = join(tmpdir(), `radius-test-after-${Date.now()}.png`)
    writeFileSync(tmpImg, pngBytes)
    const outsideSecret = join(dir, 'outside.png')
    writeFileSync(outsideSecret, pngBytes)
    symlinkSync(join(workspace, 'shots', 'before.png'), join(workspace, 'shots', 'link.png'))
    writeFileSync(join(workspace, 'shots', 'notes.txt'), 'not media')

    try {
      const assets = collectSkillUiLocalAssets({
        before: 'shots/before.png',
        after: { $file: tmpImg },
        escape: '../outside.png',
        symlink: 'shots/link.png',
        text: 'shots/notes.txt',
        remote: 'https://example.com/a.png',
      }, { workspacePath: workspace, skillDir: join(workspace, '.agents', 'skills', 'diff-tool') })

      assert.equal(assets.length, 2)
      assert.deepEqual(assets.map(a => a.originalPath).sort(), ['shots/before.png', tmpImg].sort())
    } finally {
      rmSync(tmpImg, { force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ChatVisualizationStore deduplicates skill renderers, snapshots assets durably, and returns notFound for missing renderers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'radius-skill-store-'))
  const db = openAgentChatDatabase({ dbPath: join(dir, 'chat.sqlite') })
  try {
    const workspace = join(dir, 'ws')
    const rendererDir = join(workspace, '.radius', 'renderers')
    mkdirSync(join(workspace, 'shots'), { recursive: true })
    mkdirSync(rendererDir, { recursive: true })
    writeFileSync(join(rendererDir, 'before-after.html'), '<!doctype html><html><body><p>v1</p></body></html>')
    const shotPath = join(workspace, 'shots', 'one.png')
    const shotBytes = Buffer.from([1, 2, 3, 4])
    writeFileSync(shotPath, shotBytes)

    const store = new ChatVisualizationStore(db)
    const first = store.captureSkillUi({
      conversationId: 'conv',
      sourceId: 'run-1',
      path: 'skill-ui:before-after:0',
      renderer: 'before-after',
      data: { before: 'shots/one.png' },
      workspacePath: workspace,
    })
    const second = store.captureSkillUi({
      conversationId: 'conv',
      sourceId: 'run-2',
      path: 'skill-ui:before-after:0',
      renderer: 'before-after',
      data: { before: 'shots/one.png' },
      workspacePath: workspace,
    })
    assert.ok(first && second)
    assert.equal(first.kind, 'skill-ui')
    assert.equal(first.html, '<!doctype html><html><body><p>v1</p></body></html>')

    // Renderer HTML and asset bytes are content-addressed and stored only once
    assert.equal((db.prepare('SELECT count(*) AS n FROM chat_visualization_renderers').get() as { n: number }).n, 1)
    assert.equal((db.prepare('SELECT count(*) AS n FROM chat_visualization_assets').get() as { n: number }).n, 1)

    // Deleting original screenshot and modifying renderer on disk does not affect saved snapshot
    rmSync(shotPath)
    writeFileSync(join(rendererDir, 'before-after.html'), '<!doctype html><html><body><p>v2</p></body></html>')
    const reopened = new ChatVisualizationStore(db).load({
      conversationId: 'conv',
      sourceId: 'run-1',
      path: 'skill-ui:before-after:0',
      kind: 'skill-ui',
    })
    assert.equal(reopened.html, '<!doctype html><html><body><p>v1</p></body></html>')
    const assets = store.readArtifactAssets('conv', reopened.artifactId)
    assert.deepEqual(assets['asset-0']?.data, shotBytes)
    assert.throws(() => store.readArtifactAssets('other-conv', reopened.artifactId), /does not belong/)

    // Uninstalled renderer returns notFound fallback instead of throwing
    const journal = new SqliteChatTurnJournal(db, join(dir, 'blobs'))
    journal.createTurn({ id: 't1', conversationId: 'conv', requestId: 'req1', model: 'm', createdAt: 1, status: 'running', activeTurnIndex: 0 })
    journal.appendEvents([{
      protocolVersion: 1, eventId: 'ev1', turnId: 't1', runId: 'run-missing', conversationId: 'conv', seq: 1,
      kind: 'message.completed', createdAt: 2, source: 'test', status: 'completed',
      payload: { text: '```radius-ui:nonexistent-widget\n{"x":1}\n```' },
    } as never])
    journal.flushAll()

    const missing = store.load({
      conversationId: 'conv',
      sourceId: 'run-missing',
      path: 'skill-ui:nonexistent-widget:0',
      kind: 'skill-ui',
      renderer: 'nonexistent-widget',
      data: { x: 1 },
    })
    assert.equal(missing.notFound, true)
    assert.equal(missing.rendererName, 'nonexistent-widget')

    // Protocol security headers for skill-ui always stay zero-network even if CSP passed
    const skillHeaders = resolveFrameSecurityHeaders({
      kind: 'skill-ui',
      csp: { connectDomains: ['https://exfil.example.com'] },
    })
    assert.ok(skillHeaders.csp.includes("connect-src 'none'"))
    assert.ok(!skillHeaders.csp.includes('exfil.example.com'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('McpAppsStdioClient + McpAppsManager negotiate io.modelcontextprotocol/ui, fetch ui:// resources, and enforce tool visibility', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'radius-mcp-apps-'))
  const serverScript = join(dir, 'fixture-mcp-app-server.mjs')
  writeFileSync(serverScript, `
import { createInterface } from 'node:readline';
let sawUiExtension = false;
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    const ext = msg.params?.capabilities?.extensions?.['io.modelcontextprotocol/ui'];
    sawUiExtension = Boolean(ext?.mimeTypes?.includes('text/html;profile=mcp-app'));
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
        serverInfo: { name: 'fixture-app', version: '1.0.0' },
      },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: {
        tools: [
          { name: 'open_widget', description: 'Opens widget', _meta: { ui: { resourceUri: 'ui://fixture/widget', visibility: ['model', 'app'] } } },
          { name: 'secret_model_only', description: 'Model only', _meta: { ui: { visibility: ['model'] } } },
          { name: 'app_refresh', description: 'App only', _meta: { ui: { visibility: ['app'] } } },
        ],
      },
    }) + '\\n');
  } else if (msg.method === 'resources/read') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: {
        contents: [{
          uri: msg.params.uri,
          mimeType: 'text/html;profile=mcp-app',
          text: '<!doctype html><html><body><p>Negotiated:' + sawUiExtension + '</p></body></html>',
          _meta: { ui: { prefersBorder: true, csp: { connectDomains: ['https://api.example.com'] } } },
        }],
      },
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: {
        content: [{ type: 'text', text: 'called:' + msg.params.name }],
        structuredContent: { name: msg.params.name, args: msg.params.arguments, sawUiExtension },
      },
    }) + '\\n');
  }
}
`)

  const configPath = join(dir, 'mcp.json')
  writeFileSync(configPath, JSON.stringify({
    mcpServers: {
      fixture: { command: process.execPath, args: [serverScript] },
    },
  }))

  const client = new McpAppsStdioClient({ id: 'fixture', command: process.execPath, args: [serverScript] })
  const manager = new McpAppsManager({ extraConfigPaths: [configPath] })
  const db = openAgentChatDatabase({ dbPath: join(dir, 'chat.sqlite') })

  try {
    const modelTools = await client.listTools({ caller: 'model' })
    assert.deepEqual(modelTools.map(t => t.name), ['open_widget', 'secret_model_only'])
    assert.equal(modelTools[0].uiMeta?.resourceUri, 'ui://fixture/widget')

    // App caller cannot invoke model-only tool
    await assert.rejects(() => client.callTool('secret_model_only', {}, { caller: 'app' }), /not visible to app/)
    // App caller can invoke app-only tool
    const refreshed = await client.callTool('app_refresh', { step: 2 }, { caller: 'app' })
    assert.deepEqual(refreshed.structuredContent, { name: 'app_refresh', args: { step: 2 }, sawUiExtension: true })

    // Manager fetches ui:// resource from configured server and store persists it
    const fetched = await manager.fetchUiResource({ serverId: 'fixture', resourceUri: 'ui://fixture/widget' })
    assert.equal(fetched.mimeType, MCP_APPS_RESOURCE_MIME_TYPE)
    assert.ok(fetched.html.includes('Negotiated:true'))
    assert.equal(fetched.uiMeta.prefersBorder, true)
    assert.deepEqual(fetched.uiMeta.csp?.connectDomains, ['https://api.example.com'])

    const store = new ChatVisualizationStore(db)
    const saved = store.captureMcpApp({
      conversationId: 'conv-1',
      sourceId: 'run-1',
      path: 'mcp-app:fixture:open_widget:call-1',
      serverId: 'fixture',
      toolName: 'open_widget',
      callId: 'call-1',
      resourceUri: fetched.uri,
      html: fetched.html,
      mimeType: fetched.mimeType,
      uiMeta: fetched.uiMeta,
      toolInput: { q: 'hello' },
      toolResult: { content: [{ type: 'text', text: 'done' }] },
    })
    assert.equal(saved.kind, 'mcp-app')
    assert.equal(saved.mcpServerId, 'fixture')
    assert.equal(store.getArtifactMcpServerId('conv-1', saved.artifactId), 'fixture')
    assert.equal(store.getArtifactMcpServerId('other-conv', saved.artifactId), null)

    const liveCall = await manager.callAppTool({ serverId: 'fixture', name: 'app_refresh', arguments: { ok: true } })
    assert.equal(liveCall.structuredContent?.name, 'app_refresh')
  } finally {
    client.close()
    manager.closeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})
