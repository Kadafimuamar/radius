import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import type { RuntimeAgentCanonicalEventInput, RuntimeAgentTurnSink } from '@main/lib/agent-runtime/extensions/types.ts'
import { ClaudeCodeRemoteSessions, type SessionLocation } from '@main/lib/claude-code/remote-sessions.ts'
import { ClaudeCodeSessionManager } from '@main/lib/claude-code/session-manager.ts'
import {
  SWITCH_WORKSPACE_PATH_DESCRIPTION,
  switchWorkspaceDescription,
  switchWorkspacePathDescription,
} from '@main/lib/remote-macs/workspace-tool.ts'
import { blockWorkspaceActivity, unblockWorkspaceActivity } from '@main/features/worktrees/workspace-activity-guard'
import type { ClaudePlace } from '@main/lib/remote-macs/host.ts'
import type { BrowserShellChatStartRequest } from '@shared/chat/contracts'
import { FakeSdkClient } from './fake-sdk-client.ts'

function makeStartRequest(args: {
  conversationId: string
  text: string
  projectPath?: string
  cwdPath?: string
}): BrowserShellChatStartRequest {
  return {
    requestId: `req-${Math.random().toString(36).slice(2)}`,
    sessionId: `session-${args.conversationId}`,
    conversationId: args.conversationId,
    context: {
      identity: {
        ...(args.projectPath ? { projectPath: args.projectPath } : {}),
        ...(args.cwdPath ? { cwdPath: args.cwdPath } : {}),
      },
      runtime: {
        model: 'claude-code/sonnet-5-5',
        chatMode: 'agent',
        permissionMode: 'auto-approve',
        intelligenceLevel: 'medium',
        speed: 'standard',
      },
    },
    request: {
      messages: [
        {
          id: `msg-${Math.random().toString(36).slice(2)}`,
          role: 'user',
          parts: [{ type: 'text', text: args.text }],
        },
      ],
    },
  } as unknown as BrowserShellChatStartRequest
}

function makeRecorder(): { sink: RuntimeAgentTurnSink; events: RuntimeAgentCanonicalEventInput[]; ends: Array<{ ok: boolean; reason?: string }> } {
  const events: RuntimeAgentCanonicalEventInput[] = []
  const ends: Array<{ ok: boolean; reason?: string }> = []
  return {
    events,
    ends,
    sink: {
      emitEvent: () => {},
      emitCanonicalEvents: (batch) => { events.push(...batch) },
      end: (payload) => { ends.push({ ok: payload.ok, reason: payload.reason }) },
    },
  }
}

