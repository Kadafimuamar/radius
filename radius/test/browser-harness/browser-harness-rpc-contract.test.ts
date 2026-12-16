import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { BrowserHarnessRpcServer } from '../../src/main/features/browser-harness/rpc/browser-harness-rpc-core.ts'

const repoRoot = join(import.meta.dirname, '../../..')

async function postRpc(url: string, token: string | null, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
}

test('browser harness RPC bridge requires auth and preserves JSON-RPC correlation', async () => {
  const calls: unknown[] = []
  const server = new BrowserHarnessRpcServer(async (payload) => {
    calls.push(payload)
    return { echoed: payload.method }
  })
  try {
    const config = await server.ensureStarted()
    const denied = await postRpc(config.url, null, {
      jsonrpc: '2.0',
      id: 'denied',
      method: 'browser_state',
    })
    assert.equal(denied.status, 401)
    assert.equal(calls.length, 0)

    const allowed = await postRpc(config.url, config.token, {
      jsonrpc: '2.0',
      id: 'request-1',
      method: 'browser_state',
      params: { input: {} },
    })
    assert.equal(allowed.status, 200)
    assert.deepEqual(await allowed.json(), {
      jsonrpc: '2.0',
      id: 'request-1',
      result: { echoed: 'browser_state' },
    })
    assert.deepEqual(calls, [{
      method: 'browser_state',
      params: { input: {} },
    }])
  } finally {
    server.close()
  }
})

test('browser harness RPC bridge returns structured errors instead of process exceptions', async () => {
  const server = new BrowserHarnessRpcServer(async () => {
    throw new Error('boom')
  })
  try {
    const config = await server.ensureStarted()
    const response = await postRpc(config.url, config.token, {
      jsonrpc: '2.0',
      id: 'request-2',
      method: 'browser_run',
    })

    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32000,
        message: 'boom',
      },
    })
  } finally {
    server.close()
  }
})

test('browser harness RPC singleton delegates to the Electron-backed service', async () => {
  const source = await readFile(
    join(repoRoot, 'radius/src/main/features/browser-harness/rpc/browser-harness-rpc-server.ts'),
    'utf8',
  )

  assert.match(source, /new BrowserHarnessRpcServer/)
  assert.match(source, /browserHarnessService\.handleRpc/)
})

test('browser harness RPC transport sets timeout and propagates JSON-RPC errors', async () => {
  // The HTTP transport is the shared browser-use module; every out-of-process harness
  // (pi child process, external agent-harness worker) rides it.
  const source = await readFile(
    join(repoRoot, 'radius/src/main/lib/browser-use/rpc.ts'),
    'utf8',
  )

  assert.match(source, /const DEFAULT_RPC_TIMEOUT_MS = 35_000/)
  assert.match(source, /timeout: timeoutMs/)
  assert.match(source, /SLOW_RPC_METHOD_TIMEOUTS\[method\] \?\? DEFAULT_RPC_TIMEOUT_MS/)
  assert.match(source, /request\.destroy\(new Error\('Browser harness RPC request timed out\.'\)\)/)
  assert.match(source, /statusCode < 200 \|\| statusCode >= 300/)
  assert.match(source, /if \(parsed && parsed\.error\)/)
  assert.match(source, /reject\(new Error\(parsed\.error\.message \|\| 'Browser harness RPC failed\.'\)\)/)
  assert.match(source, /authorization: 'Bearer ' \+ endpointConfig\.token/)
})

test('geometry subscriptions require auth and release listeners on disconnect and server shutdown', async () => {
  let calls = 0, disposed = 0
  const server = new BrowserHarnessRpcServer(async () => null, (targetId, send) => {
    calls++
    assert.equal(targetId, 'target-1')
    send({ revisions: [], throughMs: 123 })
    return () => { disposed++ }
  })
  try {
    const config = await server.ensureStarted()
    const url = new URL('/recording-geometry?targetId=target-1', config.url)
    assert.equal((await fetch(url)).status, 401)
    assert.equal(calls, 0)
    const controller = new AbortController()
    const response = await fetch(url, { headers: { authorization: `Bearer ${config.token}` }, signal: controller.signal })
    assert.match(response.headers.get('content-type')!, /ndjson/)
    const reader = response.body!.getReader()
    assert.deepEqual(JSON.parse(new TextDecoder().decode((await reader.read()).value)), { revisions: [], throughMs: 123 })
    controller.abort()
    for (let i = 0; i < 50 && disposed === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(disposed, 1)
    const second = await fetch(url, { headers: { authorization: `Bearer ${config.token}` } })
    server.close()
    await second.body!.cancel()
    for (let i = 0; i < 50 && disposed < 2; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(disposed, 2)
  } finally { server.close() }
})

test('an initial geometry history larger than the HTTP high-water mark remains readable', async () => {
  const history = { revisions: Array.from({ length: 512 }, (_, revision) => ({ revision, changedAtMs: revision,
    updating: false, viewport: { width: 1024, height: 640 }, scale: 0.5, zoomFactor: 1 })), throughMs: 999 }
  const server = new BrowserHarnessRpcServer(async () => null, (_, send) => { send(history); return () => {} })
  const controller = new AbortController()
  try {
    const config = await server.ensureStarted()
    const response = await fetch(new URL('/recording-geometry?targetId=A', config.url), {
      headers: { authorization: `Bearer ${config.token}` }, signal: controller.signal,
    })
    const reader = response.body!.getReader()
    let text = ''
    while (!text.includes('\n')) {
      const chunk = await reader.read()
      assert.equal(chunk.done, false)
      text += new TextDecoder().decode(chunk.value)
    }
    assert.deepEqual(JSON.parse(text), history)
  } finally { controller.abort(); server.close() }
})
