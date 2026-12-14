import { parseSpaceLook, type SpaceLook } from '@shared/profiles/space-look'
import { nuxLegalDocumentUrl, type NuxLegalDocument } from '@shared/nux/legal-document'
import { parseSpaceIcon } from '@shared/profiles/spaces'
import type {
  NativeSettingsAction,
  NativeSettingsActionReply,
  NativeSettingsSnapshot,
} from '@shared/settings/contracts'
import type { AppearanceSnapshot } from '@shared/appearance/contracts'
import type { BrowserShellAgentCredentialType } from '@shared/agent-auth/contracts'
import {
  PRODUCT_ANALYTICS_NUX_ACTIONS,
  PRODUCT_ANALYTICS_NUX_STEPS,
  type ProductAnalyticsNuxAction,
} from '@shared/product-analytics/contracts'
import { loadNativeModule, parseNativeAction } from '@main/lib/native/load-native-module'
import { CHROME_ACCESS_OUTCOMES, type ChromeAccessOutcome } from '@shared/observability/browser-import-flow-telemetry'
import { parseNuxPasswordSetupAction, type NuxPasswordSetupAction, type NuxPasswordSetupSnapshot } from '@shared/nux/password-setup'

type NativeBridgeModule = {
  showSpaceIconEditor?: (handle: Buffer, json: string, onAction: (json: string) => void) => boolean
  closeSpaceIconEditor?: () => boolean
  showSpaceThemeEditor?: (handle: Buffer, json: string, onAction: (json: string) => void) => boolean
  closeSpaceThemeEditor?: () => boolean
  showSettingsWindow: (
    snapshotJson: string,
    callbacks?: { onAction?: (actionJson: string) => string | void; onClose?: () => void },
  ) => boolean
  updateSettingsWindow: (snapshotJson: string) => boolean
  updateSettingsAppearance: (appearanceJson: string) => boolean
  focusSettingsWindow: () => boolean
  closeSettingsWindow: () => boolean
  showProfileMenu: (
    dataJson: string,
  ) => { action: string | null; profileId: string | null }
  showExtensionActionsMenu: (
    dataJson: string,
  ) => { action: string | null; extensionId: string | null }
  showSiteMenu: (dataJson: string) => { action: string | null }
  showCertificatePanel: (certificateChainDer: Buffer[]) => boolean
  showDeviceCodeDialog: (code: string, url: string) => boolean
  showBrowserImportDialog: (
    dataJson: string,
    onChromeAccessEvent?: (outcome: string, elapsedMs: number) => void,
  ) => {
    confirmed: boolean
    rediscover?: boolean
    chromeAccessGranted?: boolean
    importPasswords: boolean
    selectedBrowsers?: string[]
    selectedProfileIds?: string[]
    safariArchivePath?: string
  }
  showBrowserImportProgress: (dataJson: string) => boolean
  requestChromeImportAccess?: (defaultPath: string) => boolean
  restoreChromeImportAccess?: () => boolean
  showBrowserImportOverwriteConfirmation?: (dataJson: string) => boolean
  closeBrowserImportDialog: () => boolean
  cancelBrowserImportDialog?: (ownerId: string) => Promise<boolean>
  showBrowserImportPrompt?: (dataJson: string) => { response: number }
  showNuxWindow?: (
    dataJson: string,
    callbacks?: { onAction?: (actionJson: string) => void; onClose?: () => void },
  ) => boolean
  updateNuxWindow?: (dataJson: string) => boolean
  showNuxInSettingsWindow?: (
    dataJson: string,
    callbacks?: { onClose?: (completed: boolean) => void },
  ) => boolean
  showNuxInBrowserWindow?: (
    handle: Buffer,
    dataJson: string,
    callbacks?: { onAction?: (actionJson: string) => void; onClose?: (completed: boolean) => void },
  ) => boolean
  completeNuxInBrowserWindow?: () => boolean
  showNuxConfirmation?: (dataJson: string) => number
  focusNuxWindow?: () => boolean
  closeNuxWindow?: () => boolean
}

