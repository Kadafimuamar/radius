import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import test from 'node:test'

const require = createRequire(import.meta.url)
const { build } = createRequire(require.resolve('vite/package.json'))('esbuild')
const root = resolve(import.meta.dirname, '../..')
const built = await build({ absWorkingDir: root, bundle: true, write: false, metafile: true,
  platform: 'node', format: 'esm', tsconfig: 'tsconfig.test.json',
  stdin: { resolveDir: root, contents: "export {createLazyWorktreeIpc,worktreeCommands} from './src/main/features/worktrees/lazy-worktree-ipc.ts';" },
  plugins: [{ name: 'unloaded-worktree-runtime', setup(build) {
    build.onResolve({ filter: /.*/ }, args => {
      if (args.kind === 'dynamic-import') return { path: args.path, external: true }
      if (args.path === 'electron') return { path: args.path, namespace: 'electron-stub' }
    })
    build.onLoad({ filter: /.*/, namespace: 'electron-stub' }, () => ({ contents: 'export const ipcMain={};', loader: 'js' }))
  } }],
})
const { createLazyWorktreeIpc, worktreeCommands } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`)
function fixture(load = async register => register) {
  const handlers = new Map(), calls = []
  let loads = 0
  const register = port => worktreeCommands.forEach(channel => port.handle(channel, (_event, value) => { calls.push([channel, value]); return value }))
  const lazy = createLazyWorktreeIpc({ handle: (channel, handler) => handlers.set(channel, handler) },
    async () => { loads++; return load(register, loads) })
  const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false })
  lazy.register()
  return { lazy, sender, calls, handlers, loads: () => loads,
    invoke: (channel = worktreeCommands[0], value = 'result', frame = sender.mainFrame) =>
      handlers.get(channel)({ sender, senderFrame: frame }, value) }
}
test('boot registers all descriptions without loading Git or dialog code', () => {
  assert.doesNotMatch(Object.keys(built.metafile.inputs).join('\n'), /\/worktree-ipc\.ts$|\/worktree-service\.ts$|github-cli-auth|worktree-delete-dialog/m)
  const f = fixture(); f.lazy.register(); f.lazy.stop()
  assert.equal(f.loads(), 0); assert.equal(f.handlers.size, 8)
})
test('first concurrent commands share loading and preserve arguments/results', async () => {
  const f = fixture()
  assert.deepEqual(await Promise.all(worktreeCommands.map((channel, index) => f.invoke(channel, index))), [0, 1, 2, 3, 4, 5, 6, 7])
  assert.equal(f.loads(), 1); assert.equal(f.calls.length, 8)
  assert.equal(f.sender.eventNames().length, 0)
})
for (const event of ['did-navigate', 'render-process-gone', 'destroyed', 'shutdown']) {
  test(`retirement during worktree loading prevents backend calls: ${event}`, async () => {
    let release
    const gate = new Promise(resolve => { release = resolve })
    const f = fixture(async register => { await gate; return register })
    const pending = f.invoke()
    if (event === 'shutdown') f.lazy.stop()
    else f.sender.emit(event)
    release()
    await assert.rejects(pending)
    assert.equal(f.calls.length, 0); assert.equal(f.sender.eventNames().length, 0)
  })
}
test('failed or incomplete loading can retry but cannot install partial handlers', async () => {
  for (const failure of ['import', 'partial']) {
    const f = fixture(async (register, attempt) => {
      if (attempt > 1) return register
      if (failure === 'import') throw Error('Import failed')
      return port => port.handle(worktreeCommands[0], () => { throw Error('Partial handler ran') })
    })
    await assert.rejects(f.invoke())
    assert.equal(f.calls.length, 0)
    assert.equal(await f.invoke(), 'result')
    assert.equal(f.loads(), 2)
  }
})
test('subframes and stopped callers never start loading', async () => {
  const f = fixture()
  await assert.rejects(f.invoke(undefined, undefined, {}))
  f.lazy.stop()
  await assert.rejects(f.invoke())
  assert.equal(f.loads(), 0)
})
