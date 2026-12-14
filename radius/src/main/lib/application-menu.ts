import { Menu, app, webContents } from 'electron'
import type { MenuItem, MenuItemConstructorOptions } from 'electron'

import type { BrowserShellChatConversationIndexEntry } from '@shared/chat/history-contracts'
import type { BrowserShellProfileRecord } from '@shared/profiles/contracts'
import type { SettingsWindowShowOptions } from '@shared/settings/contracts'
import type { BrowserShellWorktreeCreationDebugScenario } from '@shared/worktrees/contracts'
import {
  type BrowserShortcutMenuId,
} from '@shared/shortcuts/contracts'
import { runBrowserShortcut } from '@main/lib/browser-shortcuts'
import { recentSyntheticKeys } from '@main/features/browser-harness/page-session/synthetic-key-log'
import { getEffectiveShortcutEntries } from '@main/lib/keybindings/keybindings-store'
import { buildReplayMenuItems } from '@main/lib/replay/replay-menu'
import { groupChatHistoryEntriesByCreatedDate } from '@main/lib/chat/chat-history-menu-groups'
import type { BrowserShellUpdateState } from '@shared/updates/contracts'
import { getNativeUpdatePresentation } from '@shared/updates/native-update-presentation'

export type DevNuxReplaySection =
  | 'splash'
  | 'intro'
  | 'auth'
  | 'welcome'
  | 'postcard'
  | 'import'
  | 'subscription'
  | 'default-browser'
  | 'stamp'

type ApplicationMenuDeps = {
  createWindow: (profileId?: string) => void
  createPrivateWindow: () => void
  openSettings: (options?: SettingsWindowShowOptions) => void
  getUpdateState: () => BrowserShellUpdateState
  runUpdateAction: () => void
  openProfileWindow: (profileId: string) => void
  createSpace: () => void
  setDefaultBrowser: () => void
  keepInDock: () => void
  isDefaultBrowser: () => boolean
  listProfiles: () => BrowserShellProfileRecord[]
  getFocusedProfileId: () => string | null
  listRecentChats?: () => BrowserShellChatConversationIndexEntry[]
  openRecentChat?: (entry: BrowserShellChatConversationIndexEntry) => void
  dev?: {
    showDevMenu: boolean
    forceUpdateButtonVisible: boolean
    setForceUpdateButtonVisible: (enabled: boolean) => void
    showUpdateProgressWindowPreview?: () => void
    downloadsPreviewVisible?: boolean
    setDownloadsPreviewVisible?: (enabled: boolean) => void
    openJavaScriptDialogPlayground?: () => void
    worktreeCreationDebugScenario: BrowserShellWorktreeCreationDebugScenario
    setWorktreeCreationDebugScenario: (scenario: BrowserShellWorktreeCreationDebugScenario) => void
    populateNewUserEducationTabs: () => void
    openFileViewerLab?: () => void
    unboxNux?: () => void
    replayNux?: (section: DevNuxReplaySection) => void
    forceChromeImportAccess?: boolean
    setForceChromeImportAccess?: (enabled: boolean) => void
  }
}

const RECENT_CHAT_MENU_LIMIT = 5
const HISTORY_MENU_LABEL_LENGTH = 70
const UPDATE_MENU_ITEM_ID = 'radius-update'

let lastInstalledMenuDeps: ApplicationMenuDeps | null = null
let menuAcceleratorsSuspended = false
let selectedMenuProfileId: string | null = null
const profileMenuItems = new Map<string, MenuItem[]>()

// Index only at structural rebuilds. A Space selection touches the previous
// and next profile radios, not every shortcut/history item in both menus.
function indexProfileMenuItems(menu: Menu): void {
  for (const item of menu.items) {
    if (item.id?.startsWith('radius-profile:')) {
      const id = item.id.slice('radius-profile:'.length)
      const items = profileMenuItems.get(id) ?? []
      items.push(item)
      profileMenuItems.set(id, items)
    }
    if (item.submenu) indexProfileMenuItems(item.submenu)
  }
}

