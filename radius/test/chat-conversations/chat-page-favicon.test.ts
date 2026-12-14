import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CHAT_PAGE_CONVERSATION_DARK_FAVICON_DATA_URI,
  CHAT_PAGE_CONVERSATION_FAVICON_DATA_URI,
  CHAT_PAGE_DONE_DARK_FAVICON_DATA_URI,
  CHAT_PAGE_DONE_FAVICON_DATA_URI,
  CHAT_PAGE_STREAMING_DARK_FAVICON_DATA_URI,
  CHAT_PAGE_STREAMING_FAVICON_DATA_URI,
  DIFFS_PAGE_FAVICON_DATA_URI,
  RADIUS_INTERNAL_PAGE_DARK_FAVICON_DATA_URI,
  RADIUS_INTERNAL_PAGE_FAVICON_DATA_URI,
  TERMINAL_PAGE_FAVICON_DATA_URI,
  SUBAGENT_PAGE_FAVICON_DATA_URI,
  getSubagentFaviconDataUri,
  getBrowserTabFaviconsForUrl,
  getFilePageFaviconDataUri,
  isRadiusInternalPageFavicon,
} from '../../src/renderer/features/tabs/lib/chat-page-favicon.ts'

test('native child chats keep a distinct subagent icon regardless of parent activity or theme', () => {
  for (const theme of ['light', 'dark'] as const) for (const status of [undefined, 'streaming', 'done'] as const) {
    assert.deepEqual(getBrowserTabFaviconsForUrl('radius://chat/?id=parent&subagent=claude%3Asession%3Achild',
      [], null, status, null, null, theme), [SUBAGENT_PAGE_FAVICON_DATA_URI])
  }
  assert.notEqual(SUBAGENT_PAGE_FAVICON_DATA_URI, CHAT_PAGE_CONVERSATION_FAVICON_DATA_URI)
  const atlas = getSubagentFaviconDataUri('Atlas')
  assert.notEqual(atlas, getSubagentFaviconDataUri('Lyra'))
  assert.equal(atlas, getSubagentFaviconDataUri(' atlas '))
  assert.deepEqual(getBrowserTabFaviconsForUrl('radius://chat/?id=parent&subagent=child&subagentName=Atlas',
    [], null), [atlas])
})

test('Radius internal page URLs use the full Radius logomark favicon', () => {
  for (const url of [
    'radius://chat/',
    'radius://chat/?id=chat-1',
    'radius://newtab/',
    'radius://chat/',
    'radius://chat/?id=legacy-chat-1',
    'radius://chat/',
    'chrome://newtab',
    'chrome://new-tab-page/',
  ]) {
    assert.deepEqual(
      getBrowserTabFaviconsForUrl(
        url,
        ['data:image/png;base64,generic'],
        null,
      ),
      [RADIUS_INTERNAL_PAGE_FAVICON_DATA_URI],
    )
  }

  assert.match(RADIUS_INTERNAL_PAGE_FAVICON_DATA_URI, /^data:image\/png;base64,/)
})

test('Radius internal page favicon can be emitted as theme-specific artwork', () => {
  assert.deepEqual(
    getBrowserTabFaviconsForUrl(
      'radius://chat/',
      ['data:image/png;base64,generic'],
      null,
      null,
      null,
      null,
      'dark',
    ),
    [RADIUS_INTERNAL_PAGE_DARK_FAVICON_DATA_URI],
  )
  assert.match(RADIUS_INTERNAL_PAGE_DARK_FAVICON_DATA_URI, /^data:image\/png;base64,/)
  assert.notEqual(RADIUS_INTERNAL_PAGE_DARK_FAVICON_DATA_URI, RADIUS_INTERNAL_PAGE_FAVICON_DATA_URI)
})

test('chrome webui URLs use the Radius logomark favicon when Chromium emits no favicon', () => {
  for (const url of [
    'chrome://password-manager',
    'chrome://password-manager/passwords',
    'chrome://settings/security',
  ]) {
    assert.deepEqual(
      getBrowserTabFaviconsForUrl(
        url,
        [],
        null,
      ),
      [RADIUS_INTERNAL_PAGE_FAVICON_DATA_URI],
    )
  }
})

