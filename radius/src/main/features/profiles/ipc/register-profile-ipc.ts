import { BrowserWindow, ipcMain, type WebContents } from 'electron'

import type {
  BrowserShellProfileRecord,
  BrowserImportRunInput,
  BrowserImportRunResult,
  CreateProfileInput,
  CurrentProfileContext,
  DiscoverBrowserImportsResult,
  ImportBrowserProfileInput,
  ImportChromeProfileInput,
  OpenProfileWindowResult,
  ProfileSwitcherMenuResult,
  ProfileSwitcherMenuShowRequest,
  SetProfileColorInput,
} from '@shared/profiles/contracts'
import type { BrowserShellOpenPrivateWindowResponse } from '@shared/private-browsing/contracts'
import type { SettingsWindowShowOptions } from '@shared/settings/contracts'

import { discoverBrowserImportsInBackground } from '@main/features/profiles/import/browser-import-discovery-background'
import { runBrowserImportForDocument } from '@main/features/profiles/import/lazy-browser-import'
import {
  consumePendingImportedTabs,
  createProfile,
  prepareProfileBuiltIns,
} from '@main/features/profiles/import/create-or-import-profile'
import { pickBrowserProfileDirectory, pickChromeProfileDirectory } from '@main/features/profiles/import/chrome-profile-picker'
import { getProfileRegistry } from '@main/features/profiles/registry/profile-registry'
import { getProfileWindowManager } from '@main/features/profiles/window-manager/profile-window-manager'
import { registerProfileSpaceIpc } from '@main/features/profiles/window-manager/register-profile-space-ipc'
import { createMacNativeSettingsBridge } from '@main/features/settings/native-settings-bridge'
import { resolveProfileColor } from '@shared/profiles/palette'
import { getPrivateBrowsingProfile } from '@main/features/private-browsing/private-browsing'
import { parseCreateSpaceInput, SPACES_LIST_CHANNEL, SPACE_CREATE_CHANNEL, SPACE_SWITCH_CHANNEL,
  type BrowserShellSpace, type CreateSpaceInput } from '@shared/profiles/spaces'

import {
  PROFILE_CREATE_CHANNEL,
  PROFILE_CONSUME_IMPORTED_TABS_CHANNEL,
  PROFILE_CURRENT_CHANNEL,
  PROFILE_CURRENT_SYNC_CHANNEL,
  PROFILE_IMPORT_BROWSER_CHANNEL,
  PROFILE_IMPORT_BROWSER_DISCOVER_CHANNEL,
  PROFILE_IMPORT_BROWSER_RUN_CHANNEL,
  PROFILE_IMPORT_CHANNEL,
  PROFILE_LIST_CHANNEL,
  PROFILE_OPEN_WINDOW_CHANNEL,
  PROFILE_PICK_BROWSER_DIRECTORY_CHANNEL,
  PROFILE_PICK_DIRECTORY_CHANNEL,
  PROFILE_SET_COLOR_CHANNEL,
  PROFILE_SHOW_SWITCHER_MENU_CHANNEL,
} from '@shared/profiles/channels'

type RegisterProfileIpcDeps = {
  openProfileWindow: (profileId: string) => OpenProfileWindowResult
  switchSpace: (source: BrowserWindow, profileId: string) => Promise<OpenProfileWindowResult>
  listSpaces: () => BrowserShellSpace[]
  selectSpace: (source: BrowserWindow, spaceId: string) => Promise<OpenProfileWindowResult>
  createSpace: (source: BrowserWindow, input: CreateSpaceInput, draftId: string) => Promise<BrowserShellSpace>
  beginSpaceCreation: (source: BrowserWindow) => void
  openPrivateWindow: () => BrowserShellOpenPrivateWindowResponse | Promise<BrowserShellOpenPrivateWindowResponse>
  openSettings: (options: SettingsWindowShowOptions) => unknown
  setProfileColor: (profileId: string, color: string) => BrowserShellProfileRecord | null
  spaceColorForWindow?: (window: BrowserWindow) => string | undefined
  hostCheckpointScopeForWindow?: (window: BrowserWindow) => CurrentProfileContext['hostCheckpointScope']
  decorateProfile?: (profile: BrowserShellProfileRecord | null) => BrowserShellProfileRecord | null
  onProfilesChanged?: () => void
}