export function syncApplicationProfileSelection(profileId: string | null): void {
  if (profileId === selectedMenuProfileId) return
  const previous = selectedMenuProfileId
  selectedMenuProfileId = profileId
  if (previous !== null) {
    for (const item of profileMenuItems.get(previous) ?? []) item.checked = false
  }
  if (profileId !== null) {
    for (const item of profileMenuItems.get(profileId) ?? []) item.checked = true
  }
}

/**
 * Suspends macOS/Electron application menu accelerators while the user is
 * actively controlling a Cloud Mac VM so AppKit does not steal Cmd+C/V/X/A/Z/W/Q/H/M
 * before the VM viewer receives the keystrokes. Restores the exact application
 * menu as soon as keyboard capture ends.
 */
export function setApplicationMenuAcceleratorsSuspended(suspended: boolean): void {
  if (menuAcceleratorsSuspended === suspended) return
  menuAcceleratorsSuspended = suspended
  if (suspended) {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        {
          label: app.getName() || app.name,
          submenu: [
            { label: 'Cloud Mac keyboard capture active (Shift+Esc to exit)', enabled: false },
          ],
        },
      ]),
    )
    return
  }
  if (lastInstalledMenuDeps) {
    installApplicationMenu(lastInstalledMenuDeps)
  }
}

export function syncApplicationUpdateMenu(state: BrowserShellUpdateState): void {
  const item = Menu.getApplicationMenu()?.getMenuItemById(UPDATE_MENU_ITEM_ID)
  if (!item) return
  const presentation = getNativeUpdatePresentation(state)
  item.label = presentation.buttonLabel
  item.enabled = presentation.enabled
}

function truncateMenuLabel(label: string): string {
  const normalized = label.trim() || 'New Chat'
  return normalized.length > HISTORY_MENU_LABEL_LENGTH
    ? `${normalized.slice(0, HISTORY_MENU_LABEL_LENGTH - 3)}...`
    : normalized
}

function chatMenuLabel(entry: BrowserShellChatConversationIndexEntry): string {
  const label = truncateMenuLabel(entry.label)
  const context = entry.projectLabel?.trim() || entry.projectPath?.trim()
  if (!context) return label
  return `${label} (${truncateMenuLabel(context)})`
}

function dateMenuLabel(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  })
}

function buildChatHistoryMenuItems(
  deps: ApplicationMenuDeps,
): MenuItemConstructorOptions[] {
  const recentChats = deps.listRecentChats?.() ?? []
  const openRecentChat = deps.openRecentChat
  if (recentChats.length === 0 || !openRecentChat) {
    return [
      { label: 'Recent Chats', enabled: false },
      { label: 'No Recent Chats', enabled: false },
    ]
  }

  const topItems: MenuItemConstructorOptions[] = recentChats
    .slice(0, RECENT_CHAT_MENU_LIMIT)
    .map((entry) => ({
      label: chatMenuLabel(entry),
      click: () => openRecentChat(entry),
    }))
  const groupedHistoryItems = groupChatHistoryEntriesByCreatedDate(recentChats)

  const menuItems: MenuItemConstructorOptions[] = [
    { label: 'Recent Chats', enabled: false },
    ...topItems,
  ]
  // Only surface the grouped "See More" archive when there are more chats than
  // the top section already shows. Otherwise it would just repeat the same
  // entries under a date grouping, reading as if extra chats exist.
  if (recentChats.length > RECENT_CHAT_MENU_LIMIT) {
    menuItems.push(
      { type: 'separator' },
      {
        label: 'See More',
        submenu: groupedHistoryItems.map(({ dayTimestamp, entries }) => ({
          label: dateMenuLabel(dayTimestamp),
          submenu: entries.map((entry) => ({
            label: chatMenuLabel(entry),
            click: () => openRecentChat(entry),
          })),
        })),
      },
    )
  }
  return menuItems
}