test('diffs page URLs use the diffs favicon asset', () => {
  for (const url of [
    'radius://diffs/',
    'radius://diffs/?projectPath=%2Frepo%2Fapp',
    'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/pages/diffs/index.html?projectPath=%2Frepo%2Fapp',
  ]) {
    assert.deepEqual(
      getBrowserTabFaviconsForUrl(
        url,
        ['data:image/png;base64,generic'],
        null,
      ),
      [DIFFS_PAGE_FAVICON_DATA_URI],
    )
  }

  assert.match(DIFFS_PAGE_FAVICON_DATA_URI, /^data:image\/png;base64,/)
  assert.notEqual(DIFFS_PAGE_FAVICON_DATA_URI, RADIUS_INTERNAL_PAGE_FAVICON_DATA_URI)
})

test('files page URLs use a file-type favicon derived from the selected file', () => {
  const favicon = getFilePageFaviconDataUri('/repo/app/page.tsx')
  for (const url of [
    'radius://files/?path=%2Frepo%2Fapp%2Fpage.tsx',
    'radius://files/?path=%2Frepo%2Fapp%2Fpage.tsx',
    'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/pages/files/index.html?path=%2Frepo%2Fapp%2Fpage.tsx',
    'chrome-extension://ipfpagldkkhnhogkiickbhfhealnoimd/repo/app/page.tsx:12',
  ]) {
    assert.deepEqual(
      getBrowserTabFaviconsForUrl(
        url,
        [],
        null,
      ),
      [favicon],
    )
  }
  assert.match(favicon, /^data:image\/svg\+xml/)
  assert.match(decodeURIComponent(favicon.split(',')[1] ?? ''), /data-radius-file-favicon="true"/)
  assert.match(decodeURIComponent(favicon.split(',')[1] ?? ''), /data-radius-file-icon="react\|blue"/)
})

test('files page URLs keep the page-emitted file favicon when it changes in-page', () => {
  const emittedFavicon = getFilePageFaviconDataUri('/repo/app/SKILL.md')
  assert.deepEqual(
    getBrowserTabFaviconsForUrl(
      'radius://files/?path=%2Frepo%2Fapp%2Fpage.tsx',
      [emittedFavicon],
      null,
    ),
    [emittedFavicon],
  )
})

test('files page URLs keep dimensional artwork instead of a stale flat Seti PNG', () => {
  const generatedFavicon = getFilePageFaviconDataUri('/repo/app/page.tsx')
  const renderedSetiFavicon = 'data:image/png;base64,seti-rendered'

  assert.deepEqual(
    getBrowserTabFaviconsForUrl(
      'radius://files/?path=%2Frepo%2Fapp%2Fpage.tsx',
      [generatedFavicon, renderedSetiFavicon],
      null,
    ),
    [generatedFavicon],
  )
})

test('chat streaming status retains the conversation favicon for a separate trailing spinner', () => {
  assert.deepEqual(
    getBrowserTabFaviconsForUrl(
      'radius://chat/?id=chat-1',
      ['data:image/png;base64,generic'],
      null,
      'streaming',
    ),
    [CHAT_PAGE_CONVERSATION_FAVICON_DATA_URI],
  )
  assert.doesNotMatch(decodeURIComponent(CHAT_PAGE_CONVERSATION_FAVICON_DATA_URI), /<animate/)
})

test('chat conversation favicon uses the Lucide chat bubble without an unread dot', () => {
  assert.match(CHAT_PAGE_CONVERSATION_FAVICON_DATA_URI, /^data:image\/svg\+xml/)
  const decoded = decodeURIComponent(CHAT_PAGE_CONVERSATION_FAVICON_DATA_URI.split(',')[1] ?? '')
  assert.match(decoded, /<path d="M7\.9 20A9 9 0 1 0 4 16\.1L2 22Z"/)
  assert.doesNotMatch(decoded, /<circle /)
})

test('chat done status swaps the tab favicon to a chat bubble with a blue dot', () => {
  assert.deepEqual(
    getBrowserTabFaviconsForUrl(
      'radius://chat/?id=chat-1',
      ['data:image/png;base64,generic'],
      null,
      'done',
      '#7DAFEF',
    ),
    [CHAT_PAGE_DONE_FAVICON_DATA_URI],
  )
  assert.match(CHAT_PAGE_DONE_FAVICON_DATA_URI, /^data:image\/svg\+xml/)
  const decoded = decodeURIComponent(CHAT_PAGE_DONE_FAVICON_DATA_URI.split(',')[1] ?? '')
  assert.match(decoded, /<path d="M7\.9 20A9 9 0 1 0 4 16\.1L2 22Z"/)
  assert.match(decoded, /<circle cx="18\.5" cy="5\.5" r="4" fill="#2F80ED"/)
})

