import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import * as contracts from '../../src/shared/dialogs/contracts.ts'
import * as failureResponse from '../../src/shared/dialogs/failure-response.ts'
import { JavaScriptDialogRegistry } from '../../src/main/features/dialogs/javascript-dialog-registry.ts'
import * as windowCloseStall from '../../src/main/windows/window-close-stall.ts'
import * as unloadPromptWaiver from '../../src/main/windows/unload-prompt-waiver.ts'

let nextParentId = 500

function harness(closing = false) {
  const registry = new JavaScriptDialogRegistry()
  const owner = Object.assign(new EventEmitter(), { id: 31 })
  const target = Object.assign(new EventEmitter(), { id: 73, debugger: new EventEmitter(), isDestroyed: () => false })
  const parent = Object.assign(new EventEmitter(), { id: nextParentId++, webContents: owner, isDestroyed: () => false,
    getNativeWindowHandle: () => Buffer.alloc(8),
    getBrowserTab: (id: number) => id === 9001 ? { webContents: target } : null })
  let handler!: (_event: unknown, request: contracts.BrowserShellJavaScriptDialogRequest) => Promise<contracts.BrowserShellJavaScriptDialogResponse>
  let nativeResolve!: (result: unknown) => void
  let hides = 0, tracked = 0
  let closePromptShown = false
  const closeDecisions: boolean[] = []
  let payload: Record<string, unknown> = {}, focusOwner = () => {}
  let updateBounds!: (_event: unknown, request: contracts.BrowserShellJavaScriptDialogBoundsUpdate) => void
  const bridge = {
    isAvailable: () => true,
    showWorktreeDeleteDialogWithShowFailure: (_id: string, _handle: Buffer, options: Record<string, unknown>, focus: () => void) => {
      payload = options; focusOwner = focus
      return new Promise((resolve) => { nativeResolve = resolve })
    },
    showWorktreeCreateDialogWithShowFailure: () => new Promise((resolve) => { nativeResolve = resolve }),
    // Deliberately does NOT call the native response callback. Cancellation
    // must settle and remove presentation listeners independently of AppKit.
    hideWorktreeDeleteDialog: () => { hides++; return true },
    hideWorktreeCreateDialog: () => { hides++; return true },
  }
  const dependencies: Record<string, unknown> = {
    '../../windows/close-diagnostic-events': { traceClose: () => {} },
    electron: {
      BrowserWindow: { fromWebContents: () => parent },
      ipcMain: { on: (_channel: string, callback: typeof updateBounds) => { updateBounds = callback },
        handle: (_channel: string, callback: typeof handler) => { handler = callback } },
      nativeTheme: {}, dialog: { showMessageBox: () => { throw new Error('unexpected fallback') } },
    },
    'node:crypto': { randomUUID },
    '@main/windows/app-quit-presentation': { appQuitPresentation: { presentPrompt: () => null } },
    '@main/windows/window-close-stall': windowCloseStall,
    '@main/windows/unload-prompt-waiver': unloadPromptWaiver,
    '../profiles/window-manager/profile-space-presentation': { profileSpaceHost: () => parent,
      presentProfileSpaceClosePrompt: () => {
        if (!closing) return null
        closePromptShown = true
        return (accepted: boolean) => closeDecisions.push(accepted)
      },
    },
    '@main/features/worktrees/native-worktree-delete-dialog-bridge': { getNativeWorktreeDeleteDialogBridge: () => bridge },
    '@shared/dialogs/contracts': contracts,
    '@shared/dialogs/failure-response': failureResponse,
    '@shared/files/contracts': { FILE_VIEWER_DISCARD_CONFIRMATION_MESSAGE: 'discard' },
    '@main/features/native-shell/native-browser-shell': {
      getNativeBrowserShellDialogPresentation: () => ({ visible: false, keyboardActive: false }),
      subscribeNativeBrowserShellPresentation: () => () => {},
    },
    './native-javascript-dialog-presentation': { trackNativeJavaScriptDialogPresentation: () => { tracked++; return () => { tracked-- } } },
    './javascript-dialog-registry.ts': { javaScriptDialogs: registry },
  }
  const source = readFileSync(resolve(import.meta.dirname, '../../src/main/features/dialogs/javascript-dialogs.ts'), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports: Record<string, () => void> = {}
  runInNewContext(compiled, { exports, require: (name: string) => {
    assert.ok(name in dependencies, `Unexpected import ${name}`)
    return dependencies[name]
  }, console, URL, AbortController })
  exports.registerJavaScriptDialogHandlers()
  return { registry, owner, target, parent,
    open: (kind: contracts.BrowserShellJavaScriptDialogKind) => handler({ sender: owner }, {
      dialogId: 'fixture', kind, ownerTabId: 9001, origin: 'https://example.com', message: 'Test dialog', presentationScope: 'page',
    }),
    decide: (value: unknown) => nativeResolve(value),
    closeDecisions, get closePromptShown() { return closePromptShown }, get payload() { return payload },
    focusOwner: () => focusOwner(),
    hideFromRenderer: () => updateBounds({ sender: owner }, { dialogId: 'fixture', visible: false, keyboardActive: false }),
    get hides() { return hides }, get tracked() { return tracked },
  }
}

for (const decision of ['accept', 'cancel']) test(`window close confirmation ${decision} uses existing host independently of hidden owner`, async () => {
  const h = harness(true)
  const response = h.open('beforeunload')
  assert.equal(h.closePromptShown, true)
  // A window close waits on this question, however long the user takes.
  assert.equal(windowCloseStall.windowUnloadPrompts(h.parent.id).window, 1)
  assert.equal(h.payload.presentationScope, 'window')
  assert.equal(h.payload.keyboardActive, true)
  assert.equal(h.payload.pageViewportBounds, undefined)
  assert.equal(h.tracked, 0, 'inactive owner viewport must not control confirmation visibility')
  h.focusOwner() // A hidden owner must not receive a focus request.
  h.hideFromRenderer() // The hidden renderer must not dismiss the host confirmation.
  h.decide(decision)
  assert.equal((await response).action, decision)
  assert.deepEqual(h.closeDecisions, [decision === 'accept'])
  const answered = windowCloseStall.windowUnloadPrompts(h.parent.id)
  assert.equal(answered.window, 0)
  assert.notEqual(answered.answeredAt, null, 'the close gets its limit from this answer')
  // Whichever way the window closes, nothing about it is kept.
  h.parent.emit('closed')
  assert.deepEqual(windowCloseStall.windowUnloadPrompts(h.parent.id), { window: 0, tab: 0, answeredAt: null })
})

test('a leave question left on its tab is not one a window close can wait on', async () => {
  const h = harness()
  const response = h.open('beforeunload')
  const open = windowCloseStall.windowUnloadPrompts(h.parent.id)
  assert.deepEqual([open.window, open.tab], [0, 1])
  assert.equal(h.parent.listenerCount('closed'), 1)
  h.decide('accept')
  assert.equal((await response).action, 'accept')
  assert.deepEqual(windowCloseStall.windowUnloadPrompts(h.parent.id), { window: 0, tab: 0, answeredAt: null })
  // Asked again: still one close hook for the window, not one per question.
  const again = h.open('beforeunload')
  assert.equal(h.parent.listenerCount('closed'), 1)
  h.decide('cancel')
  await again
  // Other kinds of dialog are not unload questions at all.
  const alert = h.open('alert')
  assert.deepEqual(windowCloseStall.windowUnloadPrompts(h.parent.id), { window: 0, tab: 0, answeredAt: null })
  h.decide('accept')
  await alert
})

test('agent answers each real dialog handler before debugger attach and cleans up even without native callback', async () => {
  for (const kind of ['alert', 'confirm', 'prompt', 'beforeunload'] as const) {
    const h = harness()
    const response = h.open(kind)
    const pending = h.registry.list(73)[0]
    assert.equal(pending.kind, kind)
    assert.equal(h.registry.list(9001).length, 0, 'tab id is not mistaken for WebContents id')
    assert.equal(h.tracked, 1)
    h.registry.finish(73, pending.id, { action: 'accept', ...(kind === 'prompt' ? { value: '' } : {}) })
    assert.equal((await response).action, 'accept')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(h.hides, 1)
    assert.equal(h.tracked, 0)
    assert.equal(h.target.debugger.listenerCount('message'), 0)
    assert.equal(h.owner.listenerCount('destroyed'), 0)
    h.decide(kind === 'prompt' ? { decision: 'cancel' } : 'cancel')
    assert.equal(h.registry.list(73).length, 0)
  }
})

test('native user response wins before a late agent response', async () => {
  const h = harness()
  const response = h.open('confirm')
  const id = h.registry.list(73)[0].id
  h.decide('cancel')
  assert.equal((await response).action, 'cancel')
  assert.equal(h.registry.finish(73, id, { action: 'accept' }), false)
  assert.equal(h.hides, 1)
})

test('failed beforeunload presentation cancels the real close prompt and releases ownership', async () => {
  const h = harness(true)
  const response = h.open('beforeunload')
  h.decide('show-failed')
  assert.equal((await response).action, 'cancel')
  assert.deepEqual(h.closeDecisions, [false])
  assert.equal(h.registry.list(73).length, 0)
  assert.equal(h.tracked, 0)
})

test('navigation, renderer loss and Chromium dialog closure cancel native panels without a second page response', async () => {
  for (const event of ['did-navigate', 'render-process-gone', 'destroyed', 'dialog-closed']) {
    const h = harness()
    const response = h.open('prompt')
    if (event === 'dialog-closed') h.target.debugger.emit('message', {}, 'Page.javascriptDialogClosed')
    else h.target.emit(event)
    assert.equal((await response).action, 'closed')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(h.registry.list(73).length, 0)
    assert.equal(h.tracked, 0)
    assert.equal(h.hides, 1)
  }
})

test('owner destruction does not read a destroyed BrowserWindow getter during cleanup', async () => {
  const h = harness()
  const response = h.open('beforeunload')
  Object.defineProperty(h.parent, 'webContents', { get: () => { throw new Error('Object has been destroyed') } })
  h.owner.emit('destroyed')
  assert.equal((await response).action, 'closed')
  assert.equal(h.owner.listenerCount('destroyed'), 0)
})

test('an accepted Quit or update restart answers beforeunload itself and shows nothing', async t => {
  t.after(() => unloadPromptWaiver.setUnloadPromptWaiver(() => false))
  unloadPromptWaiver.setUnloadPromptWaiver(() => true)
  // A hidden Space backing window: nobody could answer a question shown there.
  const h = harness(true)
  assert.equal((await h.open('beforeunload')).action, 'accept')
  assert.equal(h.closePromptShown, false)
  assert.deepEqual(h.payload, {}, 'no native dialog was requested')
  assert.equal(windowCloseStall.windowUnloadPrompts(h.parent.id).window, 0)
  // Ordinary page dialogs are not part of closing and are still shown.
  const confirm = h.open('confirm')
  await new Promise(resolve => setImmediate(resolve))
  assert.notDeepEqual(h.payload, {})
  h.decide({ action: 'cancel' })
  await confirm
})

test('a leave question already open when shutdown is decided is answered Leave and taken down', async () => {
  const h = harness()
  const response = h.open('beforeunload')
  const hidesBefore = h.hides
  assert.equal(unloadPromptWaiver.answerOpenUnloadPrompts(), 1)
  assert.equal((await response).action, 'accept')
  assert.equal(h.hides, hidesBefore + 1, 'the native dialog is removed')
  assert.equal(unloadPromptWaiver.answerOpenUnloadPrompts(), 0, 'an answered question is not tracked any more')
})

test('an answered leave question is not answered again by a later shutdown', async () => {
  const h = harness()
  const response = h.open('beforeunload')
  h.decide('cancel')
  assert.equal((await response).action, 'cancel')
  assert.equal(unloadPromptWaiver.answerOpenUnloadPrompts(), 0)
})

test('other page dialogs are left for the user', async () => {
  const h = harness()
  const response = h.open('confirm')
  assert.equal(unloadPromptWaiver.answerOpenUnloadPrompts(), 0)
  h.decide('cancel')
  assert.equal((await response).action, 'cancel')
})

test('a waiver predicate that throws keeps the prompt', () => {
  unloadPromptWaiver.setUnloadPromptWaiver(() => { throw new Error('torn down') })
  try { assert.equal(unloadPromptWaiver.unloadPromptsWaived(), false) }
  finally { unloadPromptWaiver.setUnloadPromptWaiver(() => false) }
})