export type BrowserImportDialogProfile = {
  id: string
  name: string
  detail?: string
  colorHex?: string
  look?: import('@shared/profiles/space-look').SpaceLook
  icon?: string
  previewItems?: {
    url?: string
    title?: string
    domain?: string
    faviconDataUrl?: string
    pinned?: boolean
  }[]
  folderNames?: string[]
}

export type BrowserImportDialogItem = {
  id: string
  label: string
  symbolName?: string
  requiresPasswordImport?: boolean
}

export type BrowserImportDialogCard = {
  browser: string
  browserName: string
  profileCount: number
  profileNames: string[]
  profiles?: BrowserImportDialogProfile[]
  importItems?: BrowserImportDialogItem[]
  iconImagePath?: string
  iconSize?: number
  colorHex?: number
}

export type BrowserImportDialogPresentationMode = 'standalone' | 'nux'

export type NativeNuxPhase =
  | 'splash'
  | 'intro'
  | 'auth'
  | 'welcome'
  | 'postcard'
  | 'import'
  | 'import-result'
  | 'appearance'
  | 'password-setup'
  | 'subscription'
  | 'privacy'
  | 'default-browser'
  | 'stamp'

export type NativeNuxSubscriptionProvider =
  | 'codex-cli'
  | 'claude-oauth'
  | 'openai-codex'
  | 'anthropic'
  | 'github-copilot'
export type NativeNuxAction =
  | NuxPasswordSetupAction
  | { type: 'analytics-step-viewed'; step: NativeNuxPhase }
  | { type: 'import-result'; resultId: string; decision: 'continue' | 'choose-source' }
  | { type: 'set-nux-color'; color: string; look?: SpaceLook; spaceLooks?: Record<string, SpaceLook> }
  | { type: 'analytics-ignored' }
  | {
      type: 'analytics-interaction'
      action: ProductAnalyticsNuxAction
      authMode?: NativeNuxAuthMode
      authMethod?: 'password' | 'email_verification' | 'oauth'
      provider?: string
      harnessId?: string
      setupLaneId?: string
      source?: string
      enabled?: boolean
    }
  | { type: 'start-auth' }
  | { type: 'skip-onboarding' }
  | { type: 'open-legal-document'; document: NuxLegalDocument }
  | { type: 'startup-animation-complete' }
  | { type: 'auth-password'; mode: 'signup' | 'signin'; email: string; password: string }
  | { type: 'auth-verify-email'; code: string }
  | { type: 'auth-verification-back' }
  | { type: 'auth-oauth'; mode: 'signup' | 'signin'; provider: 'GoogleOAuth' | 'GitHubOAuth'; email?: string }
  | { type: 'start-import' }
  | { type: 'connect-harness'; harnessId: string; setupLaneId: string; apiKey?: string }
  | { type: 'cancel-harness-connect'; harnessId: string; setupLaneId: string }
  | { type: 'open-harness-docs'; url: string }
  | { type: 'open-device-code-url'; url: string }
  | { type: 'subscription-skipped' }
  | { type: 'subscription-continued'; harnessId: string }
  | { type: 'set-content-blocking'; enabled: boolean }
  | { type: 'set-default-browser' }
  | { type: 'show-stamp' }
  | { type: 'reroll-stamp'; stampId?: string }
  | { type: 'close' }

export type NativeNuxAuthMode = 'signup' | 'signin'
export type NativeNuxAuthStep = 'credentials' | 'verify-email'
export type NativeNuxHarnessSetupLane = {
  id: string
  credentialType: BrowserShellAgentCredentialType
  label: string
  description?: string
  primaryActionLabel?: string
  apiKeyPlaceholder?: string
}

export type NativeNuxHarness = {
  id: string
  label: string
  logo: string
  overview?: string
  defaultSetupLane?: string
  setupLanes: NativeNuxHarnessSetupLane[]
  helpDescription?: string
  docsUrl?: string
}