async function waitUntil(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitUntil timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('Standalone chat cd parity and local switch_workspace({ machine: "local", path })', () => {
  it('grants homedir() in additionalDirectories for standalone chats only (not project chats)', async () => {
    const scratchDir = mkdtempSync(path.join(tmpdir(), 'radius-scratch-'))
    const projectDir = mkdtempSync(path.join(tmpdir(), 'radius-project-'))
    const clients: FakeSdkClient[] = []
    const clientOptions: Array<{ cwd: string; sdkOptions: { additionalDirectories?: string[] } }> = []
    const sessionIds = new Map<string, string>()

    const manager = new ClaudeCodeSessionManager({
      resolveNativeConfig: async () => ({ connected: true, mode: 'claude-config', env: {} }) as never,
      sessionStore: () => ({
        getClaudeSessionId: (id) => sessionIds.get(id) ?? null,
        setClaudeSessionId: (id, sid) => { sessionIds.set(id, sid) },
        commitRefusalRetry: () => {},
      }),
      createClient: (opts) => {
        clientOptions.push(opts as unknown as { cwd: string; sdkOptions: { additionalDirectories?: string[] } })
        const client = new FakeSdkClient()
        clients.push(client)
        return client
      },
    })

    try {
      const done1 = manager.startTurn({
        requestId: 'r1',
        chatId: 'standalone-chat',
        cwd: scratchDir,
        request: makeStartRequest({ conversationId: 'standalone-chat', text: 'hi' }),
        sink: makeRecorder().sink,
      })
      await waitUntil(() => clients.length === 1 && clients[0]!.sent.length > 0)
      clients[0]!.push({ type: 'system', subtype: 'init', session_id: '11111111-1111-4111-8111-111111111111' })
      clients[0]!.push({ type: 'result', subtype: 'success', is_error: false, session_id: '11111111-1111-4111-8111-111111111111' })
      await done1

      const done2 = manager.startTurn({
        requestId: 'r2',
        chatId: 'project-chat',
        cwd: projectDir,
        request: makeStartRequest({ conversationId: 'project-chat', text: 'hi', projectPath: projectDir }),
        sink: makeRecorder().sink,
      })
      await waitUntil(() => clients.length === 2 && clients[1]!.sent.length > 0)
      clients[1]!.push({ type: 'system', subtype: 'init', session_id: '22222222-2222-4222-8222-222222222222' })
      clients[1]!.push({ type: 'result', subtype: 'success', is_error: false, session_id: '22222222-2222-4222-8222-222222222222' })
      await done2

      assert.equal(clientOptions.length, 2)
      assert.ok(clientOptions[0]!.sdkOptions.additionalDirectories?.includes(homedir()))
      assert.ok(!clientOptions[1]!.sdkOptions.additionalDirectories?.includes(homedir()))
    } finally {
      await manager.closeAll()
      rmSync(scratchDir, { recursive: true, force: true })
      rmSync(projectDir, { recursive: true, force: true })
    }
  })

  it('re-roots local cwd, copies transcript, and persists the new local cwd across turns on switch_workspace({ machine: "local", path })', async () => {
    const startDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'radius-local-from-')))
    const targetDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'radius-local-to-')))
    const nonDirFile = path.join(targetDir, 'not-a-dir.txt')
    writeFileSync(nonDirFile, 'hi')

    const copiedTranscripts: Array<{ sessionId: string; from: ClaudePlace; to: ClaudePlace }> = []
    const sessionId = '33333333-3333-4333-8333-333333333333'
    const remoteSessions = new ClaudeCodeRemoteSessions({
      listHosts: () => [{ name: 'Cloud Mac (4a9c)', target: 'cloud:vm_0123456789abcdef01234a9c', cloudVmId: 'vm_0123456789abcdef01234a9c' }],
      copyTranscript: async (sid, from, to) => {
        copiedTranscripts.push({ sessionId: sid, from, to })
      },
      attachmentNames: async () => [],
    })

    type CapturedClientOpts = {
      cwd: string
      sdkOptions: {
        resume?: string
        mcpServers?: {
          radius_workspace?: {
            instance: {
              _registeredTools: {
                switch_workspace: {
                  handler: (input: Record<string, unknown>, extra: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>
                }
              }
            }
          }
        }
      }
    }
    const clients: FakeSdkClient[] = []
    const clientOpts: CapturedClientOpts[] = []
    const sessionIds = new Map<string, string>()
    const locations = new Map<string, SessionLocation | null>()

    const manager = new ClaudeCodeSessionManager({
      remoteSessions,
      remotePreferences: async () => ({ otherMacs: true, lendSignIn: false }),
      resolveNativeConfig: async () => ({ connected: true, mode: 'claude-config', env: {} }) as never,
      sessionStore: () => ({
        getClaudeSessionId: (id) => sessionIds.get(id) ?? null,
        setClaudeSessionId: (id, sid) => { sessionIds.set(id, sid) },
        getLocation: (id) => locations.get(id) ?? null,
        setLocation: (id, loc) => { locations.set(id, loc) },
        commitRefusalRetry: () => {},
      }),
      createClient: (opts) => {
        clientOpts.push(opts as unknown as CapturedClientOpts)
        const client = new FakeSdkClient()
        clients.push(client)
        return client
      },
    })

    try {
      const rec = makeRecorder()
      const turn1 = manager.startTurn({
        requestId: 'req-1',
        chatId: 'local-move-chat',
        cwd: startDir,
        request: makeStartRequest({ conversationId: 'local-move-chat', text: 'switch to targetDir' }),
        sink: rec.sink,
      })

      await waitUntil(() => clients.length === 1 && clients[0]!.sent.length > 0)
      clients[0]!.push({ type: 'system', subtype: 'init', session_id: sessionId })
      await new Promise((r) => setTimeout(r, 10))

      const tool = clientOpts[0]!.sdkOptions.mcpServers?.radius_workspace?.instance._registeredTools.switch_workspace
      assert.ok(tool)

      // Rejects relative paths, nonexistent folders, and regular files cleanly
      const rel = await tool.handler({ machine: 'local', path: 'relative/path' }, {})
      assert.equal(rel.isError, true)
      const missing = await tool.handler({ machine: 'local', path: path.join(targetDir, 'does-not-exist') }, {})
      assert.equal(missing.isError, true)
      const fileErr = await tool.handler({ machine: 'local', path: nonDirFile }, {})
      assert.equal(fileErr.isError, true)

      // Accepts valid local folder and schedules move
      const scheduled = await tool.handler({ machine: 'local', path: targetDir }, {})
      assert.equal(scheduled.isError, false)
      assert.match(scheduled.content[0]!.text, /scheduled/)

      // End turn 1 -> triggers performMove -> copies transcript -> restarts in targetDir
      clients[0]!.push({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId })

      await waitUntil(() => clients.length === 2 && clients[1]!.sent.length > 0)
      assert.equal(copiedTranscripts.length, 1)
      assert.equal(copiedTranscripts[0]!.from.cwd, startDir)
      assert.equal(copiedTranscripts[0]!.to.cwd, targetDir)
      assert.equal(clientOpts[1]!.cwd, targetDir)
      assert.equal(clientOpts[1]!.sdkOptions.resume, sessionId)

      clients[1]!.push({ type: 'system', subtype: 'init', session_id: sessionId })
      clients[1]!.push({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId })
      await turn1
      assert.equal(rec.ends[0]?.ok, true)

      // Subsequent turn even if caller passes old startDir stays in targetDir!
      const rec2 = makeRecorder()
      const turn2 = manager.startTurn({
        requestId: 'req-2',
        chatId: 'local-move-chat',
        cwd: startDir,
        request: makeStartRequest({ conversationId: 'local-move-chat', text: 'check pwd' }),
        sink: rec2.sink,
      })
      await waitUntil(() => clients[1]!.sent.length >= 2)
      clients[1]!.push({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId })
      await turn2
      assert.equal(clients.length, 2, 'reused session in targetDir without restarting in startDir')

      // Deletion guard checks effectiveCwd (moved targetDir), not only caller's original startDir
      blockWorkspaceActivity('wt-deleting', [targetDir])
      try {
        const blockedRec = makeRecorder()
        await manager.startTurn({
          requestId: 'req-3',
          chatId: 'local-move-chat',
          cwd: startDir,
          request: makeStartRequest({ conversationId: 'local-move-chat', text: 'blocked turn' }),
          sink: blockedRec.sink,
        })
        assert.equal(blockedRec.ends[0]?.ok, false)
        assert.equal(clients[1]!.sent.length, 2, 'did not send turn to blocked target worktree')
      } finally {
        unblockWorkspaceActivity('wt-deleting')
      }
    } finally {
      await manager.closeAll()
      rmSync(startDir, { recursive: true, force: true })
      rmSync(targetDir, { recursive: true, force: true })
    }
  })

  it('keeps local path switching available with Other Macs off and scopes local-path wording away from Codex', async () => {
    // Codex (default localPathSupported=false) keeps "Ignored for local"; Claude Code advertises local moves
    assert.match(SWITCH_WORKSPACE_PATH_DESCRIPTION, /Ignored for "local"/)
    assert.ok(!switchWorkspaceDescription([], null).includes('machine "local" and the folder path'))
    assert.match(switchWorkspacePathDescription(true), /switch this session's working directory/)
    assert.ok(switchWorkspaceDescription([], null, { localPathSupported: true }).includes('machine "local" and the folder path'))

    const startDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'radius-no-remote-from-')))
    const targetDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'radius-no-remote-to-')))
    const clients: FakeSdkClient[] = []
    const clientOpts: Array<{
      cwd: string
      sdkOptions: {
        mcpServers?: {
          radius_workspace?: {
            instance: {
              _registeredTools: {
                switch_workspace: {
                  handler: (input: Record<string, unknown>, extra: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>
                }
              }
            }
          }
        }
      }
    }> = []
    const sessionIds = new Map<string, string>()

    const manager = new ClaudeCodeSessionManager({
      remoteSessions: new ClaudeCodeRemoteSessions({
        listHosts: () => [],
        cloudMacsEnabled: () => false,
        copyTranscript: async () => {},
        attachmentNames: async () => [],
      }),
      remotePreferences: async () => ({ otherMacs: false, lendSignIn: false }),
      resolveNativeConfig: async () => ({ connected: true, mode: 'claude-config', env: {} }) as never,
      sessionStore: () => ({
        getClaudeSessionId: (id) => sessionIds.get(id) ?? null,
        setClaudeSessionId: (id, sid) => { sessionIds.set(id, sid) },
        commitRefusalRetry: () => {},
      }),
      createClient: (opts) => {
        clientOpts.push(opts as never)
        const client = new FakeSdkClient()
        clients.push(client)
        return client
      },
    })

    try {
      const done = manager.startTurn({
        requestId: 'req-local-only',
        chatId: 'local-only-chat',
        cwd: startDir,
        request: makeStartRequest({ conversationId: 'local-only-chat', text: 'hi' }),
        sink: makeRecorder().sink,
      })
      await waitUntil(() => clients.length === 1 && clients[0]!.sent.length > 0)
      clients[0]!.push({ type: 'system', subtype: 'init', session_id: '44444444-4444-4444-8444-444444444444' })
      await new Promise((r) => setTimeout(r, 10))

      const tool = clientOpts[0]!.sdkOptions.mcpServers?.radius_workspace?.instance._registeredTools.switch_workspace
      assert.ok(tool, 'switch_workspace is attached for local moves even when Other Macs is off')
      const localRes = await tool.handler({ machine: 'local', path: targetDir }, {})
      assert.equal(localRes.isError, false)
      const remoteRes = await tool.handler({ machine: 'mini', path: '/Users/dev/app' }, {})
      assert.equal(remoteRes.isError, true)

      // Abort turn cleanly without waiting for move continuation
      clients[0]!.push({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: '44444444-4444-4444-8444-444444444444' })
      await done
    } finally {
      await manager.closeAll()
      rmSync(startDir, { recursive: true, force: true })
      rmSync(targetDir, { recursive: true, force: true })
    }
  })
})
