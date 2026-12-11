import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as nodeCrypto from 'node:crypto'
import { resolve } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import type { MessageBoxOptions } from 'electron'
import ts from 'typescript'
import type { WorktreeDeleteDialogPayload, WorktreeDeleteDialogShowResult } from '../../src/main/features/worktrees/native-worktree-delete-dialog-bridge.ts'
import * as contracts from '../../src/shared/dialogs/contracts.ts'
import * as failureResponse from '../../src/shared/dialogs/failure-response.ts'
import { FILE_VIEWER_DISCARD_CONFIRMATION_MESSAGE } from '../../src/shared/files/contracts.ts'
import { trackNativeJavaScriptDialogPresentation } from '../../src/main/features/dialogs/native-javascript-dialog-presentation.ts'
import * as javaScriptDialogRegistry from '../../src/main/features/dialogs/javascript-dialog-registry.ts'

function createHarness() {
  const nativePayloads: WorktreeDeleteDialogPayload[] = []
  const fallbackOptions: MessageBoxOptions[] = []
  let nativeDecision: WorktreeDeleteDialogShowResult = 'cancel'
  let fallbackResponse = 1
  let fallbackFails = false
  let handler: (event: unknown, request: contracts.BrowserShellJavaScriptDialogRequest) => Promise<contracts.BrowserShellJavaScriptDialogResponse>
  const parent = {
    id: 7,
    webContents: { id: 42, isDestroyed: () => false, send: () => {} },
    isDestroyed: () => false,
    once: () => {},
    getNativeWindowHandle: () => Buffer.alloc(8),
  }
  const dependencies: Record<string, unknown> = {
    '../../windows/close-diagnostic-events': { traceClose: () => {} },
    electron: {
      BrowserWindow: { fromWebContents: () => parent },
      nativeTheme: { shouldUseDarkColors: false },
      ipcMain: {
        on: () => {},
        handle: (channel: string, callback: typeof handler) => {
          assert.equal(channel, contracts.JAVASCRIPT_DIALOG_SHOW_CHANNEL)
          handler = callback
        },
      },
      dialog: {
        showMessageBox: async (_parent: unknown, options: MessageBoxOptions) => {
          fallbackOptions.push(options)
          if (fallbackFails) throw new Error('Dialog unavailable')
          return { response: fallbackResponse }
        },
      },
    },
    '@main/features/worktrees/native-worktree-delete-dialog-bridge': {
      getNativeWorktreeDeleteDialogBridge: () => ({
        isAvailable: () => true,
        showWorktreeDeleteDialogWithShowFailure: async (_id: string, _handle: Buffer, payload: WorktreeDeleteDialogPayload) => {
          nativePayloads.push(payload)
          return nativeDecision
        },
      }),
    },
    '@shared/dialogs/contracts': contracts,
    '@shared/dialogs/failure-response': failureResponse,
    '@main/windows/window-close-stall': { forgetWindowUnloadPrompts: () => {}, noteWindowUnloadPrompt: () => () => {} },
    // No Quit or update restart decided: unload prompts are shown as usual.
    '@main/windows/unload-prompt-waiver': { unloadPromptsWaived: () => false, trackOpenUnloadPrompt: () => () => {} },
    '@shared/files/contracts': { FILE_VIEWER_DISCARD_CONFIRMATION_MESSAGE },
    '@main/features/native-shell/native-browser-shell': {
      getNativeBrowserShellDialogPresentation: () => undefined,
      subscribeNativeBrowserShellPresentation: () => () => {},
    },
    './native-javascript-dialog-presentation': { trackNativeJavaScriptDialogPresentation },
    './javascript-dialog-registry.ts': javaScriptDialogRegistry,
    'node:crypto': nodeCrypto,
    // No quit and no Space presentation in progress: the idle behaviour of both.
    '@main/windows/app-quit-presentation': { appQuitPresentation: { presentPrompt: () => null } },
    '../profiles/window-manager/profile-space-presentation': {
      presentProfileSpaceClosePrompt: () => null,
      profileSpaceHost: <W,>(window: W) => window,
    },
  }
  const source = readFileSync(resolve(import.meta.dirname, '../../src/main/features/dialogs/javascript-dialogs.ts'), 'utf8')
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const exports = {} as { registerJavaScriptDialogHandlers: () => void }
  runInNewContext(code, {
    exports, URL, console: { warn: () => {} },
    require: (name: string) => {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`)
      return dependencies[name]
    },
  })
  exports.registerJavaScriptDialogHandlers()
  return {
    nativePayloads,
    fallbackOptions,
    setNativeDecision: (decision: WorktreeDeleteDialogShowResult) => { nativeDecision = decision },
    setFallbackResponse: (response: number) => { fallbackResponse = response },
    failFallback: () => { fallbackFails = true },
    show: (request: Partial<contracts.BrowserShellJavaScriptDialogRequest> = {}) => handler({ sender: parent.webContents }, {
      kind: 'confirm', origin: 'radius://files', message: FILE_VIEWER_DISCARD_CONFIRMATION_MESSAGE,
      presentationScope: 'page', keyboardActive: true,
      pageViewportBounds: { x: 120, y: 40, width: 900, height: 700 },
      ...request,
    }),
  }
}

test('file discard confirmations use contextual native copy and default to discarding', async () => {
  const harness = createHarness()
  assert.equal((await harness.show()).action, 'cancel')
  const payload = harness.nativePayloads[0]
  assert.equal(payload.title, 'Discard changes?')
  assert.equal(payload.detail, 'Your unsaved changes to this file will be lost.')
  assert.equal(payload.primaryLabel, 'Discard changes')
  assert.equal(payload.cancelLabel, 'Keep editing')
  assert.equal(payload.primaryKind, 'danger')
  assert.equal(payload.defaultAction, 'primary')
  assert.equal(payload.presentationScope, 'page')
  assert.equal(payload.keyboardActive, true)
  assert.equal(payload.pageViewportBounds?.width, 900)
  assert.equal(harness.fallbackOptions.length, 0)
  harness.setNativeDecision('accept')
  assert.equal((await harness.show()).action, 'accept')
  harness.setNativeDecision('dismiss')
  assert.equal((await harness.show()).action, 'cancel')
})

test('unrelated confirmations retain their origin and generic labels', async () => {
  const harness = createHarness()
  for (const origin of ['https://files', 'https://example.com', 'radius://chat', 'radius://files.example.com', 'invalid']) {
    await harness.show({ origin })
    const payload = harness.nativePayloads.at(-1)!
    assert.equal(payload.title, 'Confirm')
    assert.equal(payload.primaryLabel, 'OK')
    assert.equal(payload.cancelLabel, 'Cancel')
    assert.equal(payload.primaryKind, 'primary')
    assert.equal(payload.defaultAction, 'primary')
    assert.ok(payload.detail.endsWith(`\n\n${FILE_VIEWER_DISCARD_CONFIRMATION_MESSAGE}`))
  }
  await harness.show({ message: 'Another confirmation' })
  assert.equal(harness.nativePayloads.at(-1)?.detail, 'files\n\nAnother confirmation')
  await harness.show({ kind: 'alert' })
  assert.equal(harness.nativePayloads.at(-1)?.title, 'Alert')
  await harness.show({ kind: 'beforeunload' })
  assert.equal(harness.nativePayloads.at(-1)?.title, 'Leave site?')
})

test('the OS fallback preserves file discard labels and fails closed', async () => {
  const harness = createHarness()
  harness.setNativeDecision('show-failed')
  assert.equal((await harness.show()).action, 'cancel')
  const options = harness.fallbackOptions[0]
  assert.equal(options.title, 'Discard changes?')
  assert.equal(options.message, 'Discard changes?')
  assert.equal(options.detail, 'Your unsaved changes to this file will be lost.')
  assert.deepEqual(Array.from(options.buttons ?? []), ['Discard changes', 'Keep editing'])
  assert.equal(options.defaultId, 0)
  assert.equal(options.cancelId, 1)
  harness.setFallbackResponse(0)
  assert.equal((await harness.show()).action, 'accept')
  harness.failFallback()
  assert.equal((await harness.show()).action, 'cancel')
})