const DEV_NUX_REPLAY_SECTIONS: { label: string; section: DevNuxReplaySection }[] = [
  { label: 'NUX 1: Splash', section: 'splash' },
  { label: 'NUX 2: Intro', section: 'intro' },
  { label: 'NUX 3: Create Account', section: 'auth' },
  { label: 'NUX 4: Envelope', section: 'welcome' },
  { label: 'NUX 5: Postcard', section: 'postcard' },
  { label: 'NUX 6: Import', section: 'import' },
  { label: 'NUX 7: Subscription', section: 'subscription' },
  { label: 'NUX 8: Default Browser', section: 'default-browser' },
]

const DEV_WORKTREE_CREATION_SCENARIOS: Array<{
  label: string
  scenario: BrowserShellWorktreeCreationDebugScenario
}> = [
  { label: 'Normal', scenario: 'normal' },
  { label: 'Slow Success (8s)', scenario: 'slow-success' },
  { label: 'Fail Before Tab', scenario: 'fail-before-prepared' },
  { label: 'Fail While Preparing', scenario: 'fail-after-prepared' },
  { label: 'Fail After Checkout', scenario: 'fail-after-checkout' },
  { label: 'Fail Setup', scenario: 'fail-setup' },
]

// Build the menu items contributed by `BROWSER_SHORTCUTS` for a given
// menu id. Driving every menu accelerator off the shared registry
// guarantees the menu pick and the global shortcut both run the same
// dispatcher — no more "menu Cmd+R reloads the shell while keyboard
// Cmd+R does nothing when a contentview is focused" class of bugs.
//
// `runBrowserShortcut` knows how to route each entry: `target:'renderer'`
// fires the IPC trigger, `target:'main'` calls the registered main-
// process handler. Both paths flow through one function so adding a
// new shortcut never forks the menu and the keyboard accelerator.
function shortcutMenuItems(menuId: BrowserShortcutMenuId, snapshot: ReturnType<typeof getEffectiveShortcutEntries>): MenuItemConstructorOptions[] {
  const entries = snapshot.filter(
    (shortcut) => shortcut.menu?.menuId === menuId,
  )
  entries.sort((a, b) => (a.menu?.order ?? 0) - (b.menu?.order ?? 0))
  return entries.map((shortcut) => ({
    label: shortcut.label,
    // Cocoa handles menu key equivalents independently of globalShortcut.
    // Keep scoped keys in the registry (and Settings), or the menu would still
    // swallow remapped editing shortcuts after leaving a split.
    accelerator: shortcut.scope === 'split-pane' ? undefined : shortcut.accelerator ?? undefined,
    click: () => runBrowserShortcut(shortcut.id),
  }))
}

function installDockMenu(deps: ApplicationMenuDeps): void {
  if (process.platform !== 'darwin' || !app.dock) return

  const focusedProfileId = deps.getFocusedProfileId()
  const profiles = deps.listProfiles()
  const profileWindowItems: MenuItemConstructorOptions[] = profiles.map((profile) => ({
    id: `radius-profile:${profile.id}`,
    label: profile.name,
    type: 'radio',
    checked: profile.id === focusedProfileId,
    click: () => deps.createWindow(profile.id),
  }))

  const menu = Menu.buildFromTemplate([
    {
      label: 'New Window',
      submenu: profileWindowItems.length > 0
        ? profileWindowItems
        : [
            {
              label: 'New Window',
              click: () => deps.createWindow(selectedMenuProfileId ?? undefined),
            },
          ],
    },
    {
      label: 'New Incognito Window',
      click: () => deps.createPrivateWindow(),
    },
  ])
  indexProfileMenuItems(menu)
  app.dock.setMenu(menu)
}

