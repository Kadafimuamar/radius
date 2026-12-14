import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

import { JSDOM } from 'jsdom'

import type { ChatCreationSeed } from '../../src/shared/chat/chat-creation-seed'
import type { NewtabPresentationSeed } from '../../src/shared/internal-pages/newtab-presentation-seed'

// The chat boot shell is the static first frame painted before React loads.
// It must already show the runtime the tab will settle on (model, effort,
// speed, permission mode, focus hint) and the settled start screen, so the
// app's hydration does not visibly change the composer.

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.includes('?inline') || /\.(png|svg)(\?.*)?$/.test(specifier)) {
      return {
        shortCircuit: true,
        url: `data:text/javascript,export default ${JSON.stringify('data:image/svg+xml;base64,test')}`,
      }
    }
    const resolved = nextResolve(specifier, context)
    // Under a sync resolve hook, workspace packages without "type": "module"
    // resolve as CommonJS; their ESM TypeScript sources must load as modules.
    if (specifier.startsWith('@inspector/') && resolved.format === 'commonjs') {
      return { ...resolved, format: 'module' }
    }
    return resolved
  },
})

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'radius://newtab/' })
const globals = globalThis as Record<string, unknown>
for (const key of ['window', 'document', 'HTMLElement', 'HTMLImageElement', 'HTMLTextAreaElement', 'Node', 'Event', 'KeyboardEvent']) {
  globals[key] = (dom.window as unknown as Record<string, unknown>)[key]
}
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0)
globals.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id)

const { mountChatBootShell } = await import('../../src/renderer/internal-pages/chat/boot-shell')

function seed(runtime: Partial<NewtabPresentationSeed['runtime']> = {}, selection: Partial<NewtabPresentationSeed['runtime']['selection']> = {}): NewtabPresentationSeed {
  return {
    schemaVersion: 1,
    generation: 'g1',
    profile: { id: 'p', colorId: 'blue', colorHex: '#3366ff', offTheRecord: false },
    runtime: {
      selection: {
        provider: 'claude-code',
        model: 'sonnet',
        intelligenceLevel: 'high',
        speed: 'standard',
        permissionMode: 'default',
        ...selection,
      } as NewtabPresentationSeed['runtime']['selection'],
      modelLabel: 'Sonnet',
      intelligenceLabel: 'High',
      intelligenceBars: 3,
      intelligenceTotalBars: 4,
      showIntelligence: true,
      showSpeed: false,
      ...runtime,
    },
  }
}

function creationSeed(defaultBrowserPrompt: ChatCreationSeed['defaultBrowserPrompt']): ChatCreationSeed {
  return { version: 1, generation: 'c1', project: null, branch: null, defaultBrowserPrompt }
}

function mount(options: Parameters<typeof mountChatBootShell>[0]): Element {
  // Each mount replaces the previous shell element (mount is a no-op while one
  // is present); dismissal is one-shot per page, so it is not used here.
  document.body.innerHTML = ''
  mountChatBootShell(options)
  const shell = document.body.firstElementChild
  assert.ok(shell, 'boot shell mounted')
  return shell
}

function label(shell: Element, ariaLabel: string): string | undefined {
  return shell.querySelector(`[aria-label="${ariaLabel}"] .t3-control-label`)?.textContent ?? undefined
}

test('boot shell shows the seeded model, effort and focus hint', () => {
  const shell = mount({ startSurface: true, presentationSeed: seed() })
  assert.equal(label(shell, 'Select model'), 'Sonnet')
  assert.equal(label(shell, 'Reasoning effort'), 'High')
  assert.equal(shell.querySelector('[data-radius-boot-composer-focus-hint]')?.textContent, '⌘E to focus')
  assert.ok(shell.querySelector('[data-radius-boot-composer-input]'), 'composer textarea is present')
})

test('boot shell falls back to the default model label and hides effort when the runtime has none', () => {
  const fallback = mount({ startSurface: true })
  assert.equal(label(fallback, 'Select model'), 'Opus')

  const noEffort = mount({ startSurface: true, presentationSeed: seed({ showIntelligence: false }) })
  assert.equal(noEffort.querySelector('[aria-label="Reasoning effort"]'), null)
})

test('boot shell shows the speed toggle only when the runtime offers speed, reflecting the selection', () => {
  assert.equal(mount({ startSurface: true, presentationSeed: seed() }).querySelector('[aria-label="Fast"]'), null)
  const fast = mount({ startSurface: true, presentationSeed: seed({ showSpeed: true }, { speed: 'fast' }) })
  assert.equal(fast.querySelector('[aria-label="Fast"]')?.getAttribute('aria-pressed'), 'true')
  const standard = mount({ startSurface: true, presentationSeed: seed({ showSpeed: true }) })
  assert.equal(standard.querySelector('[aria-label="Fast"]')?.getAttribute('aria-pressed'), 'false')
})

test('boot shell permission control reflects the seeded permission mode', () => {
  const permission = (mode: string) => {
    const shell = mount({ startSurface: true, presentationSeed: seed({}, { permissionMode: mode } as never) })
    const control = shell.querySelector('.chat-input-permission-toggle')
    assert.ok(control, `permission control for ${mode}`)
    return { label: control.getAttribute('aria-label'), tone: control.getAttribute('data-tone') }
  }
  assert.deepEqual(permission('default'), { label: 'Default permissions', tone: '' })
  assert.deepEqual(permission('ask'), { label: 'Ask every time', tone: '' })
  assert.deepEqual(permission('auto-approve'), { label: 'Auto approve', tone: '' })
  assert.deepEqual(permission('bypass'), { label: 'Full access', tone: 'warning' })
})

test('the start surface renders the settled start screen; a conversation surface does not', () => {
  const start = mount({ startSurface: true, presentationSeed: seed() })
  assert.ok(start.querySelector('.internal-chat-start-screen.internal-chat-start-screen--settled'))
  assert.equal(start.querySelector('.internal-chat-start-logo'), null)
  const conversation = mount({ startSurface: false, presentationSeed: seed() })
  assert.equal(conversation.querySelector('.internal-chat-start-screen'), null)
})

test('the project start greeting shows only the heading and its project picker', () => {
  const shell = mount({
    startSurface: true,
    projectAttachment: { projectPath: '/workspace/demo', projectLabel: 'demo' },
  })
  const greeting = shell.querySelector('.internal-chat-start-greeting')
  assert.equal(greeting?.querySelector('h1')?.textContent, 'What should we build in demo?')
  assert.equal(greeting?.querySelector('button')?.textContent, 'demo')
  assert.equal(greeting?.querySelector('.internal-chat-start-logo'), null)
})

test('the default-browser banner appears only on a start surface whose creation seed says visible', () => {
  const selector = '.newtab-default-browser-prompt'
  assert.ok(mount({ startSurface: true, creationSeed: creationSeed('visible') }).querySelector(selector))
  assert.equal(mount({ startSurface: true, creationSeed: creationSeed('unknown') }).querySelector(selector), null)
  assert.equal(mount({ startSurface: true, creationSeed: creationSeed('dismissed') }).querySelector(selector), null)
  assert.equal(mount({ startSurface: true }).querySelector(selector), null)
  assert.equal(mount({ startSurface: false, creationSeed: creationSeed('visible') }).querySelector(selector), null)
})