export type NativeNuxWindowData = {
  /** Presentation only; set by successful account auth, never inferred from phase. */
  accountAuthenticated?: boolean
  authenticationOnly?: boolean
  showBrandedUnboxing?: boolean
  authMode?: NativeNuxAuthMode
  nuxWorkspace?: ReturnType<typeof import('@main/features/nux/nux-appearance-preview').nuxAppearancePreview>
  nuxLook?: SpaceLook
  importResult?: { id: string; title: string; detail: string; status: string }
  nuxColor?: string
  nuxColorError?: string
  phase?: NativeNuxPhase
  passwordSetup?: NuxPasswordSetupSnapshot
  firstName?: string
  lastName?: string
  agentHarnesses?: NativeNuxHarness[]
  authenticatedHarnesses?: string[]
  assets?: {
    sansRegularFontPath?: string
    sansMediumFontPath?: string
    accentFontPath?: string
    monoRegularFontPath?: string
    monoMediumFontPath?: string
    splashLogoImagePath?: string
    authLogoImagePath?: string
    ghosttyLogoImagePath?: string
    cardOpeningFramePaths?: string[]
    subscriptionHeroImagePath?: string
    privacyHeroImagePath?: string
    defaultBrowserHeroImagePath?: string
    stampPageBackgroundImagePath?: string
    launchAudioPath?: string
    pixelTransitionAudioPath?: string
    headlineTransitionAudioPath?: string
    envelopeOpeningAudioPath?: string
    stampId?: string
    stampDisplayName?: string
    stampRarity?: string
    stampDropRatePercent?: number
    stampOwnerTag?: string
    stampImagePath?: string
    stampGrayImagePath?: string
    stampColorImagePath?: string
  }
}

export type NativeNuxWindowUpdate = {
  accountAuthenticated?: boolean
  /** Account auth succeeded; the primary control retries only browser handoff. */
  authHandoffReady?: boolean
  nuxWorkspace?: NativeNuxWindowData['nuxWorkspace']
  nuxLook?: SpaceLook
  importResult?: NativeNuxWindowData['importResult']
  nuxColor?: string
  nuxColorError?: string
  phase?: NativeNuxPhase
  passwordSetup?: NuxPasswordSetupSnapshot
  firstName?: string
  lastName?: string
  agentHarnesses?: NativeNuxWindowData['agentHarnesses']
  authenticatedHarnesses?: NativeNuxWindowData['authenticatedHarnesses']
  harnessConnectionBusy?: boolean
  harnessConnectionError?: string
  message?: string
  authMode?: NativeNuxAuthMode
  authStep?: NativeNuxAuthStep
  email?: string
  busy?: boolean
  error?: string
  subscriptionDeviceCode?: string
  subscriptionDeviceCodeUrl?: string
  subscriptionDeviceCodeProvider?: NativeNuxSubscriptionProvider
  assets?: NativeNuxWindowData['assets']
}

export type ProfileMenuData = {
  profiles: { id: string; name: string; isActive: boolean; colorHex?: string }[]
  screenX: number
  screenY: number
}

export type ProfileMenuResult = {
  action: string | null
  profileId: string | null
}

export type ExtensionActionsMenuAction = 'execute' | 'pin' | 'unpin'

export type ExtensionActionsMenuData = {
  kind?: 'actions' | 'pinning'
  actions: {
    extensionId: string
    extensionName: string
    title: string
    enabled: boolean
    pinned: boolean
  }[]
  screenX: number
  screenY: number
}

export type ExtensionActionsMenuResult = {
  action: ExtensionActionsMenuAction | null
  extensionId: string | null
}

export type SiteMenuAction =
  | 'share'
  | 'copy-link'
  | 'toggle-ads'
  | 'toggle-auto-pip'
  | 'clear-cache'
  | 'clear-cookies'
  | 'open-advanced-settings'
  | 'open-threat-protection-settings'
  | 'prune-expired-threat-rules'
  | 'show-certificate'

export type SiteMenuData = {
  url: string
  host: string
  secure: boolean
  adsBlocked: boolean
  autoPip: boolean
  threatProtection?: {
    enabled: boolean
    threatRuleCount: number
    allowRuleCount: number
    lookalikeTargetCount: number
    visitedLookalikeTargetCount: number
  }
  screenX: number
  screenY: number
}

export type SiteMenuResult = {
  action: SiteMenuAction | null
}

export type SpaceThemeEditorAction = { type: 'preview' | 'commit'; look: SpaceLook | null }