test('chat dark theme favicons use white artwork while preserving the blue done dot', () => {
  assert.deepEqual(
    getBrowserTabFaviconsForUrl(
      'radius://chat/?id=chat-1',
      ['data:image/png;base64,generic'],
      null,
      'streaming',
      null,
      null,
      'dark',
    ),
    [CHAT_PAGE_CONVERSATION_DARK_FAVICON_DATA_URI],
  )
  assert.deepEqual(
    getBrowserTabFaviconsForUrl(
      'radius://chat/?id=chat-1',
      ['data:image/png;base64,generic'],
      null,
      'done',
      '#7DAFEF',
      null,
      'dark',
    ),
    [CHAT_PAGE_DONE_DARK_FAVICON_DATA_URI],
  )

  const streaming = decodeURIComponent(CHAT_PAGE_STREAMING_DARK_FAVICON_DATA_URI.split(',')[1] ?? '')
  const conversation = decodeURIComponent(CHAT_PAGE_CONVERSATION_DARK_FAVICON_DATA_URI.split(',')[1] ?? '')
  const done = decodeURIComponent(CHAT_PAGE_DONE_DARK_FAVICON_DATA_URI.split(',')[1] ?? '')
  assert.match(streaming, /color="#FFFFFF"/)
  assert.match(conversation, /stroke="#FFFFFF"/)
  assert.match(done, /stroke="#FFFFFF"/)
  assert.match(done, /fill="#2F80ED"/)
})

test('Radius internal page favicon can be identified for Chrome theming', () => {
  assert.equal(isRadiusInternalPageFavicon(RADIUS_INTERNAL_PAGE_FAVICON_DATA_URI), true)
  assert.equal(isRadiusInternalPageFavicon(` ${RADIUS_INTERNAL_PAGE_FAVICON_DATA_URI} `), true)
  assert.equal(isRadiusInternalPageFavicon(RADIUS_INTERNAL_PAGE_DARK_FAVICON_DATA_URI), false)
  assert.equal(isRadiusInternalPageFavicon(CHAT_PAGE_STREAMING_FAVICON_DATA_URI), true)
  assert.equal(isRadiusInternalPageFavicon(CHAT_PAGE_CONVERSATION_FAVICON_DATA_URI), false)
  assert.equal(isRadiusInternalPageFavicon(CHAT_PAGE_DONE_FAVICON_DATA_URI), false)
  assert.equal(isRadiusInternalPageFavicon(TERMINAL_PAGE_FAVICON_DATA_URI), false)
  assert.equal(isRadiusInternalPageFavicon(DIFFS_PAGE_FAVICON_DATA_URI), false)
  assert.equal(isRadiusInternalPageFavicon(getFilePageFaviconDataUri('/repo/app/page.tsx')), false)
  assert.equal(isRadiusInternalPageFavicon('https://example.com/favicon.ico'), false)
  assert.equal(isRadiusInternalPageFavicon(null), false)
})

test('terminal page metadata can override the internal-page favicon with the terminal icon', () => {
  assert.deepEqual(
    getBrowserTabFaviconsForUrl(
      'radius://terminal/',
      ['data:image/png;base64,generic'],
      null,
      null,
      null,
      TERMINAL_PAGE_FAVICON_DATA_URI,
    ),
    [TERMINAL_PAGE_FAVICON_DATA_URI],
  )
  assert.match(
    decodeURIComponent(TERMINAL_PAGE_FAVICON_DATA_URI.split(',')[1] ?? ''),
    /<rect x="10" y="10" width="40" height="40" rx="8"\/><path d="M20 25 25 30 20 35M32\.5 35H40"/,
  )
})

test('non-internal page URLs keep web contents favicons', () => {
  assert.deepEqual(
    getBrowserTabFaviconsForUrl(
      'https://example.com',
      ['https://example.com/favicon.ico'],
      null,
    ),
    ['https://example.com/favicon.ico'],
  )
})

test('non-internal page URLs can fall back to a single favicon value', () => {
  assert.deepEqual(
    getBrowserTabFaviconsForUrl('about:blank', undefined, 'data:image/png;base64,fallback'),
    ['data:image/png;base64,fallback'],
  )
})
