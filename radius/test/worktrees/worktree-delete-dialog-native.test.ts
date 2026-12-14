import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import ts from 'typescript'

import { WORKTREE_DELETE_WITH_CONFIRMATION_CHANNEL } from '../../src/shared/worktrees/contracts'

const repoRoot = resolve(import.meta.dirname, '../..')

function readSource(path: string): string {
  return readFileSync(resolve(repoRoot, path), 'utf8')
}

test('native dialogs register and retire only their owned accessibility subtree', () => {
  const source = readSource('native/macos-worktree-delete-dialog/src/worktree_delete_dialog_bridge.mm')
  assert.match(source, /root\.accessibilityElement = YES/)
  assert.match(source, /root\.accessibilityRole = NSAccessibilityGroupRole/)
  assert.match(source, /\[session setAccessibilityVisible:YES\]/)
  assert.match(source, /\[\(self\.parentWindow\.accessibilityChildren \?: @\[\]\) mutableCopy\]/)
  assert.match(source, /\[children removeObjectIdenticalTo:self\.overlayView\]/)
  assert.match(source, /if \(visible\) \[children addObject:self\.overlayView\]/)
  assert.match(source, /session\.overlayView\.hidden = !visible;\s+\[session setAccessibilityVisible:visible\]/)
  assert.match(source, /\[self setAccessibilityVisible:NO\];\s+\[self\.overlayView removeFromSuperview\]/)
  assert.match(source, /NSAccessibilityLayoutChangedNotification/)
  assert.match(readSource('native/dialog-button.inc.h'), /self\.accessibilityLabel = _labelText/)
})

test('worktree create/delete dialogs use an AppKit overlay above content views', () => {
  const nativeSource = readSource('native/macos-worktree-delete-dialog/src/worktree_delete_dialog_bridge.mm')
  const dialogSource = readSource('src/main/features/worktrees/worktree-delete-dialog.ts')
  const rendererSource = readSource('src/renderer/features/tabs/runtime/project-workspace-service.ts')
  const ipcSource = readSource('src/main/features/worktrees/worktree-ipc.ts')
  const githubCliAuthSource = readSource('src/main/features/worktrees/github-cli-auth.ts')
  const preloadSource = readSource('src/preload/lib/browser-shell.ts')

  assert.match(nativeSource, /OverlayContainerForSourceView/)
  assert.match(nativeSource, /addSubview:root positioned:NSWindowAbove relativeTo:nil/)
  assert.match(nativeSource, /addSubview:session\.overlayView\s+positioned:NSWindowAbove/)
  assert.match(nativeSource, /root\.layer\.zPosition = 1000000\.0/)
  assert.doesNotMatch(nativeSource, /NSPanel/)
  assert.doesNotMatch(nativeSource, /NSStatusWindowLevel/)

  assert.match(nativeSource, /showWorktreeCreateDialog/)
  assert.match(nativeSource, /secondaryLabel/)
  assert.match(nativeSource, /secondaryClicked:/)
  assert.match(nativeSource, /resolveWithDecision:@"secondary"/)
  assert.match(nativeSource, /technicalDetails/)
  assert.match(nativeSource, /technicalDetailsClicked:/)
  assert.match(nativeSource, /See details/)
  assert.doesNotMatch(nativeSource, /Technical details/)
  assert.match(nativeSource, /secondaryButton\.toolTip = secondaryHelp/)
  assert.match(nativeSource, /BSWorktreeDialogButton/)
  assert.match(nativeSource, /mouseEntered:/)
  assert.match(nativeSource, /pointingHandCursor/)
  assert.match(nativeSource, /technicalDetailsButton\.contentInsetX = 22\.0/)
  assert.match(nativeSource, /technicalDetailsButton\.showsDisclosureChevron = YES/)
  assert.match(nativeSource, /self\.technicalDetailsButton\.disclosureExpanded/)
  assert.match(nativeSource, /clickedSelectableText/)
  assert.match(nativeSource, /titleLabel\.selectable = YES/)
  assert.match(nativeSource, /detailLabel\.selectable = YES/)
  assert.match(nativeSource, /NSTextField/)
  assert.match(nativeSource, /BSWorktreeCloseButton/)
  assert.match(nativeSource, /input\.editable = YES/)
  assert.match(nativeSource, /input\.selectable = YES/)
  assert.doesNotMatch(nativeSource, /\[hitView mouseDown:event\]/)
  assert.doesNotMatch(nativeSource, /\[self\.cardView mouseDown:event\]/)
  assert.match(nativeSource, /focusRingType = NSFocusRingTypeNone/)
  assert.match(nativeSource, /std::make_unique<std::string>/)
  assert.match(nativeSource, /payload\.release\(\)/)
  assert.match(nativeSource, /validationHeight \+ validationGap/)
  assert.match(nativeSource, /DisabledPrimaryButtonBackground/)
  assert.match(nativeSource, /DisabledPrimaryButtonText/)
  assert.match(nativeSource, /setPrimaryButtonEnabledForInput/)
  assert.match(nativeSource, /\[self setPrimaryButtonEnabledForInput:hasValue\]/)
  assert.match(dialogSource, /showMacOsInputFallbackDialog/)
  assert.match(dialogSource, /display dialog dialogDetail default answer defaultValue/)
  assert.match(dialogSource, /promptNativeWorktreeRemoteSyncRecovery/)
  assert.match(dialogSource, /Connect GitHub to continue/)
  assert.match(dialogSource, /GitHub CLI required/)
  assert.match(dialogSource, /Install GitHub CLI/)
  assert.match(dialogSource, /Use Local State/)
  assert.match(ipcSource, /confirmNativeWorktreeDelete/)
  assert.match(ipcSource, /import \{ encodeWindowId \}/)
  assert.match(ipcSource, /promptNativeWorktreeCreate/)
  assert.match(ipcSource, /createWorktreeWithRemoteSyncRecovery/)
  assert.match(ipcSource, /resolveGitHubCliRuntime/)
  assert.match(ipcSource, /connectGitHubWithCli/)
  assert.match(ipcSource, /GITHUB_CLI_INSTALL_URL/)
  assert.match(ipcSource, /GitHub CLI couldn’t finish connecting/)
  assert.match(dialogSource, /GitHub wasn’t connected/)
  assert.doesNotMatch(ipcSource, /buildRadiusCoreTerminalPopoutPageUrl/)
  assert.doesNotMatch(ipcSource, /browserShellTerminalService/)
  assert.match(githubCliAuthSource, /getShellEnhancedProcessEnv/)
  assert.match(githubCliAuthSource, /'GH_TOKEN'/)
  assert.match(githubCliAuthSource, /'GITHUB_TOKEN'/)
  assert.match(githubCliAuthSource, /'auth',\s*'login'/)
  assert.match(githubCliAuthSource, /'--web'/)
  assert.match(githubCliAuthSource, /'--clipboard'/)
  assert.match(githubCliAuthSource, /login\/device/)
  assert.match(ipcSource, /allowStaleRemote: recovery\.action === 'continue'/)
  assert.match(ipcSource, /request\.showErrorDialog === true/)
  assert.match(ipcSource, /request\.autoLabel !== true && request\.showErrorDialog === true/)
  assert.match(ipcSource, /!didPrepareWorkspace/)
  assert.match(ipcSource, /showNativeWorktreeCreateError\(dialogParentForSender\(event\.sender\), response\)/)
  assert.match(preloadSource, /createWithDialog/)
  assert.match(preloadSource, /deleteWithConfirmation/)
  assert.match(rendererSource, /createWithDialog/)
  assert.match(rendererSource, /showErrorDialog: !retryWorkspace/)
  assert.match(rendererSource, /suppressErrorDialogTypes: \['remote-sync-failed'\]/)
  assert.match(rendererSource, /deleteWithConfirmation/)
  assert.match(rendererSource, /promptForName && this\.pending/)
  assert.doesNotMatch(rendererSource, /CreateWorktreeModal/)
  assert.doesNotMatch(rendererSource, /DeleteWorktreeModal/)
})

