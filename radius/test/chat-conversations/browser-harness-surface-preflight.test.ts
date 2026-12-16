import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '../..')

function readRadiusSource(path: string): string {
  return readFileSync(resolve(repoRoot, path), 'utf8')
}

test('The browser harness does not move fullscreen chat to side chat on browser_navigate', () => {
  const surfaceSource = readRadiusSource('src/renderer/features/chat/components/chat-surface.tsx')

  assert.doesNotMatch(surfaceSource, /toolName \|\| ''\)\.toLowerCase\(\) === 'browser_navigate'/)
  assert.doesNotMatch(surfaceSource, /browserNavigateTransitionCallIdsRef/)
  assert.doesNotMatch(surfaceSource, /hostActions\.openDocked\(undefined, activeConversation\.browserTabId\)/)
  assert.doesNotMatch(surfaceSource, /prepareSend:\s*piBrowserHarnessChatTarget/)
  assert.doesNotMatch(surfaceSource, /shouldPreparePiBrowserHarnessSurface/)
  assert.doesNotMatch(surfaceSource, /buildPiBrowserHarnessNewtabBodyPatch/)
})