export function registerProfileIpc(deps: RegisterProfileIpcDeps): void {
  const owningWindow = (sender: WebContents): BrowserWindow => {
    const window = BrowserWindow.fromWebContents(sender)
    if (!window || window.webContents !== sender) throw new Error('Only the browser shell may manage Spaces.')
    return window
  }
  ipcMain.handle(SPACES_LIST_CHANNEL, event => { owningWindow(event.sender); return deps.listSpaces() })
  ipcMain.handle(SPACE_SWITCH_CHANNEL, (event, spaceId: unknown) => {
    if (typeof spaceId !== 'string' || !spaceId || spaceId.length > 256) throw new Error('Invalid Space.')
    return deps.selectSpace(owningWindow(event.sender), spaceId)
  })
  ipcMain.handle(SPACE_CREATE_CHANNEL, (event, raw: unknown, draftId: unknown) => {
    const input = parseCreateSpaceInput(raw)
    if (!input || typeof draftId !== 'string' || !draftId || draftId.length > 128) throw new Error('Invalid Space draft.')
    return deps.createSpace(owningWindow(event.sender), input, draftId)
  })
  const currentProfileContext = (sender: WebContents): CurrentProfileContext => {
    const window = BrowserWindow.fromWebContents(sender)
    const profileId = window ? getProfileWindowManager().getWindowProfileId(window.id) : null
    const profile = profileId
      ? getProfileRegistry().getProfile(profileId) ?? getPrivateBrowsingProfile(profileId)
      : null
    const decorated = deps.decorateProfile?.(profile) ?? profile
    const spaceColorHex = window ? deps.spaceColorForWindow?.(window) : undefined
    return { profile: decorated && spaceColorHex ? { ...decorated, spaceColorHex } : decorated,
      ...(deps.hostCheckpointScopeForWindow ? { hostCheckpointScope: window?.webContents === sender
        ? deps.hostCheckpointScopeForWindow(window) ?? null : null } : {}) }
  }

  ipcMain.handle(PROFILE_LIST_CHANNEL, (): BrowserShellProfileRecord[] => {
    return getProfileRegistry()
      .listProfiles()
      .map((profile) => deps.decorateProfile?.(profile) ?? profile)
  })

  ipcMain.handle(PROFILE_CURRENT_CHANNEL, (event): CurrentProfileContext => {
    return currentProfileContext(event.sender)
  })

  ipcMain.on(PROFILE_CURRENT_SYNC_CHANNEL, (event) => {
    event.returnValue = currentProfileContext(event.sender)
  })

  ipcMain.handle(PROFILE_CREATE_CHANNEL, async (_event, input?: CreateProfileInput): Promise<BrowserShellProfileRecord> => {
    const profile = createProfile(input ?? {})
    await prepareProfileBuiltIns(profile)
    deps.onProfilesChanged?.()
    return profile
  })

  ipcMain.handle(PROFILE_IMPORT_BROWSER_DISCOVER_CHANNEL, (): Promise<DiscoverBrowserImportsResult> => {
    return discoverBrowserImportsInBackground()
  })

  ipcMain.handle(PROFILE_IMPORT_BROWSER_CHANNEL, async (event, input: ImportBrowserProfileInput): Promise<BrowserShellProfileRecord> => {
    owningWindow(event.sender)
    const result = await runBrowserImportForDocument(event, { profiles: [input] })
    deps.onProfilesChanged?.()
    const profile = result.profiles[0]?.profile
    if (!profile) throw new Error(`Browser import needs attention. Import reference: ${result.operationId ?? 'unavailable'}. ${result.warnings.join(' ')}`)
    return profile
  })

  ipcMain.handle(PROFILE_IMPORT_BROWSER_RUN_CHANNEL, async (event, input: BrowserImportRunInput): Promise<BrowserImportRunResult> => {
    owningWindow(event.sender)
    const result = await runBrowserImportForDocument(event, input)
    deps.onProfilesChanged?.()
    return result
  })

  ipcMain.handle(PROFILE_IMPORT_CHANNEL, async (event, input: ImportChromeProfileInput): Promise<BrowserShellProfileRecord> => {
    owningWindow(event.sender)
    const result = await runBrowserImportForDocument(event, { profiles: [{ sourceBrowser: 'chrome', sourceProfilePath: input.chromeProfilePath,
      name: input.name, avatar: input.avatar, importOptions: input.importOptions,
    }] })
    deps.onProfilesChanged?.()
    const profile = result.profiles[0]?.profile
    if (!profile) throw new Error(`Browser import needs attention. Import reference: ${result.operationId ?? 'unavailable'}. ${result.warnings.join(' ')}`)
    return profile
  })

  ipcMain.handle(PROFILE_OPEN_WINDOW_CHANNEL, (_event, profileId: string): OpenProfileWindowResult => {
    return deps.openProfileWindow(profileId)
  })

  registerProfileSpaceIpc(deps.switchSpace)

  ipcMain.handle(PROFILE_PICK_DIRECTORY_CHANNEL, (event): Promise<string | null> => {
    const window = BrowserWindow.fromWebContents(event.sender)
    return pickChromeProfileDirectory(window)
  })

  ipcMain.handle(PROFILE_PICK_BROWSER_DIRECTORY_CHANNEL, (event): Promise<string | null> => {
    const window = BrowserWindow.fromWebContents(event.sender)
    return pickBrowserProfileDirectory(window)
  })

  ipcMain.handle(PROFILE_CONSUME_IMPORTED_TABS_CHANNEL, (_event, profileId: string): void => {
    consumePendingImportedTabs(profileId)
    deps.onProfilesChanged?.()
  })

  ipcMain.handle(PROFILE_SET_COLOR_CHANNEL, (_event, input: SetProfileColorInput): BrowserShellProfileRecord | null => {
    if (!input || typeof input.profileId !== 'string' || typeof input.color !== 'string') {
      return null
    }
    const profile = deps.setProfileColor(input.profileId, input.color)
    if (profile) {
      deps.onProfilesChanged?.()
    }
    return profile
  })

  ipcMain.handle(
    PROFILE_SHOW_SWITCHER_MENU_CHANNEL,
    async (event, payload: ProfileSwitcherMenuShowRequest): Promise<ProfileSwitcherMenuResult> => {
      if (process.platform !== 'darwin') return null

      const window = BrowserWindow.fromWebContents(event.sender)
      const activeProfileId = window
        ? getProfileWindowManager().getWindowProfileId(window.id)
        : null

      if (payload?.presentationTarget === 'native-shell-profile-control') {
        deps.beginSpaceCreation(owningWindow(event.sender))
        return null
      }

      const usedProfiles = new Set(deps.listSpaces().map(space => space.profileId))
      const profiles = getProfileRegistry().listProfiles().filter(profile => usedProfiles.has(profile.id)).map((profile) => ({
        id: profile.id,
        name: profile.name,
        isActive: profile.id === activeProfileId,
        colorHex: resolveProfileColor(profile).hex,
      }))

      const bridge = createMacNativeSettingsBridge()
      if (!bridge.isAvailable()) return null

      const result = bridge.showProfileMenu({
        profiles,
        screenX: typeof payload?.screenX === 'number' ? payload.screenX : 0,
        screenY: typeof payload?.screenY === 'number' ? payload.screenY : 0,
      })

      if (result.action === 'select-profile' && result.profileId) {
        return { action: 'select-profile' as const, profileId: result.profileId }
      }
      if (result.action === 'open-private-window') {
        return { action: 'open-private-window' as const }
      }
      if (result.action === 'edit-profiles') {
        return { action: 'edit-profiles' as const }
      }
      return null
    },
  )
}
