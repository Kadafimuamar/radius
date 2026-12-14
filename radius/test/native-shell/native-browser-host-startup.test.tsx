import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import React from 'react'
import { renderToString } from 'react-dom/server'
import ts from 'typescript'

for (const scenario of [
  { name: 'authenticated', authenticated: true, authDisabled: false, checking: false, runtime: true, authLoads: 0 },
  { name: 'explicitly auth-disabled', authenticated: false, authDisabled: true, checking: false, runtime: true, authLoads: 0 },
  { name: 'still checking', authenticated: false, authDisabled: false, checking: true, runtime: false, authLoads: 0 },
  { name: 'signed out', authenticated: false, authDisabled: false, checking: false, runtime: false, authLoads: 1 },
]) {
  test(`native host startup ${scenario.name} loads only the required auth surface`, async () => {
    let authLoads = 0, runtimeStarts = 0
    const snapshot = { session: { authenticated: scenario.authenticated, authDisabled: scenario.authDisabled }, checking: scenario.checking }
    const dependencies: Record<string, unknown> = {
      react: React,
      '@renderer/features/auth/renderer-auth-session-store': { rendererAuthSessionStore: {
        subscribe: () => () => {}, getSnapshot: () => snapshot, start: () => {},
      } },
      '@renderer/features/tabs/hooks/use-browser-shell-benchmark-bridge': { useBrowserShellBenchmarkBridge: () => {} },
      '@renderer/features/tabs/hooks/use-browser-tab-runtime': { useBrowserTabRuntime: () => {
        runtimeStarts++; return { currentProfile: { id: 'synthetic' }, runtime: {} }
      } },
      './browser-window-frame-presentation': { useBrowserWindowFramePresentation: () => ({
        frameStyle: {}, privateBrowsing: false, windowContext: { mode: 'browser' },
      }) },
    }
    const exports: { default?: React.ComponentType } = {}
    const code = ts.transpileModule(readFileSync(new URL('../../src/renderer/app/native-browser-host-app.tsx', import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
    }).outputText
    runInNewContext(code, { exports, window: { browserShell: { isTestBridgeEnabled: false } },
      require: (id: string) => {
        if (id === './AuthGate') { authLoads++; return { AuthGate: () => <div data-test-auth-gate="" /> } }
        if (id in dependencies) return dependencies[id]
        throw Error(`Unexpected dependency: ${id}`)
      },
    })
    assert.ok(exports.default)
    const html = renderToString(React.createElement(exports.default))
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(html.includes('data-native-browser-content-host'), scenario.runtime)
    assert.equal(runtimeStarts, scenario.runtime ? 1 : 0)
    assert.equal(authLoads, scenario.authLoads, 'Do not import compatibility auth just to return its children')
    if (scenario.checking) assert.match(html, /Loading Radius Browser/)
  })
}
