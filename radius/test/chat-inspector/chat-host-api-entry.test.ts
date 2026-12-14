import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const mainPath = new URL('../../src/renderer/internal-pages/chat/main.tsx', import.meta.url)

type CoronaAgent = Record<string, unknown>

function installCoronaAgent(agent: CoronaAgent | undefined): () => void {
  const root = globalThis as { window?: unknown }
  const previous = root.window
  root.window = agent ? { chrome: { corona: { agent } } } : {}
  return () => { root.window = previous }
}

async function loadHostApi() {
  return import('../../src/renderer/internal-pages/chat/chat-host-api')
}

test('every chat-host-api binding imported by the chat page entry is exported', async () => {
  const source = await readFile(mainPath, 'utf8')
  const imports = [...source.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s+from\s+'\.\/chat-host-api'/g)]
    .filter(match => !match[1])
    .flatMap(match => match[2].split(','))
    .map(name => name.trim())
    .filter(name => name && !name.startsWith('type '))
    .map(name => name.split(/\s+as\s+/)[0])
  assert.ok(imports.includes('readInternalPageInspector'), 'chat page should wire the inspector through chat-host-api')

  const hostApi = await loadHostApi() as Record<string, unknown>
  for (const name of imports) {
    assert.notEqual(hostApi[name], undefined, `chat-host-api is missing export ${name} imported by main.tsx`)
  }
})

test('readInternalPageInspector forwards to chrome.corona.agent.inspector', async () => {
  const { readInternalPageInspector } = await loadHostApi()
  const calls: unknown[] = []
  const response = { ok: true, fixture: 'inspector' }
  const restore = installCoronaAgent({
    sendCommand: () => {},
    onSnapshot: () => () => {},
    inspector: async (request: unknown) => { calls.push(request); return response },
  })
  try {
    const request = { conversationId: 'chat-1' } as Parameters<typeof readInternalPageInspector>[0]
    assert.equal(await readInternalPageInspector(request), response)
    assert.deepEqual(calls, [request])
  } finally {
    restore()
  }
})

test('readInternalPageInspector rejects when the host lacks the inspector API', async () => {
  const { readInternalPageInspector } = await loadHostApi()
  const request = { conversationId: 'chat-1' } as Parameters<typeof readInternalPageInspector>[0]
  for (const agent of [undefined, { sendCommand: () => {}, onSnapshot: () => () => {} }]) {
    const restore = installCoronaAgent(agent)
    try {
      await assert.rejects(readInternalPageInspector(request), /Chat inspector is unavailable/)
    } finally {
      restore()
    }
  }
})