export function installApplicationMenu(deps: ApplicationMenuDeps): void {
  lastInstalledMenuDeps = deps
  if (menuAcceleratorsSuspended) return
  // One coherent configuration read for the entire menu, not one full shortcut
  // projection (and filesystem validation) per submenu.
  const shortcutSnapshot = getEffectiveShortcutEntries()
  const isMac = process.platform === 'darwin'
  const updatePresentation = getNativeUpdatePresentation(deps.getUpdateState())
  const updateMenuItem: MenuItemConstructorOptions = {
    id: UPDATE_MENU_ITEM_ID,
    label: updatePresentation.buttonLabel,
    enabled: updatePresentation.enabled,
    click: () => deps.runUpdateAction(),
  }
  const focusedProfileId = deps.getFocusedProfileId()
  const isDefaultBrowser = deps.isDefaultBrowser()
  selectedMenuProfileId = focusedProfileId
  const showDevMenu = deps.dev?.showDevMenu === true
  const developerMenuItems = shortcutMenuItems('developer', shortcutSnapshot)
  const profilesSubmenu: MenuItemConstructorOptions[] = deps.listProfiles().map((profile) => ({
    id: `radius-profile:${profile.id}`,
    label: profile.name,
    type: 'radio',
    checked: profile.id === focusedProfileId,
    click: () => deps.openProfileWindow(profile.id),
  }))

  profilesSubmenu.push(
    { type: 'separator' },
    {
      label: 'Create Space...',
      click: deps.createSpace,
    },
    {
      label: 'Manage Profiles...',
      click: () => deps.openSettings({ section: 'profiles', profileId: selectedMenuProfileId ?? undefined }),
    },
  )

  const template: MenuItemConstructorOptions[] = []

  if (isMac) {
    template.push({
      label: app.getName() || app.name,
      submenu: [
        {
          // Not `role: 'about'`: a plain item lets us log what opened the
          // panel. Agent key presses on background tabs used to open it (see
          // synthetic-key-log.ts); the log names the keys sent just before.
          label: `About ${app.getName() || app.name}`,
          click: (_item, _window, event) => {
            console.info('[about-panel] opened', JSON.stringify({
              triggeredByAccelerator: event.triggeredByAccelerator ?? false,
              focusedWebContentsId: webContents.getFocusedWebContents()?.id ?? null,
              recentAgentKeys: recentSyntheticKeys(2_000),
            }))
            app.showAboutPanel()
          },
        },
        updateMenuItem,
        { type: 'separator' },
        // `app.open-settings` is in the registry (`menuId: 'app'`), which
        // gives it the registry-driven Cmd+, accelerator.
        ...shortcutMenuItems('app', shortcutSnapshot),
        {
          label: 'Set as Default Browser',
          enabled: !isDefaultBrowser,
          click: () => deps.setDefaultBrowser(),
        },
        {
          label: 'Keep Radius in Dock…',
          enabled: app.isPackaged,
          click: () => deps.keepInDock(),
        },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    })
  }

  template.push({
    label: 'File',
    submenu: [
      // Tab actions come from the shortcut registry. The "New Window for
      // Current Profile" item below is intentionally menu-only.
      ...shortcutMenuItems('file', shortcutSnapshot),
      {
        label: 'New Window for Current Profile',
        click: () => {
          deps.createWindow(selectedMenuProfileId ?? undefined)
        },
      },
      {
        label: 'Open Profile...',
        submenu: profilesSubmenu,
      },
      ...(isMac
        ? []
        : [
            { type: 'separator' as const },
            // Non-mac Settings is contributed by the registry
            // (`app.open-settings` lives in `menuId: 'app'`, but the
            // App submenu only renders on macOS, so we re-emit it here
            // for Linux/Windows).
            ...shortcutMenuItems('app', shortcutSnapshot),
            updateMenuItem,
            { type: 'separator' as const },
            { role: 'quit' as const },
          ]),
    ],
  })

  template.push({
    role: 'editMenu',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      ...(isMac ? [
        { role: 'pasteAndMatchStyle' as const },
        { role: 'delete' as const },
        { role: 'selectAll' as const },
        { type: 'separator' as const },
        {
          label: 'Substitutions',
          submenu: [
            { role: 'showSubstitutions' as const },
            { type: 'separator' as const },
            { role: 'toggleSmartQuotes' as const },
            { role: 'toggleSmartDashes' as const },
            { role: 'toggleTextReplacement' as const },
          ],
        },
        {
          label: 'Speech',
          submenu: [{ role: 'startSpeaking' as const }, { role: 'stopSpeaking' as const }],
        },
      ] : [
        { role: 'delete' as const },
        { type: 'separator' as const },
        { role: 'selectAll' as const },
      ]),
      { type: 'separator' },
      // The guest's native unhandled-key path covers focused child frames,
      // where the main-frame ContentView preload cannot observe keydown.
      // Retain the standard editing roles above while exposing the registry's
      // Find commands as menu fallbacks, not global shortcuts.
      ...shortcutMenuItems('edit', shortcutSnapshot),
    ],
  })
  // View menu is fully driven by the registry — reload, navigation,
  // address bar focus, bookmark toggle, search tabs, theme toggle.
  // Electron's built-in `role: 'reload'` / `'forceReload'` would
  // target the focused WebContents, which for our compositor-native
  // contentview tabs is the host shell — i.e. it would reload the
  // chrome instead of the page.
  template.push({
    label: 'View',
    submenu: [
      ...shortcutMenuItems('view', shortcutSnapshot),
      ...(showDevMenu
        ? []
        : [
            { type: 'separator' as const },
            ...developerMenuItems,
          ]),
      // Page zoom is registry-driven. Electron's built-in zoom roles target
      // the focused host webContents, which scales the Radius shell instead of
      // the active contentview tab.
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  })

  const browserHistoryMenuItems = shortcutMenuItems('history', shortcutSnapshot)
  const chatHistoryMenuItems = buildChatHistoryMenuItems(deps)
  template.push({
    label: 'History',
    submenu: [
      ...browserHistoryMenuItems,
      ...(browserHistoryMenuItems.length > 0 && chatHistoryMenuItems.length > 0
        ? [{ type: 'separator' as const }]
        : []),
      ...chatHistoryMenuItems,
    ],
  })

  if (showDevMenu) {
    template.push({
      label: 'Dev',
      submenu: [
        {
          label: 'Override to Show Update Button',
          type: 'checkbox',
          checked: deps.dev?.forceUpdateButtonVisible === true,
          click: (menuItem) => {
            deps.dev?.setForceUpdateButtonVisible(menuItem.checked)
          },
        },
        ...(deps.dev?.showUpdateProgressWindowPreview
          ? [
              {
                label: 'Show Update Progress Window Preview',
                click: () => {
                  deps.dev?.showUpdateProgressWindowPreview?.()
                },
              },
            ]
          : []),
        ...(process.platform === 'darwin' && deps.dev?.setDownloadsPreviewVisible
          ? [
              {
                label: 'Show Downloads Popover Preview',
                type: 'checkbox' as const,
                checked: deps.dev.downloadsPreviewVisible === true,
                click: (menuItem) => {
                  deps.dev?.setDownloadsPreviewVisible?.(menuItem.checked)
                },
              },
            ]
          : []),
        ...(deps.dev?.openJavaScriptDialogPlayground
          ? [
              { type: 'separator' as const },
              {
                label: 'Dialog Playground',
                click: () => {
                  deps.dev?.openJavaScriptDialogPlayground?.()
                },
              },
            ]
          : []),
        {
          label: 'Worktree Creation',
          submenu: DEV_WORKTREE_CREATION_SCENARIOS.map(({ label, scenario }) => ({
            label,
            type: 'radio',
            checked: deps.dev?.worktreeCreationDebugScenario === scenario,
            click: () => {
              deps.dev?.setWorktreeCreationDebugScenario(scenario)
            },
          })),
        },
        {
          label: 'Populate New User Education Tabs',
          click: () => {
            deps.dev?.populateNewUserEducationTabs()
          },
        },
        ...(deps.dev?.openFileViewerLab
          ? [
              {
                label: 'Open File Viewer Lab',
                click: () => {
                  deps.dev?.openFileViewerLab?.()
                },
              },
            ]
          : []),
        ...(deps.dev?.unboxNux
          ? [
              { type: 'separator' as const },
              {
                label: 'NUX Unboxing',
                click: () => {
                  deps.dev?.unboxNux?.()
                },
              },
            ]
          : []),
        ...(deps.dev?.replayNux
          ? [
              ...(deps.dev?.unboxNux ? [] : [{ type: 'separator' as const }]),
              {
                label: 'Replay NUX',
                submenu: DEV_NUX_REPLAY_SECTIONS.map((item) => ({
                  label: item.label,
                  click: () => {
                    deps.dev?.replayNux?.(item.section)
                  },
                })),
              },
            ]
          : []),
        ...(isMac && deps.dev?.setForceChromeImportAccess
          ? [
              {
                label: 'Always Show Chrome Import Access',
                type: 'checkbox' as const,
                checked: deps.dev.forceChromeImportAccess === true,
                click: (item: Electron.MenuItem) => {
                  deps.dev?.setForceChromeImportAccess?.(item.checked)
                },
              },
            ]
          : []),
        ...(developerMenuItems.length > 0
          ? [
              { type: 'separator' as const },
              ...developerMenuItems,
            ]
          : []),
      ],
    })
  }

  // Replay submenu — only listed in dev / when the env opts in. The
  // chat UI is unchanged regardless; this menu just toggles whether
  // the chat runtime talks to the local replay proxy or the real
  // upstream API.
  if (process.env.BROWSER_SHELL_REPLAY_MENU === '1' || process.env.BROWSER_SHELL_REPLAY_MODE) {
    template.push({
      label: 'Replay',
      submenu: buildReplayMenuItems(),
    })
  }
  // Custom Window menu so we can omit macOS's default "Show Next Tab" /
  // "Show Previous Tab" entries. Those entries register Ctrl+Tab and
  // Ctrl+Shift+Tab as menu accelerators, which the OS then consumes
  // before `before-input-event` ever fires — making it impossible to
  // drive our own tab switcher from those shortcuts.
  template.push({
    label: 'Window',
    role: 'window',
    submenu: [
      { role: 'minimize' },
      { role: 'zoom' },
      ...(isMac
        ? [
            { type: 'separator' as const },
            ...shortcutMenuItems('window', shortcutSnapshot),
            { type: 'separator' as const },
            { role: 'front' as const },
            { type: 'separator' as const },
            { role: 'window' as const },
          ]
        : [
            // Non-Mac: do not let Electron bind Cmd/Ctrl+W to "Close
            // Window" here — that key is owned by `tabs.close` in
            // BROWSER_SHORTCUTS (the runtime closes the window
            // automatically when the last tab closes). Use Cmd/Ctrl+
            // Shift+W for "Close Window" to match Chromium browsers.
            // Driven by the registry (`app.close-window` is platform-
            // gated to non-mac so the menu only renders here).
            ...shortcutMenuItems('window', shortcutSnapshot),
          ]),
    ],
  })

  const helpItems = shortcutMenuItems('help', shortcutSnapshot)
  if (helpItems.length) {
    // Explicit registry accelerator also handles AppKit's usual Cmd+? Help
    // chord when a native ContentView owns the first responder.
    template.push({ label: 'Help', role: 'help', submenu: helpItems })
  }

  const menu = Menu.buildFromTemplate(template)
  profileMenuItems.clear()
  indexProfileMenuItems(menu)
  Menu.setApplicationMenu(menu)
  installDockMenu(deps)
}