test('confirmed worktree deletion releases the renderer before physical cleanup completes', () => {
  const ipcSource = readSource('src/main/features/worktrees/worktree-ipc.ts')
  const mainSource = readSource('src/main/index.ts')
  const handlerStart = ipcSource.lastIndexOf('WORKTREE_DELETE_WITH_CONFIRMATION_CHANNEL')
  assert.notEqual(handlerStart, -1)
  const confirmedDeleteHandler = ipcSource.slice(handlerStart)

  assert.match(confirmedDeleteHandler, /startDeletingRadiusWorktree\(request\)/)
  assert.match(confirmedDeleteHandler, /handleAsyncWorktreeDeletionCompletion\(parent, request, deletion\.completion\)/)
  assert.match(confirmedDeleteHandler, /return deletion\.response/)
  assert.match(confirmedDeleteHandler, /if \(deletion\.response\.errorType !== 'not-found'\) \{\s*await showNativeWorktreeDeleteError/)
  assert.doesNotMatch(confirmedDeleteHandler, /await deleteRadiusWorktree\(request\)/)
  assert.equal(existsSync(resolve(repoRoot, 'src/main/features/worktrees/worktree-notifications.ts')), false)
  assert.doesNotMatch(mainSource, /registerWorktreeNotifications/)
})

test('Dev menu owns the worktree creation scenarios and packaged IPC ignores renderer overrides', () => {
  const rendererSource = readSource('src/renderer/features/tabs/hooks/use-worktree-dialogs.tsx')
  const menuSource = readSource('src/main/lib/application-menu.ts')
  const mainSource = readSource('src/main/index.ts')
  const ipcSource = readSource('src/main/features/worktrees/worktree-ipc.ts')
  const setupSource = readSource('src/main/features/worktrees/worktree-setup-service.ts')

  assert.match(menuSource, /label: 'Worktree Creation'[\s\S]*type: 'radio'/)
  assert.match(menuSource, /setWorktreeCreationDebugScenario\(scenario\)/)
  assert.match(mainSource, /worktreeCreationDebugScenario: getWorktreeCreationDebugScenario\(\)/)
  assert.match(mainSource, /setWorktreeCreationDebugScenario\(scenario\)[\s\S]*refreshApplicationMenu\(\)/)
  assert.match(ipcSource, /debugScenario: app\.isPackaged \? undefined : getWorktreeCreationDebugScenario\(\)/)
  assert.match(ipcSource, /debugForceFailure: !app\.isPackaged && getWorktreeCreationDebugScenario\(\) === 'fail-setup'/)
  assert.match(setupSource, /request\.debugForceFailure === true[\s\S]*status: 'failed'/)
  assert.doesNotMatch(rendererSource, /WorktreeCreationDebugControl/)
})

test('worktree deletion uses a main-owned native close request instead of optimistic group hiding', () => {
  const tabServiceSource = readSource('src/main/features/worktrees/worktree-tab-service.ts')
  const nativeCloseSource = readSource('src/main/browser-runtime/window-worktree-close.ts')
  const mainSource = readSource('src/main/index.ts')
  const tabsContextSource = readSource('src/renderer/features/tabs/context/tabs-context.tsx')
  const runtimeSource = readSource('src/renderer/features/tabs/hooks/use-contentview-runtime.ts')

  assert.match(tabServiceSource, /const native = closeManagedWindow\?\.\(window, request\)\s*if \(native\) return native/)
  assert.match(mainSource, /closeNativeWorktreeTabs\(window as BrowserWindow/)
  assert.match(nativeCloseSource, /requestCloseBrowserTabsSession\(ids, \{ captureTabIds: \[\] \}/)
  assert.match(nativeCloseSource, /owned\(\)\.filter\(id => selected\.has\(id\)\)/)
  assert.doesNotMatch(nativeCloseSource, /webContents\.send|WORKTREE_CLOSE_TABS_EVENT/)
  assert.doesNotMatch(tabsContextSource, /closingWorktreeGroupIdsRef|closeAcceptedWorktreeGroup/)
  assert.doesNotMatch(runtimeSource, /presentImmediately/)
  assert.match(runtimeSource, /worktrees\.onCloseTabs/)
  assert.match(runtimeSource, /if \(!enabled \|\| !webContentsReady \|\| isMainOwnedWindow\(\)\) return\s*const closingTabIdsRef/)
  const handler = runtimeSource.slice(runtimeSource.indexOf('worktrees.onCloseTabs'), runtimeSource.indexOf('const deleteTabGroup ='))
  assert.match(handler, /waitForBeforeUnload: false/)
  assert.match(handler, /workspaceModel\.foldNativeCommit/)
  assert.doesNotMatch(handler, /presentAcceptedSidebarTabClose|recordRecentlyClosed/)
})

test('extension install dialog uses the worktree AppKit overlay bridge', () => {
  const nativeSource = readSource('native/macos-worktree-delete-dialog/src/worktree_delete_dialog_bridge.mm')
  const bridgeSource = readSource('src/main/features/worktrees/native-worktree-delete-dialog-bridge.ts')
  const installDialogSource = readSource('src/main/features/browser-extensions/install-dialog.ts')

  assert.match(nativeSource, /showExtensionInstallDialog/)
  assert.match(nativeSource, /extension-install/)
  assert.match(bridgeSource, /showExtensionInstallDialog/)
  assert.match(installDialogSource, /getNativeWorktreeDeleteDialogBridge/)
  assert.match(installDialogSource, /showExtensionInstallDialog/)
  assert.match(installDialogSource, /dataImagePayloadByteLength/)
  assert.match(installDialogSource, /normalizeDataImageUrl/)
  assert.match(installDialogSource, /show-failed/)
  assert.match(bridgeSource, /show-failed/)
  assert.match(nativeSource, /dismissesOnOutsideClick = NO/)
  assert.match(nativeSource, /maxPermissionRowsHeight/)
  assert.match(nativeSource, /NSScrollView/)
  assert.match(nativeSource, /maxPrimaryWidth/)
  assert.match(nativeSource, /NSLineBreakByTruncatingTail/)
  assert.doesNotMatch(installDialogSource, /new BrowserWindow/)
  assert.doesNotMatch(installDialogSource, /transparent:/)
})

test('JavaScript dialogs use the AppKit overlay above content views', () => {
  const nativeSource = readSource('native/macos-worktree-delete-dialog/src/worktree_delete_dialog_bridge.mm')
  const bridgeSource = readSource('src/main/features/worktrees/native-worktree-delete-dialog-bridge.ts')
  const javascriptDialogSource = readSource('src/main/features/dialogs/javascript-dialogs.ts')
  const tabManagerSource = readSource('src/renderer/features/tabs/runtime/tab-manager.ts')
  const tabsContextSource = readSource('src/renderer/features/tabs/context/tabs-context.tsx')
  const preloadSource = readSource('src/preload/lib/browser-shell.ts')
  const dialogFocusSource = readSource('src/renderer/features/tabs/runtime/renderer-javascript-dialog-focus-service.ts')
  const nativeShellSource = readSource('src/main/features/native-shell/native-browser-shell.ts')
  const legacyViewportSource = readSource('src/renderer/features/tabs/runtime/legacy-javascript-dialog-viewport.ts')

  assert.match(javascriptDialogSource, /getNativeWorktreeDeleteDialogBridge/)
  assert.match(javascriptDialogSource, /showWorktreeDeleteDialogWithShowFailure/)
  assert.match(javascriptDialogSource, /showWorktreeCreateDialogWithShowFailure/)
  assert.match(javascriptDialogSource, /nativeJavaScriptDialogPayload/)
  assert.match(javascriptDialogSource, /nativeJavaScriptPromptPayload/)
  assert.match(javascriptDialogSource, /allowEmptyValue: true/)
  assert.match(javascriptDialogSource, /acceptsReturnKey: true/)
  assert.match(javascriptDialogSource, /trapsFocus: true/)
  assert.match(javascriptDialogSource, /dismissesOnOutsideClick: false/)
  assert.match(javascriptDialogSource, /dialogStyle: 'settings-modal'/)
  assert.match(javascriptDialogSource, /presentationScope: request\.presentationScope/)
  assert.match(javascriptDialogSource, /keyboardActive: request\.keyboardActive === true/)
  assert.match(javascriptDialogSource, /JAVASCRIPT_DIALOG_UPDATE_BOUNDS_CHANNEL/)
  assert.match(javascriptDialogSource, /activeJavaScriptDialogOwners/)
  assert.match(javascriptDialogSource, /scopedJavaScriptDialogId\(event\.sender\.id, rendererDialogId\)/)
  assert.match(javascriptDialogSource, /setWorktreeDialogBounds/)
  assert.match(javascriptDialogSource, /setWorktreeDialogVisible\(dialogId, request\.visible\)/)
  assert.match(javascriptDialogSource, /setWorktreeDialogKeyboardActive\([\s\S]*request\.visible && request\.keyboardActive === true/)
  assert.match(javascriptDialogSource, /JAVASCRIPT_DIALOG_FOCUS_OWNER_CHANNEL/)
  assert.match(javascriptDialogSource, /dialogId: rendererDialogId,[\s\S]*ownerTabId,/)
  assert.doesNotMatch(javascriptDialogSource, /trackNativeDialogTabVisibility/)
  assert.match(javascriptDialogSource, /if \(parsed\.protocol === 'data:'\) return null/)
  assert.match(javascriptDialogSource, /if \(origin && message\) return `\$\{origin\}\\n\\n\$\{message\}`/)
  assert.match(javascriptDialogSource, /function canUseMessageBoxFallback/)
  assert.match(javascriptDialogSource, /return request\.kind === 'alert' \|\| request\.kind === 'confirm'/)
  assert.match(javascriptDialogSource, /if \(canUseMessageBoxFallback\(request\)\)[\s\S]*showMessageBoxJavaScriptDialog/)
  assert.match(javascriptDialogSource, /return fallbackResponseForDialogFailure\(request\)/)
  assert.doesNotMatch(javascriptDialogSource, /MessageChannelMain/)
  assert.doesNotMatch(javascriptDialogSource, /new BrowserWindow/)
  assert.match(bridgeSource, /showWorktreeDeleteDialogWithShowFailure/)
  assert.match(bridgeSource, /showWorktreeCreateDialogWithShowFailure/)
  assert.match(bridgeSource, /show-failed/)
  assert.match(bridgeSource, /setWorktreeDialogVisible/)
  assert.match(bridgeSource, /setWorktreeDialogKeyboardActive/)
  assert.match(bridgeSource, /setWorktreeDialogBounds/)
  assert.match(nativeSource, /allowsEmptyInput/)
  assert.match(nativeSource, /allowEmptyValue/)
  assert.match(nativeSource, /BoolFromPayload\(payload, @"acceptsReturnKey", YES\)/)
  assert.match(nativeSource, /BoolFromPayload\(payload, @"trapsFocus", YES\)/)
  assert.match(nativeSource, /BoolFromPayload\(payload, @"dismissesOnOutsideClick", !\[dialogStyle isEqualToString:@"bookmark-address"\]\)/)
  assert.match(nativeSource, /event\.keyCode == 48/)
  assert.match(nativeSource, /event\.keyCode == 49/)
  assert.match(nativeSource, /NSEventModifierFlagControl/)
  assert.match(nativeSource, /NSEventModifierFlagCommand/)
  assert.match(nativeSource, /advanceFocusBackward/)
  assert.match(nativeSource, /performClick:nil/)
  assert.match(nativeSource, /if \(!strongSession\.keyboardActive\) return event/)
  assert.match(nativeSource, /if \(!\[strongSession ownsFirstResponder\]\) return event/)
  assert.match(nativeSource, /SetDialogVisibleImpl/)
  assert.match(nativeSource, /SetDialogKeyboardActiveImpl/)
  assert.match(nativeSource, /session\.keyboardActive = BoolFromPayload\(payload, @"keyboardActive", YES\)/)
  assert.match(nativeSource, /\[session focusInitialControl\]/)
  assert.match(nativeSource, /\[self\.session requestActivation\]/)
  assert.match(nativeSource, /activationTsfn/)
  assert.match(nativeSource, /strongSession\.overlayView\.hidden/)
  assert.match(nativeSource, /self\.trapsFocus && self\.defaultButton/)
  assert.match(nativeSource, /const BOOL settingsModalStyle = YES/)
  assert.match(nativeSource, /settingsModalStyle\s*\? RadiusDialogStyle::width/)
  assert.match(nativeSource, /settingsCancelButton\.shortcutText = cancelShortcut/)
  assert.match(nativeSource, /settingsPrimaryButton\.shortcutText = primaryShortcut/)
  assert.match(nativeSource, /settingsSecondaryButton\.shortcutText = secondaryShortcut/)
  assert.match(nativeSource, /@"esc \/ ↵"/)
  assert.match(nativeSource, /CGFloat cancelWidth = session\.hasCancel\s*\? DialogActionButtonWidth/)
  assert.match(nativeSource, /session\.bookmarkAddressStyle \|\| session\.settingsModalStyle/)
  assert.match(nativeSource, /ReadPageViewportInsets/)
  assert.match(nativeSource, /isEqualToString:@"page"/)
  assert.match(nativeSource, /pageViewportInsets/)
  assert.match(nativeSource, /SetDialogBoundsImpl/)
  assert.match(tabManagerSource, /legacyJavaScriptDialogContext\(wc\.id\)/)
  assert.match(legacyViewportSource, /mode === 'native'\) return \{\}/)
  assert.match(legacyViewportSource, /getBoundingClientRect\(\)/)
  assert.match(legacyViewportSource, /checkVisibility/)
  assert.match(legacyViewportSource, /tabStripStore\.getSnapshot\(\)\.activeTabId === webContentsId/)
  assert.match(javascriptDialogSource, /trackNativeJavaScriptDialogPresentation/)
  assert.match(javascriptDialogSource, /nativePresentationDialogIds\.has\(dialogId\)\) return/)
  assert.match(nativeShellSource, /getNativeBrowserShellDialogPresentation/)
  assert.match(nativeShellSource, /includeUnfocused: true/)
  assert.match(preloadSource, /onJavaScriptDialogFocusOwner/)
  assert.doesNotMatch(tabsContextSource, /onJavaScriptDialogFocusOwner\(/)
  assert.match(dialogFocusSource, /onJavaScriptDialogFocusOwner\(listener\)/)
  assert.match(dialogFocusSource, /focusedCellId: ownerLeaf\.id/)
  assert.match(dialogFocusSource, /focus: 'preserve'/)
  assert.match(nativeSource, /self\.allowsEmptyInput \? rawValue : TrimmedString/)
  assert.match(nativeSource, /return RadiusDialogStyle::background\(dark\)/)
  assert.match(readSource('native/dialog-style.h'), /dark \? RGB\(35, 36, 40\) : RGB\(252, 252, 253\)/)
  assert.doesNotMatch(nativeSource, /CardBackground\(BOOL dark\)[\s\S]*?0\.9[46]/)

  const setVisibleStart = nativeSource.indexOf('bool SetDialogVisibleImpl')
  const setKeyboardActiveStart = nativeSource.indexOf('bool SetDialogKeyboardActiveImpl')
  assert.ok(setVisibleStart >= 0 && setKeyboardActiveStart > setVisibleStart)
  assert.doesNotMatch(
    nativeSource.slice(setVisibleStart, setKeyboardActiveStart),
    /makeFirstResponder/,
  )
})

type FakeWindow = {
  id: number
  destroyed: boolean
  isDestroyed: () => boolean
  getNativeWindowHandle: () => Buffer
}

function makeFakeWindow(id: number): FakeWindow {
  const handle = Buffer.alloc(8)
  handle.writeUInt32LE(id, 0)
  return {
    id,
    destroyed: false,
    isDestroyed() { return this.destroyed },
    getNativeWindowHandle: () => handle,
  }
}

type FakeDeleteStart = {
  response: Record<string, unknown>
  completion?: Promise<Record<string, unknown>>
}

function createDeleteConfirmationHarness(options: {
  senderWindow?: FakeWindow | null
  focusedWindow?: () => FakeWindow | null
  allWindows?: () => FakeWindow[]
  nativeAvailable?: boolean
  nativeDecisions?: string[]
  fallbackResponses?: number[]
  startDeletion: (request: Record<string, unknown>) => FakeDeleteStart
}) {
  const nativeCalls: Array<{ handleId: number; payload: Record<string, unknown> }> = []
  const fallbackCalls: Array<{ parent: FakeWindow | null; options: Record<string, unknown> }> = []
  const nativeDecisions = [...(options.nativeDecisions ?? [])]
  const fallbackResponses = [...(options.fallbackResponses ?? [])]
  const handlers = new Map<string, (event: unknown, request: unknown) => Promise<unknown>>()
  const sharedContracts = ts.transpileModule(readSource('src/shared/worktrees/contracts.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const contractsExports: Record<string, unknown> = {}
  new Function('exports', sharedContracts)(contractsExports)

  const electron = {
    app: { isPackaged: false },
    nativeTheme: { shouldUseDarkColors: true },
    BrowserWindow: {
      fromWebContents: () => options.senderWindow ?? null,
      getFocusedWindow: () => options.focusedWindow?.() ?? null,
      getAllWindows: () => options.allWindows?.() ?? (options.senderWindow ? [options.senderWindow] : []),
    },
    dialog: {
      showMessageBox: async (first: unknown, second?: Record<string, unknown>) => {
        if (second === undefined) {
          fallbackCalls.push({ parent: null, options: first as Record<string, unknown> })
        } else {
          fallbackCalls.push({ parent: first as FakeWindow, options: second })
        }
        return { response: fallbackResponses.shift() ?? 0 }
      },
    },
    ipcMain: {
      handle: (channel: string, handler: (event: unknown, request: unknown) => Promise<unknown>) => {
        handlers.set(channel, handler)
      },
    },
  }

  const nativeBridge = {
    isAvailable: () => options.nativeAvailable !== false,
    showWorktreeDeleteDialogWithShowFailure: async (
      _id: string,
      handle: Buffer,
      payload: Record<string, unknown>,
    ) => {
      nativeCalls.push({ handleId: handle.readUInt32LE(0), payload })
      return nativeDecisions.shift() ?? 'cancel'
    },
    showWorktreeDeleteDialog: async (
      _id: string,
      handle: Buffer,
      payload: Record<string, unknown>,
    ) => {
      nativeCalls.push({ handleId: handle.readUInt32LE(0), payload })
      return nativeDecisions.shift() ?? 'cancel'
    },
  }

  const dialogCode = ts.transpileModule(readSource('src/main/features/worktrees/worktree-delete-dialog.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const dialogExports: Record<string, unknown> = {}
  new Function('require', 'exports', dialogCode)((name: string) => {
    if (name === 'node:child_process') return { execFile: () => { throw new Error('unused') } }
    if (name === 'node:util') return { promisify: <T>(fn: T) => fn }
    if (name === 'electron') return electron
    if (name === './native-worktree-delete-dialog-bridge') return { getNativeWorktreeDeleteDialogBridge: () => nativeBridge }
    if (name === './worktree-failure-dialog') return { showWorktreePreparationFailureDialog: async () => undefined }
    throw new Error(`Unexpected dialog dependency: ${name}`)
  }, dialogExports)

  const ipcCode = ts.transpileModule(readSource('src/main/features/worktrees/worktree-ipc.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const ipcExports: {
    registerWorktreeHandlers?: (opts: unknown, ipcMain: unknown) => void
  } = {}
  const startCalls: Array<Record<string, unknown>> = []
  new Function('require', 'exports', ipcCode)((name: string) => {
    if (name === 'electron') return electron
    if (name === '@sandbox-technologies/radius-cli/protocol') return { encodeWindowId: (id: number) => `w:${id}` }
    if (name === '@shared/worktrees/contracts') return contractsExports
    if (name === './worktree-delete-dialog') return dialogExports
    if (name === './worktree-service') {
      return {
        createRadiusWorktree: async () => { throw new Error('unused') },
        listRadiusWorktrees: () => ({ success: true, worktrees: [] }),
        renameRadiusWorktree: () => { throw new Error('unused') },
        startDeletingRadiusWorktree: (request: Record<string, unknown>) => {
          startCalls.push(request)
          return options.startDeletion(request)
        },
      }
    }
    if (name === './worktree-setup-service') return { browserShellWorktreeSetupService: { get: () => null, run: () => null } }
    if (name === './github-cli-auth') return { connectGitHubWithCli: async () => null, resolveGitHubCliRuntime: async () => null }
    if (name === './worktree-debug-state') return { getWorktreeCreationDebugScenario: () => 'normal' }
    if (name === './worktree-failure-dialog') return { showWorktreeFailureDialog: async () => 'dismiss' }
    throw new Error(`Unexpected ipc dependency: ${name}`)
  }, ipcExports)

  ipcExports.registerWorktreeHandlers?.({}, electron.ipcMain)
  const handler = handlers.get(WORKTREE_DELETE_WITH_CONFIRMATION_CHANNEL)
  assert.ok(handler, 'WORKTREE_DELETE_WITH_CONFIRMATION_CHANNEL handler must be registered')
  return {
    invoke: (request: Record<string, unknown>) => handler({ sender: { isDestroyed: () => false } }, request),
    nativeCalls,
    fallbackCalls,
    startCalls,
  }
}

async function waitForCondition(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail('Timed out waiting for async worktree deletion handling')
}

test('WORKTREE_DELETE_WITH_CONFIRMATION_CHANNEL returns immediately on acceptance and shows native Retry dialog on async failure', async () => {
  const parent = makeFakeWindow(11)
  let resolveCompletion!: (value: Record<string, unknown>) => void
  const completion = new Promise<Record<string, unknown>>((resolve) => { resolveCompletion = resolve })
  const harness = createDeleteConfirmationHarness({
    senderWindow: parent,
    // 1st dialog = confirm delete ('accept'), 2nd dialog = async failure ('cancel' -> OK/dismiss)
    nativeDecisions: ['accept', 'cancel'],
    startDeletion: () => ({
      response: { success: true, workspaceId: 'wt-1' },
      completion,
    }),
  })

  const request = { workspaceId: 'wt-1', rootPath: '/tmp/wt-1', label: 'Feature A' }
  const response = await harness.invoke(request)
  assert.deepEqual(response, { success: true, workspaceId: 'wt-1' })
  assert.equal(harness.nativeCalls.length, 1)
  assert.equal(harness.nativeCalls[0].payload.title, 'Delete worktree?')

  resolveCompletion({
    success: false,
    error: 'Archive script exited with 1.',
    errorType: 'git-command-failed',
  })
  await waitForCondition(() => harness.nativeCalls.length === 2)

  assert.equal(harness.nativeCalls[1].handleId, 11)
  assert.equal(harness.nativeCalls[1].payload.title, 'Unable to delete worktree')
  assert.equal(harness.nativeCalls[1].payload.primaryLabel, 'Retry')
  assert.equal(harness.nativeCalls[1].payload.cancelLabel, 'OK')
  assert.equal(harness.nativeCalls[1].payload.technicalDetails, 'Archive script exited with 1.')
  assert.equal(harness.nativeCalls[1].payload.technicalDetailsInitiallyExpanded, true)
  assert.equal(harness.nativeCalls[1].payload.technicalDetailsCopyLabel, 'Copy error')
  assert.equal(harness.nativeCalls[1].payload.dialogStyle, 'settings-modal')
  // Choosing OK ('cancel') does not retry
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(harness.startCalls.length, 1)
})

test('choosing Retry re-invokes deletion through both async and synchronous failures until success or OK', async () => {
  const parent = makeFakeWindow(21)
  let attempt = 0
  const harness = createDeleteConfirmationHarness({
    senderWindow: parent,
    // 1st: confirm ('accept'), 2nd: async fail -> Retry ('accept'), 3rd: sync fail -> Retry ('accept'), 4th: async fail -> OK ('cancel')
    nativeDecisions: ['accept', 'accept', 'accept', 'cancel'],
    startDeletion: () => {
      attempt += 1
      if (attempt === 1) {
        return {
          response: { success: true, workspaceId: 'wt-2' },
          completion: Promise.resolve({
            success: false,
            error: 'git worktree remove failed (1)',
            errorType: 'git-command-failed',
          }),
        }
      }
      if (attempt === 2) {
        return {
          response: {
            success: false,
            error: 'Worktree is not ready to delete yet.',
            errorType: 'git-command-failed',
          },
        }
      }
      return {
        response: { success: true, workspaceId: 'wt-2' },
        completion: Promise.resolve({
          success: false,
          error: 'git worktree remove failed (3)',
          errorType: 'git-command-failed',
        }),
      }
    },
  })

  const request = { workspaceId: 'wt-2', rootPath: '/tmp/wt-2', label: 'Feature B' }
  const response = await harness.invoke(request)
  assert.deepEqual(response, { success: true, workspaceId: 'wt-2' })
  await waitForCondition(() => harness.nativeCalls.length === 4)
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(harness.startCalls.length, 3)
  assert.deepEqual(harness.startCalls, [request, request, request])
  assert.equal(harness.nativeCalls[1].payload.technicalDetails, 'git worktree remove failed (1)')
  assert.equal(harness.nativeCalls[2].payload.technicalDetails, 'Worktree is not ready to delete yet.')
  assert.equal(harness.nativeCalls[3].payload.technicalDetails, 'git worktree remove failed (3)')
})

test('choosing Retry stops cleanly once retried deletion succeeds', async () => {
  const parent = makeFakeWindow(22)
  let attempt = 0
  const harness = createDeleteConfirmationHarness({
    senderWindow: parent,
    // 1st: confirm ('accept'), 2nd: async fail -> Retry ('accept')
    nativeDecisions: ['accept', 'accept'],
    startDeletion: () => {
      attempt += 1
      if (attempt === 1) {
        return {
          response: { success: true, workspaceId: 'wt-ok' },
          completion: Promise.resolve({
            success: false,
            error: 'transient lock error',
            errorType: 'git-command-failed',
          }),
        }
      }
      return {
        response: { success: true, workspaceId: 'wt-ok' },
        completion: Promise.resolve({ success: true, workspaceId: 'wt-ok' }),
      }
    },
  })

  const response = await harness.invoke({ workspaceId: 'wt-ok', rootPath: '/tmp/wt-ok', label: 'Feature OK' })
  assert.deepEqual(response, { success: true, workspaceId: 'wt-ok' })
  await waitForCondition(() => harness.startCalls.length === 2)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(harness.nativeCalls.length, 2)
})

test('async deletion suppresses not-found errors and catches unexpected completion rejections', async () => {
  const parent = makeFakeWindow(31)
  const notFoundHarness = createDeleteConfirmationHarness({
    senderWindow: parent,
    nativeDecisions: ['accept'],
    startDeletion: () => ({
      response: { success: true, workspaceId: 'wt-missing' },
      completion: Promise.resolve({
        success: false,
        error: 'Worktree was not found.',
        errorType: 'not-found',
      }),
    }),
  })
  await notFoundHarness.invoke({ workspaceId: 'wt-missing' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(notFoundHarness.nativeCalls.length, 1)

  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const rejectHarness = createDeleteConfirmationHarness({
      senderWindow: parent,
      nativeDecisions: ['accept', 'cancel'],
      startDeletion: () => ({
        response: { success: true, workspaceId: 'wt-reject' },
        completion: Promise.reject(new Error('unexpected disk error')),
      }),
    })
    await rejectHarness.invoke({ workspaceId: 'wt-reject', label: 'Reject Case' })
    await waitForCondition(() => rejectHarness.nativeCalls.length === 2)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(rejectHarness.nativeCalls[1].payload.technicalDetails, 'unexpected disk error')
    assert.deepEqual(unhandled, [])
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
  }
})

test('closed parent window falls back to another live window or parentless OS dialog cleanly', async () => {
  const originalParent = makeFakeWindow(41)
  const siblingWindow = makeFakeWindow(42)
  let resolveWithSibling!: (value: Record<string, unknown>) => void
  const siblingHarness = createDeleteConfirmationHarness({
    senderWindow: originalParent,
    focusedWindow: () => null,
    allWindows: () => [originalParent, siblingWindow],
    nativeDecisions: ['accept', 'cancel'],
    startDeletion: () => ({
      response: { success: true, workspaceId: 'wt-sibling' },
      completion: new Promise((resolve) => { resolveWithSibling = resolve }),
    }),
  })
  await siblingHarness.invoke({ workspaceId: 'wt-sibling', label: 'Sibling Fallback' })
  originalParent.destroyed = true
  resolveWithSibling({ success: false, error: 'git failed after window close', errorType: 'git-command-failed' })
  await waitForCondition(() => siblingHarness.nativeCalls.length === 2)
  assert.equal(siblingHarness.nativeCalls[1].handleId, 42)

  const soloParent = makeFakeWindow(51)
  let resolveParentless!: (value: Record<string, unknown>) => void
  let parentlessAttempt = 0
  const parentlessHarness = createDeleteConfirmationHarness({
    senderWindow: soloParent,
    focusedWindow: () => null,
    allWindows: () => [soloParent],
    nativeDecisions: ['accept'],
    // Fallback buttons are ['OK', 'Retry']: index 1 clicks Retry
    fallbackResponses: [1],
    startDeletion: () => {
      parentlessAttempt += 1
      if (parentlessAttempt === 1) {
        return {
          response: { success: true, workspaceId: 'wt-solo' },
          completion: new Promise((resolve) => { resolveParentless = resolve }),
        }
      }
      return {
        response: { success: true, workspaceId: 'wt-solo' },
        completion: Promise.resolve({ success: true, workspaceId: 'wt-solo' }),
      }
    },
  })
  await parentlessHarness.invoke({ workspaceId: 'wt-solo', label: 'Solo Fallback' })
  soloParent.destroyed = true
  resolveParentless({ success: false, error: 'git failed with all windows closed', errorType: 'git-command-failed' })
  await waitForCondition(() => parentlessHarness.startCalls.length === 2)
  assert.equal(parentlessHarness.fallbackCalls.length, 1)
  assert.equal(parentlessHarness.fallbackCalls[0].parent, null)
  assert.deepEqual(parentlessHarness.fallbackCalls[0].options.buttons, ['OK', 'Retry'])
  assert.ok(String(parentlessHarness.fallbackCalls[0].options.detail).includes('git failed with all windows closed'))
})

