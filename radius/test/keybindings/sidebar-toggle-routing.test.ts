import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

import { BrowserShortcutsProvider } from '../../src/renderer/lib/shortcuts/browser-shortcuts-provider.tsx'
import { WEBSITE_KEYBINDING_EVENT } from '../../src/renderer/lib/shortcuts/keybindings-state.ts'
import { getWindowRendererBrowserShortcutTransport } from '../../src/renderer/lib/shortcuts/renderer-browser-shortcut-transport.ts'
import { getDefaultConflictPolicy, getShortcut, normalizeAcceleratorForCompare, type BrowserShortcutTriggerEvent } from '../../src/shared/shortcuts/contracts.ts'

test('sidebar shortcuts use immediate main delivery and deduplicate the website fallback', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>')
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    IS_REACT_ACT_ENVIRONMENT: Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT'),
  }
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  let onShortcut: (event: BrowserShortcutTriggerEvent) => void = () => {}
  let mainFallbacks = 0
  let toggles = 0
  const definition = getShortcut('sidebar.toggle')!
  assert.equal(getDefaultConflictPolicy(definition), 'radius-first')
  assert.notEqual(definition.register, 'never-global')
  Object.assign(window, {
    browserShell: {
      runBrowserShortcut: async (id: string, options: { source: string }) => {
        assert.equal(id, 'sidebar.toggle')
        assert.deepEqual(options, { source: 'keyboard' })
        mainFallbacks += 1
        toggles += 1
      },
      onBrowserShortcut: (callback: typeof onShortcut) => {
        onShortcut = callback
        return () => {}
      },
      getKeybindingsSnapshot: async () => ({
        version: 1,
        platform: 'darwin',
        commands: [{
          ...definition,
          display: '⌘S',
          normalizedAccelerator: normalizeAcceleratorForCompare('CommandOrControl+S', 'darwin'),
          normalizedAlternateAccelerators: [],
          conflictPolicy: 'radius-first',
        }],
      }),
      onKeybindingsUpdated: () => () => {},
    },
  })
  const root = createRoot(document.getElementById('root')!)
  const timers: Array<{ callback: () => void; delay: number }> = []
  const originalTimeout = window.setTimeout
  window.setTimeout = ((callback: () => void, delay: number) => {
    timers.push({ callback, delay })
    return timers.length
  }) as typeof window.setTimeout
  const sendWebsiteShortcut = () => window.dispatchEvent(new dom.window.CustomEvent(WEBSITE_KEYBINDING_EVENT, {
    detail: { accelerator: 'CommandOrControl+S', defaultPrevented: false },
  }))
  const flushFallback = () => {
    const timer = timers.shift()
    assert.equal(timer?.delay, 50)
    timer!.callback()
  }
  try {
    await act(async () => {
      root.render(React.createElement(BrowserShortcutsProvider, {
        handlers: { 'sidebar.toggle': () => { toggles += 1 } },
        children: null,
      }))
    })
    sendWebsiteShortcut()
    assert.equal(toggles, 0)
    flushFallback()
    assert.equal(toggles, 1)
    assert.equal(mainFallbacks, 1)

    onShortcut({ id: 'sidebar.toggle', dispatchedAtEpochMs: Date.now() })
    assert.equal(toggles, 2)
    assert.equal(timers.length, 0)
    assert.equal(mainFallbacks, 1, 'main delivery invokes the registered handler immediately')
    sendWebsiteShortcut()
    flushFallback()
    assert.equal(toggles, 2)

    sendWebsiteShortcut()
    onShortcut({ id: 'sidebar.toggle' })
    assert.equal(toggles, 3)
    flushFallback()
    assert.equal(toggles, 3)
    onShortcut({ id: 'sidebar.toggle' })
    onShortcut({ id: 'sidebar.toggle' })
    assert.equal(toggles, 5)
    assert.equal(mainFallbacks, 1, 'website duplicates do not invoke main again')
  } finally {
    await act(async () => root.unmount())
    getWindowRendererBrowserShortcutTransport().dispose()
    window.setTimeout = originalTimeout
    Object.assign(globalThis, previous)
    dom.window.close()
  }
})