export type MacNativeSettingsBridge = {
  showSpaceIconEditor: (handle: Buffer, icon: string, onChoose: (icon: string) => void) => boolean
  closeSpaceIconEditor: () => boolean
  showSpaceThemeEditor: (handle: Buffer, look: SpaceLook, onAction: (action: SpaceThemeEditorAction) => void) => boolean
  closeSpaceThemeEditor: () => boolean
  showWindow: (
    snapshot: NativeSettingsSnapshot,
    callbacks?: { onAction?: (action: NativeSettingsAction) => NativeSettingsActionReply | void; onClose?: () => void },
  ) => boolean
  updateWindow: (snapshot: NativeSettingsSnapshot) => boolean
  updateAppearance: (appearance: AppearanceSnapshot) => boolean
  focusWindow: () => boolean
  closeWindow: () => boolean
  isAvailable: () => boolean
  showProfileMenu: (data: ProfileMenuData) => ProfileMenuResult
  showExtensionActionsMenu: (data: ExtensionActionsMenuData) => ExtensionActionsMenuResult
  showSiteMenu: (data: SiteMenuData) => SiteMenuResult
  showCertificatePanel: (certificateChainDer: Buffer[]) => boolean
  showDeviceCodeDialog: (code: string, url: string) => boolean
  showBrowserImportDialog: (data: {
    /** Opaque run identity for optional cancellation; never a profile ID. */
    importOwnerId?: string
    profileCount?: number
    browserCount?: number
    browserCards?: BrowserImportDialogCard[]
    chromeProfileCount?: number
    passwordPromptCount: number
    chromeLogoImagePath?: string
    passwordPromptImagePath: string
    safariExportImagePath?: string
    targetAppName?: string
    presentationMode?: BrowserImportDialogPresentationMode
    warnings?: string[]
    chromeAccessRequired?: boolean
    resumeChromeImport?: boolean
    /** Review the fully prepared source tree without starting another import. */
    reviewPreparedImport?: boolean
    safariArchivePath?: string
  }, onChromeAccessEvent?: (outcome: ChromeAccessOutcome, elapsedMs: number) => void) => {
    confirmed: boolean
    rediscover?: boolean
    chromeAccessGranted?: boolean
    importPasswords: boolean
    selectedBrowsers?: string[]
    selectedProfileIds?: string[]
    safariArchivePath?: string
  }
  showBrowserImportProgress: (data: {
    /** Keep the Keychain explanation visible until authorization has resolved. */
    stage?: 'keychain' | 'transfer'
    includeSecrets?: boolean
    importItemIds?: string[]
    importItems?: BrowserImportDialogItem[]
  }) => boolean
  requestChromeImportAccess: (defaultPath: string) => boolean
  restoreChromeImportAccess: () => boolean
  showBrowserImportOverwriteConfirmation: (data: {
    profileNames: string[]
    targetAppName?: string
  }) => boolean
  closeBrowserImportDialog: () => boolean
  cancelBrowserImportDialog: (ownerId: string) => Promise<boolean>
  showBrowserImportPrompt: (data: { importOwnerId: string; message: string; detail: string; buttons: string[]; cancelId: number }) => { response: number }
  showNuxWindow: (
    data: NativeNuxWindowData,
    callbacks?: { onAction?: (action: NativeNuxAction) => void; onClose?: () => void },
  ) => boolean
  updateNuxWindow: (data: NativeNuxWindowUpdate) => boolean
  showNuxInSettingsWindow: (
    data: NativeNuxWindowData,
    callbacks?: { onClose?: (completed: boolean) => void },
  ) => boolean
  showNuxInBrowserWindow: (
    handle: Buffer,
    data: NativeNuxWindowData,
    callbacks?: { onAction?: (action: NativeNuxAction) => void; onClose?: (completed: boolean) => void },
  ) => boolean
  completeNuxInBrowserWindow: () => boolean
  showNuxConfirmation: (data: { title: string; detail: string; primaryLabel: string; secondaryLabel?: string }) => number
  focusNuxWindow: () => boolean
  closeNuxWindow: () => boolean
}

