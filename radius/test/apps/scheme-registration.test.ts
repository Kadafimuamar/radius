import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { RADIUS_APP_VIEW_SCHEME as SHARED_APP_SCHEME } from '../../src/shared/apps/view-scheme'
import { RADIUS_WEBUI_PRIVILEGED_SCHEME } from '../../src/shared/radius-webui-resource-bundles/scheme'
import { CHAT_VISUALIZATION_SCHEME } from '../../src/shared/chat/visualization-contracts'
import { RADIUS_APP_VIEW_SCHEME } from '../../src/main/features/apps/app-view-host'

type Scheme = { scheme: string; privileges: Record<string, boolean> }
const root = resolve(import.meta.dirname, '../..')
const read = (path: string): string => readFileSync(resolve(root, path), 'utf8')
const baseline: Scheme[] = [
  RADIUS_WEBUI_PRIVILEGED_SCHEME,
  { scheme: CHAT_VISUALIZATION_SCHEME, privileges: { standard: true, secure: true } },
  { scheme: 'radius-file-preview', privileges: {
    standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true,
  } },
]

// Execute only the startup helper with a fake Electron module. Each load has
// its own registration latch and environment; no native runtime is started.
function fixture(enabled?: string) {
  const calls: Scheme[][] = []
  const state = { ready: false, secureSchemes: [] as string[] }
  const env: Record<string, string | undefined> = { RADIUS_EXPERIMENTAL_APPS: enabled }
  const dependencies: Record<string, unknown> = {
    electron: {
      app: { isReady: () => state.ready },
      protocol: { registerSchemesAsPrivileged: (schemes: Scheme[]) => {
        calls.push(structuredClone(schemes))
        // Model the fork's replacement (not merge) of child secure-schemes.
        state.secureSchemes = Array.from(schemes.filter(scheme => scheme.privileges.secure), scheme => scheme.scheme)
      } },
    },
    '@main/lib/files/file-preview-stream': { BROWSER_SHELL_FILE_PREVIEW_SCHEME: 'radius-file-preview' },
    '@shared/radius-webui-resource-bundles': { RADIUS_WEBUI_PRIVILEGED_SCHEME },
    '@shared/chat/visualization-contracts': { CHAT_VISUALIZATION_SCHEME },
  }
  const code = ts.transpileModule(read('src/main/features/radius-webui-resource-bundles/register-scheme.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const exports = {} as { registerRadiusWebUiSchemeBeforeReady(): void }
  runInNewContext(code, { exports, process: { env }, require: (name: string) => {
    assert.ok(Object.hasOwn(dependencies, name), `Unexpected startup dependency: ${name}`)
    return dependencies[name]
  } })
  return { register: exports.registerRadiusWebUiSchemeBeforeReady, calls, state, env }
}

test('disabled Apps keep the existing three privileged schemes in one registration', () => {
  for (const enabled of [undefined, '', '0', 'true']) {
    const f = fixture(enabled)
    f.register()
    assert.deepEqual(f.calls, [baseline])
    assert.deepEqual(f.state.secureSchemes, baseline.map(scheme => scheme.scheme))
  }
})

test('enabled Apps never re-register the native-owned app scheme', () => {
  const f = fixture('1')
  f.register()
  assert.equal(SHARED_APP_SCHEME, RADIUS_APP_VIEW_SCHEME)
  assert.deepEqual(f.calls, [baseline])
  assert.deepEqual(f.state.secureSchemes, baseline.map(scheme => scheme.scheme))
  assert.ok(f.calls.flat().every(scheme => scheme.scheme !== RADIUS_APP_VIEW_SCHEME))
})

test('the no-argument registration stays idempotent and rejects an initial post-ready call', () => {
  for (const enabled of [undefined, '1']) {
    const f = fixture(enabled)
    f.register()
    f.env.RADIUS_EXPERIMENTAL_APPS = enabled === '1' ? '0' : '1'
    f.state.ready = true
    f.register()
    assert.equal(f.calls.length, 1)
    assert.equal(f.calls[0].length, 3)
  }
  const late = fixture('1')
  late.state.ready = true
  assert.throws(late.register, /before app is ready/)
  assert.equal(late.calls.length, 0)
})

test('main and Apps bootstrap do not perform a second scheme registration', () => {
  const main = read('src/main/index.ts')
  const bootstrap = read('src/main/features/apps/bootstrap.ts')
  assert.equal(main.match(/registerRadiusWebUiSchemeBeforeReady\(\)/g)?.length, 1)
  assert.ok(main.indexOf('registerRadiusWebUiSchemeBeforeReady()') < main.indexOf('app.whenReady()'))
  for (const source of [main, bootstrap]) {
    assert.doesNotMatch(source, /registerRadiusAppsBeforeReady|registerRadiusAppViewScheme|registerSchemesAsPrivileged/)
  }
})
