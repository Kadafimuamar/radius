import assert from 'node:assert/strict'
import test from 'node:test'
import { createApplicationServiceCleanup } from '../../src/renderer/browser-runtime/application-service-cleanup'

test('document cleanup releases every owner in dependency order after failures', () => {
  const released: string[] = [], failure = new Error('snapshot unsubscribe failed')
  const cleanup = createApplicationServiceCleanup([
    () => { released.push('snapshot'); throw failure },
    () => { released.push('chat'); throw new Error('chat unsubscribe failed') },
    () => { released.push('tabs') },
  ])
  assert.throws(cleanup, error => error === failure)
  assert.deepEqual(released, ['snapshot', 'chat', 'tabs'])
  cleanup()
  assert.deepEqual(released, ['snapshot', 'chat', 'tabs'])
})

test('reentrant document cleanup does not repeat or skip owners', () => {
  const released: string[] = []
  const cleanup = createApplicationServiceCleanup([
    () => { released.push('snapshot'); cleanup() },
    () => { released.push('chat'); cleanup() },
    () => { released.push('tabs') },
  ])
  cleanup()
  cleanup()
  assert.deepEqual(released, ['snapshot', 'chat', 'tabs'])
})

test('cleanup keeps its owner list stable if a release installs a replacement', () => {
  const released: string[] = []
  const owners = [() => { released.push('old') }]
  const old = createApplicationServiceCleanup(owners)
  owners[0] = () => { released.push('new') }
  const replacement = createApplicationServiceCleanup(owners)
  old()
  assert.deepEqual(released, ['old'])
  replacement()
  assert.deepEqual(released, ['old', 'new'])
})

test('even an undefined thrown value reports failure after remaining cleanup', () => {
  let released = false, threw = false
  const cleanup = createApplicationServiceCleanup([
    () => { throw undefined },
    () => { released = true },
  ])
  try { cleanup() } catch (error) { threw = true; assert.equal(error, undefined) }
  assert.equal(threw, true)
  assert.equal(released, true)
})
