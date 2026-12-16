import assert from 'node:assert/strict'
import test from 'node:test'

import { rendererTabDisplayMetadataStore } from '../../src/renderer/features/tabs/state/renderer-tab-display-metadata-store.ts'

test('tab display metadata store normalizes values and suppresses equivalent updates', () => {
  const tabId = 91_001
  let notifications = 0
  const unsubscribe = rendererTabDisplayMetadataStore.subscribe(() => {
    notifications += 1
  })

  try {
    assert.equal(rendererTabDisplayMetadataStore.set(tabId, {
      displayTitle: '  Working tree  ',
      displayTitleSource: 'diff',
      faviconOverride: '  data:image/png;base64,abc  ',
      faviconStatus: 'streaming',
      faviconBadgeColor: '  #7DAFEF  ',
      faviconTheme: 'light',
      hoverPreviewText: '  Changed files  ',
      diffStats: { additions: -4, deletions: 3 },
    }), true)
    assert.deepEqual(rendererTabDisplayMetadataStore.get(tabId), {
      chatIndicators: null,
      displayTitle: 'Working tree',
      displayTitleSource: 'diff',
      faviconOverride: 'data:image/png;base64,abc',
      faviconStatus: 'streaming',
      faviconBadgeColor: '#7DAFEF',
      faviconTheme: null,
      hoverPreviewText: 'Changed files',
      diffStats: { additions: 0, deletions: 3 },
    })
    assert.equal(notifications, 1)

    assert.equal(rendererTabDisplayMetadataStore.set(tabId, {
      displayTitle: 'Working tree',
      displayTitleSource: 'diff',
      faviconOverride: 'data:image/png;base64,abc',
      faviconStatus: 'streaming',
      faviconBadgeColor: '#7DAFEF',
      faviconTheme: null,
      hoverPreviewText: 'Changed files',
      diffStats: { additions: 0, deletions: 3 },
    }), false)
    assert.equal(notifications, 1)
  } finally {
    rendererTabDisplayMetadataStore.set(tabId, null)
    unsubscribe()
  }
})

test('tab display metadata store deletes empty values and prunes closed tabs', () => {
  const retainedTabId = 91_002
  const removedTabId = 91_003

  try {
    assert.equal(rendererTabDisplayMetadataStore.set(retainedTabId, {
      faviconTheme: 'dark',
    }), true)
    assert.equal(rendererTabDisplayMetadataStore.set(removedTabId, {
      displayTitle: 'Closing tab',
    }), true)
    assert.equal(rendererTabDisplayMetadataStore.prune(new Set([retainedTabId])), true)
    assert.equal(rendererTabDisplayMetadataStore.get(retainedTabId)?.faviconTheme, 'dark')
    assert.equal(rendererTabDisplayMetadataStore.get(removedTabId), undefined)

    assert.equal(rendererTabDisplayMetadataStore.set(retainedTabId, {
      displayTitle: '   ',
      hoverPreviewText: '',
    }), true)
    assert.equal(rendererTabDisplayMetadataStore.get(retainedTabId), undefined)
    assert.equal(rendererTabDisplayMetadataStore.prune(new Set()), false)
  } finally {
    rendererTabDisplayMetadataStore.set(retainedTabId, null)
    rendererTabDisplayMetadataStore.set(removedTabId, null)
  }
})