const NOOP_ACTION: NativeSettingsAction = { type: 'noop', reason: 'invalid-native-action' }

function logNativeSettingsApiKeyAction(action: NativeSettingsAction): void {
  if (action.type === 'save-agent-api-key') {
    console.info('[native-settings-bridge:api-key] received native action', {
      type: action.type,
      agent: action.agent,
      hasApiKey: action.apiKey.trim().length > 0,
    })
    return
  }
  if (action.type !== 'submit-harness-settings') return
  const apiKey = typeof action.values?.apiKey === 'string'
    ? action.values.apiKey
    : typeof action.apiKey === 'string'
      ? action.apiKey
      : undefined
  console.info('[native-settings-bridge:api-key] received native action', {
    type: action.type,
    provider: action.provider,
    harnessId: action.harnessId,
    setupLaneId: action.setupLaneId,
    hasValues: Boolean(action.values),
    hasApiKey: typeof apiKey === 'string' && apiKey.trim().length > 0,
  })
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function requiredString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function nativeNuxAuthMode(value: unknown): NativeNuxAuthMode {
  return value === 'signin' ? 'signin' : 'signup'
}

function parseNativeNuxAction(actionJson: string): NativeNuxAction {
  try {
    const parsed = JSON.parse(actionJson) as Partial<NativeNuxAction>
    if (parsed.type === 'open-legal-document') {
      return nuxLegalDocumentUrl(parsed.document)
        ? { type: 'open-legal-document', document: parsed.document as NuxLegalDocument }
        : { type: 'analytics-ignored' }
    }
    if (parsed.type === 'password-setup') return parseNuxPasswordSetupAction(parsed) ?? { type: 'analytics-ignored' }
    if (parsed.type === 'import-result') {
      return typeof parsed.resultId === 'string' && /^[a-z\d-]{1,80}$/i.test(parsed.resultId)
        && (parsed.decision === 'continue' || parsed.decision === 'choose-source')
        ? { type: 'import-result', resultId: parsed.resultId, decision: parsed.decision }
        : { type: 'analytics-ignored' }
    }
    if (parsed.type === 'set-nux-color') {
      const look = parsed.look === undefined ? undefined : parseSpaceLook(parsed.look)
      if (parsed.look !== undefined && !look) return { type: 'analytics-ignored' }
      let spaceLooks: Record<string, SpaceLook> | undefined
      if (parsed.spaceLooks !== undefined) {
        if (!parsed.spaceLooks || typeof parsed.spaceLooks !== 'object' || Array.isArray(parsed.spaceLooks)
          || Object.keys(parsed.spaceLooks).length > 64) return { type: 'analytics-ignored' }
        const entries = Object.entries(parsed.spaceLooks).map(([id, value]) => [id, parseSpaceLook(value)] as const)
        if (entries.some(([id, value]) => !id || id.length > 512 || !value)) return { type: 'analytics-ignored' }
        spaceLooks = Object.fromEntries(entries) as Record<string, SpaceLook>
      }
      return typeof parsed.color === 'string' && /^#[\da-f]{6}$/i.test(parsed.color)
        ? { type: 'set-nux-color', color: parsed.color.toUpperCase(), ...(look ? { look } : {}), ...(spaceLooks ? { spaceLooks } : {}) }
        : { type: 'analytics-ignored' }
    }
    if (
      parsed.type === 'start-auth'
      || parsed.type === 'skip-onboarding'
      || parsed.type === 'startup-animation-complete'
      || parsed.type === 'auth-verification-back'
      || parsed.type === 'start-import'
      || parsed.type === 'set-default-browser'
      || parsed.type === 'show-stamp'
      || parsed.type === 'subscription-skipped'
      || parsed.type === 'close'
    ) {
      return { type: parsed.type }
    }

    if (parsed.type === 'analytics-step-viewed') {
      const step = requiredString(parsed.step)
      const validSteps: readonly string[] = PRODUCT_ANALYTICS_NUX_STEPS
      if (!step || !validSteps.includes(step)) return { type: 'analytics-ignored' }
      return { type: 'analytics-step-viewed', step: step as NativeNuxPhase }
    }

    if (parsed.type === 'analytics-interaction') {
      const action = requiredString(parsed.action)
      if (!action || !(PRODUCT_ANALYTICS_NUX_ACTIONS as readonly string[]).includes(action)) {
        return { type: 'analytics-ignored' }
      }
      const authMethod = parsed.authMethod === 'password'
        || parsed.authMethod === 'email_verification'
        || parsed.authMethod === 'oauth'
        ? parsed.authMethod
        : undefined
      return {
        type: 'analytics-interaction',
        action: action as ProductAnalyticsNuxAction,
        ...(parsed.authMode === 'signin' || parsed.authMode === 'signup' ? { authMode: parsed.authMode } : {}),
        ...(authMethod ? { authMethod } : {}),
        ...(optionalString(parsed.provider) ? { provider: optionalString(parsed.provider) } : {}),
        ...(optionalString(parsed.harnessId) ? { harnessId: optionalString(parsed.harnessId) } : {}),
        ...(optionalString(parsed.setupLaneId) ? { setupLaneId: optionalString(parsed.setupLaneId) } : {}),
        ...(optionalString(parsed.source) ? { source: optionalString(parsed.source) } : {}),
        ...(typeof parsed.enabled === 'boolean' ? { enabled: parsed.enabled } : {}),
      }
    }

    if (parsed.type === 'subscription-continued') {
      const harnessId = requiredString(parsed.harnessId)
      if (!harnessId) return { type: 'close' }
      return { type: 'subscription-continued', harnessId }
    }

    if (parsed.type === 'set-content-blocking') {
      return {
        type: 'set-content-blocking',
        enabled: parsed.enabled === true,
      }
    }

    if (parsed.type === 'reroll-stamp') {
      return {
        type: 'reroll-stamp',
        stampId: optionalString(parsed.stampId),
      }
    }

    if (parsed.type === 'auth-password') {
      const email = requiredString(parsed.email)
      const password = requiredString(parsed.password)
      if (!email || !password) return { type: 'close' }
      return {
        type: 'auth-password',
        mode: nativeNuxAuthMode(parsed.mode),
        email,
        password,
      }
    }

    if (parsed.type === 'auth-verify-email') {
      const code = requiredString(parsed.code)
      if (!code) return { type: 'close' }
      return {
        type: 'auth-verify-email',
        code,
      }
    }

    if (parsed.type === 'auth-oauth') {
      const provider = parsed.provider === 'GitHubOAuth' ? 'GitHubOAuth' : parsed.provider === 'GoogleOAuth' ? 'GoogleOAuth' : null
      if (!provider) return { type: 'close' }
      return {
        type: 'auth-oauth',
        mode: nativeNuxAuthMode(parsed.mode),
        provider,
        email: optionalString(parsed.email),
      }
    }

    if (parsed.type === 'connect-harness') {
      const harnessId = requiredString(parsed.harnessId)
      const setupLaneId = requiredString(parsed.setupLaneId)
      if (!harnessId || !setupLaneId) return { type: 'close' }
      return {
        type: 'connect-harness',
        harnessId,
        setupLaneId,
        apiKey: optionalString(parsed.apiKey),
      }
    }

    if (parsed.type === 'cancel-harness-connect') {
      const harnessId = requiredString(parsed.harnessId)
      const setupLaneId = requiredString(parsed.setupLaneId)
      if (!harnessId || !setupLaneId) return { type: 'close' }
      return {
        type: 'cancel-harness-connect',
        harnessId,
        setupLaneId,
      }
    }

    if (parsed.type === 'open-harness-docs') {
      const url = requiredString(parsed.url)
      if (!url) return { type: 'close' }
      return {
        type: 'open-harness-docs',
        url,
      }
    }

    if (parsed.type === 'open-device-code-url') {
      const url = requiredString(parsed.url)
      if (!url) return { type: 'close' }
      return {
        type: 'open-device-code-url',
        url,
      }
    }
  } catch {
    // fall through to close, which is the least surprising no-op action.
  }
  return { type: 'close' }
}

function load(): NativeBridgeModule | null {
  return loadNativeModule<NativeBridgeModule>('macos-settings', 'macos_settings_bridge.node')
}

export function createMacNativeSettingsBridge(): MacNativeSettingsBridge {
  return {
    showSpaceIconEditor(handle, icon, onChoose) {
      return load()?.showSpaceIconEditor?.(handle, JSON.stringify({ icon }), json => {
        try {
          const parsed = parseSpaceIcon(JSON.parse(json)?.icon)
          if (parsed !== null) onChoose(parsed)
        } catch { /* Ignore malformed native payloads. */ }
      }) ?? false
    },
    closeSpaceIconEditor() { return load()?.closeSpaceIconEditor?.() ?? false },
    showSpaceThemeEditor(handle, look, onAction) {
      return load()?.showSpaceThemeEditor?.(handle, JSON.stringify({ look }), json => {
        try {
          const action = JSON.parse(json) as { type?: unknown; look?: unknown }
          if (action.type !== 'preview' && action.type !== 'commit') return
          const parsed = parseSpaceLook(action.look)
          if (parsed || (action.type === 'preview' && action.look === null)) onAction({ type: action.type, look: parsed })
        } catch { /* Ignore malformed native payloads. */ }
      }) ?? false
    },
    closeSpaceThemeEditor() { return load()?.closeSpaceThemeEditor?.() ?? false },
    showWindow(snapshot, callbacks) {
      const mod = load()
      if (!mod) return false

      return mod.showSettingsWindow(JSON.stringify(snapshot), {
        onAction: callbacks?.onAction
          ? (actionJson) => {
              const action = parseNativeAction(actionJson, NOOP_ACTION)
              logNativeSettingsApiKeyAction(action)
              const reply = callbacks.onAction?.(action)
              return reply ? JSON.stringify(reply) : undefined
            }
          : undefined,
        onClose: callbacks?.onClose,
      })
    },
    updateWindow(snapshot) {
      const mod = load()
      if (!mod) return false
      return mod.updateSettingsWindow(JSON.stringify(snapshot))
    },
    updateAppearance(appearance) {
      const mod = load()
      if (!mod) return false
      return mod.updateSettingsAppearance(JSON.stringify(appearance))
    },
    focusWindow() {
      return load()?.focusSettingsWindow() ?? false
    },
    closeWindow() {
      return load()?.closeSettingsWindow() ?? false
    },
    isAvailable() {
      return load() !== null
    },
    showProfileMenu(data) {
      const mod = load()
      if (!mod) return { action: null, profileId: null }
      return mod.showProfileMenu(JSON.stringify(data))
    },
    showExtensionActionsMenu(data) {
      const mod = load()
      if (!mod || typeof mod.showExtensionActionsMenu !== 'function') {
        return { action: null, extensionId: null }
      }
      const raw = mod.showExtensionActionsMenu(JSON.stringify(data))
      const action = raw?.action ?? null
      const extensionId = typeof raw?.extensionId === 'string' && raw.extensionId
        ? raw.extensionId
        : null
      const allowed: ExtensionActionsMenuAction[] = ['execute', 'pin', 'unpin']
      const safeAction = allowed.includes(action as ExtensionActionsMenuAction)
        ? (action as ExtensionActionsMenuAction)
        : null
      return {
        action: safeAction,
        extensionId: safeAction ? extensionId : null,
      }
    },
    showSiteMenu(data) {
      const mod = load()
      if (!mod) return { action: null }
      const raw = mod.showSiteMenu(JSON.stringify(data))
      const action = raw?.action ?? null
      const allowed: SiteMenuAction[] = [
        'share',
        'copy-link',
        'toggle-ads',
        'toggle-auto-pip',
        'clear-cache',
        'clear-cookies',
        'open-advanced-settings',
        'open-threat-protection-settings',
        'prune-expired-threat-rules',
        'show-certificate',
      ]
      const safeAction = allowed.includes(action as SiteMenuAction)
        ? (action as SiteMenuAction)
        : null
      return { action: safeAction }
    },
    showCertificatePanel(certificateChainDer) {
      const mod = load()
      if (!mod) return false
      return mod.showCertificatePanel(certificateChainDer)
    },
    showDeviceCodeDialog(code, url) {
      const mod = load()
      if (!mod) return false
      return mod.showDeviceCodeDialog(code, url)
    },
    showBrowserImportDialog(data, onChromeAccessEvent) {
      const mod = load()
      if (!mod) {
        return { confirmed: false, importPasswords: false }
      }
      return mod.showBrowserImportDialog(JSON.stringify(data), (outcome, elapsedMs) => {
        if (!(CHROME_ACCESS_OUTCOMES as readonly string[]).includes(outcome)) return
        try {
          onChromeAccessEvent?.(outcome as ChromeAccessOutcome, Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0)
        } catch { /* Diagnostics must not unwind the native modal loop. */ }
      })
    },
    requestChromeImportAccess(defaultPath) {
      const mod = load()
      if (!mod || typeof mod.requestChromeImportAccess !== 'function') return false
      return mod.requestChromeImportAccess(defaultPath)
    },
    restoreChromeImportAccess() {
      const mod = load()
      if (!mod || typeof mod.restoreChromeImportAccess !== 'function') return false
      return mod.restoreChromeImportAccess()
    },
    showBrowserImportProgress(data) {
      const mod = load()
      if (!mod) return false
      return mod.showBrowserImportProgress(JSON.stringify(data))
    },
    showBrowserImportOverwriteConfirmation(data) {
      const mod = load()
      if (!mod || typeof mod.showBrowserImportOverwriteConfirmation !== 'function') return false
      return mod.showBrowserImportOverwriteConfirmation(JSON.stringify(data))
    },
    closeBrowserImportDialog() {
      const mod = load()
      if (!mod) return false
      return mod.closeBrowserImportDialog()
    },
    cancelBrowserImportDialog(ownerId) {
      const mod = load()
      if (!mod || typeof mod.cancelBrowserImportDialog !== 'function') {
        return Promise.reject(new Error('The native browser import cancellation API is unavailable.'))
      }
      return mod.cancelBrowserImportDialog(ownerId)
    },
    showBrowserImportPrompt(data) {
      const mod = load()
      if (!mod || typeof mod.showBrowserImportPrompt !== 'function') return { response: data.cancelId }
      return mod.showBrowserImportPrompt(JSON.stringify(data))
    },
    showNuxWindow(data, callbacks) {
      const mod = load()
      if (!mod || typeof mod.showNuxWindow !== 'function') return false
      return mod.showNuxWindow(JSON.stringify(data), {
        onAction: callbacks?.onAction
          ? (actionJson) => callbacks.onAction?.(parseNativeNuxAction(actionJson))
          : undefined,
        onClose: callbacks?.onClose,
      })
    },
    updateNuxWindow(data) {
      const mod = load()
      if (!mod || typeof mod.updateNuxWindow !== 'function') return false
      return mod.updateNuxWindow(JSON.stringify(data))
    },
    showNuxInSettingsWindow(data, callbacks) {
      const mod = load()
      return mod?.showNuxInSettingsWindow?.(JSON.stringify(data), callbacks) ?? false
    },
    showNuxInBrowserWindow(handle, data, callbacks) {
      const mod = load()
      if (!mod || typeof mod.showNuxInBrowserWindow !== 'function' || !Buffer.isBuffer(handle)) return false
      return mod.showNuxInBrowserWindow(handle, JSON.stringify(data), {
        onAction: callbacks?.onAction
          ? (actionJson) => callbacks.onAction?.(parseNativeNuxAction(actionJson))
          : undefined,
        onClose: callbacks?.onClose,
      })
    },
    completeNuxInBrowserWindow() {
      const mod = load()
      return mod?.completeNuxInBrowserWindow?.() ?? false
    },
    showNuxConfirmation(data) {
      const mod = load()
      return mod?.showNuxConfirmation?.(JSON.stringify(data)) ?? -1
    },
    focusNuxWindow() {
      const mod = load()
      if (!mod || typeof mod.focusNuxWindow !== 'function') return false
      return mod.focusNuxWindow()
    },
    closeNuxWindow() {
      const mod = load()
      if (!mod || typeof mod.closeNuxWindow !== 'function') return false
      return mod.closeNuxWindow()
    },
  }
}
