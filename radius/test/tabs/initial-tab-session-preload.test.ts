import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import {
  normalizeBrowserShellTabSessionSnapshot,
  TAB_SESSION_INITIAL_ARGUMENT,
} from '../../src/shared/tabs/tab-session'

const require = createRequire(import.meta.url)
const ts: typeof import('typescript') = require('typescript')
const filename = new URL('../../src/preload/lib/browser-shell.ts', import.meta.url)
const source = ts.createSourceFile(filename.pathname, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true)
const names = new Set(['decodeBase64UrlPayload', 'readInitialTabSessionArgument'])
const functions = source.statements.filter(statement => ts.isFunctionDeclaration(statement)
  && statement.name && names.has(statement.name.text))
assert.equal(functions.length, names.size)
const code = ts.transpileModule(functions.map(statement => statement.getText(source)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText

function read(argv: string[]) {
  const warnings: unknown[][] = []
  // Execute the actual production functions with browser globals only. Node's
  // Buffer/require are deliberately absent, matching the packaged failure.
  const snapshot = runInNewContext(`${code}\nreadInitialTabSessionArgument()`, {
    atob, TextDecoder, Uint8Array, process: { argv },
    TAB_SESSION_INITIAL_ARGUMENT, normalizeBrowserShellTabSessionSnapshot,
    console: { warn: (...args: unknown[]) => warnings.push(args) },
  })
  return { snapshot, warnings }
}

test('packaged preload decodes the initial UTF-8 tab seed without Node globals', () => {
  for (const title of ['Plain title', '日本語 — café 👩🏽‍💻', 'الحياة', 'A', 'AB', 'ABC']) {
    const seed = { version: 3, tabs: [{ id: 'one', url: 'https://example.test/', title }], groups: [], activeTabId: 'one' }
    const encoded = Buffer.from(JSON.stringify(seed)).toString('base64url')
    const result = read(['Radius', '--unrelated', TAB_SESSION_INITIAL_ARGUMENT + encoded])
    assert.deepEqual(JSON.parse(JSON.stringify(result.snapshot)), normalizeBrowserShellTabSessionSnapshot(seed))
    assert.deepEqual(result.warnings, [])
  }
})

test('missing and invalid seeds retain the existing safe fallback', () => {
  assert.deepEqual(read(['Radius']), { snapshot: null, warnings: [] })
  for (const encoded of ['%', 'A', Buffer.from('not json').toString('base64url')]) {
    const result = read([TAB_SESSION_INITIAL_ARGUMENT + encoded])
    assert.equal(result.snapshot, null)
    assert.equal(result.warnings.length, 1)
  }
  const result = read([TAB_SESSION_INITIAL_ARGUMENT + Buffer.from('null').toString('base64url')])
  assert.equal(result.snapshot, null)
  assert.deepEqual(result.warnings, [])
})
