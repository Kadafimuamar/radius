import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { validateMoveCommand, encodeWindowId } from '../../../packages/radius-cli/src/protocol'
import { AutomationSpaces } from '../../src/main/features/automation/automation-spaces'

// Exercise the production dispatcher with only its Electron/IPC host replaced.
const source = readFileSync(new URL('../../src/main/features/automation/automation-server.ts', import.meta.url), 'utf8')
const parsed = ts.createSourceFile('automation-server.ts', source, ts.ScriptTarget.Latest, true)
const dispatcher = parsed.statements.find((statement): statement is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === 'executeCommand')
assert(dispatcher, 'production dispatcher must exist')
const executable = ts.transpileModule(dispatcher.getText(parsed), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

function fixture(appsHandler?: (access: string, command: unknown) => Promise<unknown>) {
  const window = { id: 1, space: 'home', host: 1 }
  const windows = [window, { id: 99, space: 'work', host: 99 }]
  const spaces = new AutomationSpaces({
    listSpaces: () => [
      { id: 'home', profileId: 'p', name: 'Home', color: 'blue' as const, createdAtMs: 1 },
      { id: 'work', profileId: 'p', name: 'Work', color: 'blue' as const, createdAtMs: 1 },
      { id: 'private', profileId: 'q', name: 'Private', color: 'blue' as const, createdAtMs: 1 },
    ],
    windows: () => windows,
    spaceForWindow: target => ({ id: target.space, profileId: 'p', name: target.space, color: 'blue', createdAtMs: 1 }),
    sharesSurface: (a, b) => a.host === b.host,
  })
  const routes: unknown[][] = []
  let rejected = false
  const context = vm.createContext({
    spaces, validateMoveCommand, encodeWindowId, appsHandler,
    isMainChatCommand: () => false,
    routeToRenderer: async (...args: unknown[]) => {
      routes.push(args)
      if (rejected) throw Object.assign(new Error('native rejected'), { code: 'COMMAND_CONFLICT' })
      windows.push({ id: 2, space: 'work', host: 1 })
      return { id: 'tab_12', movedTabIds: ['tab_12', 'tab_13'], spaceId: 'work' }
    },
  })
  vm.runInContext(executable, context)
  const dispatch = vm.runInContext('executeCommand', context) as (
    command: unknown, access: string, target: unknown,
  ) => Promise<unknown>
  return { routes, reject: () => { rejected = true }, execute: (command: unknown) => dispatch(command, 'agent', { window }) }
}

test('Space reads never dispatch mutations and expose cold destination eligibility', async () => {
  const f = fixture()
  const list = await f.execute({ resource: 'space', verb: 'list' }) as Array<Record<string, unknown>>
  assert.equal(list.find(space => space.id === 'work')?.canMoveTo, true)
  assert.deepEqual(list.find(space => space.id === 'work')?.windowIds, [])
  const result = await f.execute({ resource: 'space', verb: 'get', subject: 'home' }) as Record<string, unknown>
  assert.equal(result.current, true)
  assert.deepEqual(f.routes, [])
})

test('Space move waits for the renderer and returns the actual same-surface destination window', async () => {
  const f = fixture()
  const command = { resource: 'tab', verb: 'move', subject: 'tab_12', options: { spaceId: 'work', timeoutMs: 60000 } }
  const result = await f.execute(command) as Record<string, unknown>
  assert.equal(result.sourceWindowId, 'window_1')
  assert.deepEqual(result.destinationWindowIds, ['window_2'])
  assert.deepEqual(result.movedTabIds, ['tab_12', 'tab_13'])
  assert.equal(f.routes.length, 1)
  assert.equal(f.routes[0][1], command)
  assert.equal(f.routes[0][2], 60000)
})

test('server rejects missing, same-Space, cross-Profile and conflicting destinations before IPC', async () => {
  for (const [options, code] of [
    [{ spaceId: 'deleted' }, 'SPACE_NOT_FOUND'],
    [{ spaceId: 'home' }, 'INVALID_REQUEST'],
    [{ spaceId: 'private' }, 'INVALID_REQUEST'],
    [{ spaceId: 'work', groupId: 'group_target' }, 'INVALID_REQUEST'],
  ] as const) {
    const f = fixture()
    await assert.rejects(f.execute({ resource: 'tab', verb: 'move', subject: 'tab_12', options }), { code })
    assert.deepEqual(f.routes, [])
  }
})

test('server propagates failed destination adoption without a successful receipt', async () => {
  const f = fixture()
  f.reject()
  await assert.rejects(f.execute({ resource: 'group', verb: 'move', subject: 'group_source', options: { spaceId: 'work' } }), { code: 'COMMAND_CONFLICT' })
  assert.equal(f.routes[0][2], 25_000)
})

test('Apps and Space commands use their separate production dispatch paths', async () => {
  const appCalls: unknown[][] = []
  const f = fixture(async (...args) => { appCalls.push(args); return { id: 'app-instance' } })
  const command = { resource: 'apps', verb: 'call', options: { operation: 'apps.list' } }
  assert.deepEqual(await f.execute(command), { id: 'app-instance' })
  assert.deepEqual(appCalls, [['agent', command]])
  await f.execute({ resource: 'space', verb: 'list' })
  assert.equal(appCalls.length, 1)
  assert.deepEqual(f.routes, [])
  await assert.rejects(f.execute({ resource: 'apps', verb: 'host.split' }), { code: 'CAPABILITY_UNAVAILABLE' })
  await assert.rejects(fixture().execute(command), { code: 'CAPABILITY_UNAVAILABLE' })
  assert.equal(appCalls.length, 1)
  assert.deepEqual(f.routes, [])
})
