import { traceBrowserTool } from '../../src/main/features/browser-harness/telemetry/scope.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import * as activity from '../../src/main/features/browser-harness/cursor/activity-scope.ts'

const executable = ts.transpileModule(readFileSync(new URL(
  '../../src/main/features/browser-harness/rpc/browser-harness-service.ts', import.meta.url,
), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText

test('production RPC scopes live input and tool titles independently of action recording, including failures', async () => {
  const updates: unknown[][] = [], labels: unknown[][] = [], previews: unknown[] = []
  let fail = false
  let controlsTab = true
  const lease = { requestId: 'r', turnId: 't', token: 'test' }
  const dependencies: Record<string, unknown> = {
    '../telemetry/production.ts': { observeBrowserTool: (_method: string, _context: unknown, _input: unknown, run: (admitted: () => void) => Promise<unknown>) => traceBrowserTool({ tool: 'browser_run', provider: 'codex', app_version: '1.0.0', build_sha: 'unknown', release_channel: 'nightly', environment: 'development', timeout_ms: 30000, unresolved_after_ms: 90000 }, () => {}, run) },
    '../operations/browser-harness-constants.ts': { READ_ONLY_BROWSER_HARNESS_METHODS: new Set() },
    '../operations/index.ts': { browserHarnessOperations: { runCode: async () => {
      assert.equal(activity.hasBrowserCursorActivityScope(), true)
      activity.validateBrowserCursorInput(42)
      activity.publishBrowserCursorInput(42, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: 80, y: 90, button: 'none' })
      if (fail) throw new Error('page failure')
      return 'done'
    } } },
    '../operations/run.ts': { resolveBrowserRunActionTraceMode: () => 'off', resolveFailureSnapshotDirForMode: () => null },
    '../session/index.ts': {
      browserSessions: { peek: () => ({ activePage: { isLive: () => true, wc: { id: 42 } } }) },
      assertBrowserTabControlHeld: (id: number, value: unknown) => {
        assert.equal(id, 42)
        assert.equal(value, lease)
        if (!controlsTab) throw new Error('This agent no longer controls the browser tab.')
      },
    },
    '../page-session/index.ts': {},
    '../user-runtime/failure-snapshot.ts': {},
    './browser-harness-control-lease.ts': { assertBrowserHarnessControlLeaseActive: (value: unknown) => assert.equal(value, lease) },
    '../cursor/activity-scope.ts': activity,
    '../preview/agent-browser-preview.ts': { scheduleAgentBrowserPreview: (context: unknown) => previews.push(context) },
    '../cursor/browser-harness-cursor.ts': {
      updateBrowserHarnessCursorActivity: (...args: unknown[]) => updates.push(args),
      setBrowserHarnessCursorLabel: (...args: unknown[]) => labels.push(args),
    },
  }
  const exports = {} as typeof import('../../src/main/features/browser-harness/rpc/browser-harness-service.ts')
  vm.runInNewContext(executable, { exports, require: (name: string) => {
    assert.ok(name in dependencies, `Unexpected dependency: ${name}`)
    return dependencies[name]
  } })
  const payload = { method: 'browser_run', params: { context: { controlLease: lease }, input: { title: 'Inspect page controls' } } }
  assert.equal(await exports.browserHarnessService.handleRpc(payload), 'done')
  assert.equal(updates.length, 2)
  assert.equal(updates[1][0], lease)
  assert.equal(updates[1][1], 42)
  assert.equal(updates[1][3], 'Inspect page controls')
  assert.deepEqual(updates[1][2], { action: 'move', point: { x: 80, y: 90 }, pressed: false })
  assert.deepEqual(labels, [[lease, 'Inspect page controls']])
  // Once for the nested input, once when the tool call settles.
  assert.deepEqual(previews, [payload.params.context, payload.params.context])
  assert.equal(activity.hasBrowserCursorActivityScope(), false)
  fail = true
  await assert.rejects(exports.browserHarnessService.handleRpc(payload), /page failure/)
  assert.equal(previews.length, 4, 'a failed call still refreshes the preview')
  assert.deepEqual(labels, [[lease, 'Inspect page controls'], [lease, 'Inspect page controls']])
  assert.equal(activity.hasBrowserCursorActivityScope(), false)
  controlsTab = false
  await assert.rejects(exports.browserHarnessService.handleRpc(payload), /no longer controls/)
  assert.equal(updates.length, 5, 'the final rejected call publishes no input activity')
})
