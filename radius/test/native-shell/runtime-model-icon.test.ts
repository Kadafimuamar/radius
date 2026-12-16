import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
const require = createRequire(import.meta.url)
const glyphs = require('@inspector/brand-icons/glyphs') as typeof import('@inspector/brand-icons/glyphs')
const { brandIconMarkup } = glyphs
const icons = {} as typeof import('@inspector/brand-icons')
const source = readFileSync(new URL('../../../packages/brand-icons/src/index.tsx', import.meta.url), 'utf8')
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, {
  exports: icons, require: (name: string) => name === './glyphs' ? glyphs : require(name),
})
const { Claude, Cursor, OpenAI, ZLM } = icons
import { runtimeProviderIconName, runtimeModelIconName } from '../../src/renderer/features/chat/runtime/runtime-model-icon'

test('boot model icons use the exact same SVG markup as each hydrated brand icon', () => {
  for (const [name, component] of Object.entries({ openai: OpenAI, claude: Claude, cursor: Cursor, zai: ZLM })) {
    assert.equal(brandIconMarkup(name as Parameters<typeof brandIconMarkup>[0]),
      renderToStaticMarkup(createElement(component, { className: 'size-3.5' })), name)
  }
})

test('runtime model icon selection is shared by boot seeds and React', () => {
  assert.equal(runtimeProviderIconName('codex-bridge'), 'openai')
  assert.equal(runtimeProviderIconName('claude-code'), 'claude')
  assert.equal(runtimeProviderIconName('cursor'), 'cursor')
  assert.equal(runtimeProviderIconName('unknown'), undefined)
  assert.equal(runtimeModelIconName({ provider: 'codex-bridge' }), 'openai')
  assert.equal(runtimeModelIconName({ provider: 'claude-code' }), 'claude')
  assert.equal(runtimeModelIconName({}), undefined)
})
