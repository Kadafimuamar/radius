import assert from 'node:assert/strict'
import test from 'node:test'

import type { NativeBrowserShellTabsSourceSnapshot } from '../../src/renderer/features/native-shell/native-browser-shell-tabs-source.ts'
import {
  buildChatPageVisibilityPayload,
  RendererChatPageVisibilityService,
} from '../../src/renderer/features/tabs/runtime/renderer-chat-page-visibility-service.ts'

test('chat visibility payload preserves native WebContents visibility signals', () => {
  assert.deepEqual(buildChatPageVisibilityPayload(
    { tabId: 7, url: 'radius://chat/?id=one', loading: true },
    {
      id: 7,
      boundToViewport: true,
      viewportVisible: false,
      pageVisible: true,
      lifecycleVisibility: 'hidden',
      loading: false,
    },
    7,
  ), {
    browserTabId: 7,
    inSplitPane: false,
    active: true,
    pageVisible: true,
    viewportVisible: false,
    boundToViewport: true,
    lifecycleVisibility: 'hidden',
    loading: false,
    source: 'tab-runtime',
  })
})

test('chat visibility service follows the authoritative source without React', async () => {
  const sent: Array<{ channel: string; payload: unknown }> = []
  const scheduled: Array<() => void> = []
  const cancelled: unknown[] = []
  let sourceListener: (() => void) | null = null
  let readyListener: ((request: { browserTabId: number }) => void) | null = null
  let sourceReleases = 0
  let readyReleases = 0
  let activeTabId: number | null = 7
  let split = false
  const webContents = {
    id: 7,
    url: 'radius://chat/?id=one',
    loading: false,
    boundToViewport: true,
    viewportVisible: true,
    pageVisible: true,
    lifecycleVisibility: 'visible',
    internalPages: {
      whenReady: async () => {},
      send: (channel: string, payload: unknown) => {
        sent.push({ channel, payload })
      },
    },
  }
  const snapshot = () => ({
    activeTabId,
    tabSlots: [{ split, leaves: split ? [{ tabId: 7 }, { tabId: 8 }] : [{ tabId: 7 }] }],
    tabs: [{ tabId: 7, url: 'radius://chat/?id=one', loading: false }],
    getWebContentsById: (tabId: number) => tabId === 7 ? webContents : null,
  } as unknown as NativeBrowserShellTabsSourceSnapshot)
  const service = new RendererChatPageVisibilityService(
    {
      available: () => true,
      subscribeReady: (listener) => {
        readyListener = listener
        return () => { readyReleases += 1 }
      },
    },
    {
      cancel: (timer) => { cancelled.push(timer) },
      schedule: (callback) => {
        scheduled.push(callback)
        return callback as unknown as ReturnType<typeof setTimeout>
      },
    },
  )
  const owner = {}
  service.bind(owner, {
    getSnapshot: snapshot,
    subscribe: (listener) => {
      sourceListener = listener
      return () => { sourceReleases += 1 }
    },
  })
  await Promise.resolve()

  assert.ok(sent.length >= 2)
  assert.equal((sent[0]?.payload as { active?: boolean }).active, true)
  const sentAfterReady = sent.length
  readyListener?.({ browserTabId: 7 })
  assert.equal(sent.length, sentAfterReady + 1)

  split = true
  sourceListener?.()
  assert.equal((sent.at(-1)?.payload as { inSplitPane?: boolean }).inSplitPane, true)
  split = false
  sourceListener?.()
  assert.equal((sent.at(-1)?.payload as { inSplitPane?: boolean }).inSplitPane, false)

  activeTabId = null
  sourceListener?.()
  assert.equal((sent.at(-1)?.payload as { active?: boolean }).active, false)

  for (const callback of scheduled.splice(0)) callback()
  assert.ok(sent.length >= sentAfterReady + 3)

  assert.equal(service.release({}), false)
  assert.equal(service.release(owner), true)
  assert.equal(sourceReleases, 1)
  assert.equal(readyReleases, 1)
  assert.ok(cancelled.length >= 0)
})
