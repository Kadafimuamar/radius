/**
 * Newtab-side consumer for the consolidated host-renderer snapshots.
 * Replaces the trio of per-feature hooks (`useNewtabSkills`,
 * `useRecentProjects`, `useProjectAttachment`) with a single state
 * holder that mirrors the two snapshots fanned out from
 * `RendererNewtabSnapshotService` on the host side.
 *
 * Snapshots are delivered through the typed internal-page bridge; the
 * page's channel handlers call `applyGlobalSnapshot`/`applyTabSnapshot`.
 *
 * Optimistic updates from user actions (e.g. removing the attached
 * project before the host's snapshot round-trips) go through the
 * granular setters returned alongside the snapshot state. They use
 * functional updaters so adding more fields to `NewtabTabSnapshot`
 * doesn't accidentally clobber unrelated state.
 *
 * URL query params (`?projectAttached=1&projectLabel=…`) seed the initial
 * tab snapshot so a reload immediately shows the attached-project pill
 * without waiting for the host to push.
 */

import * as React from 'react'

import type {
  NewtabGlobalSnapshot,
  NewtabTabSnapshot,
} from '@shared/internal-pages/contracts/chat'
import type { NewtabPresentationSeed } from '@shared/internal-pages/newtab-presentation-seed'
import type { BrowserShellSkillConfig } from '@shared/skills/contracts'
import {
  skillToCommandSuggestion,
  type LoadSkillSuggestionItems,
} from '@renderer/features/chat/input/browser-shell-skill-suggestion'
import { applyRuntimeProviderModelsFromSettingsPreferences } from '@renderer/features/chat/runtime/browser-shell-runtime-provider-data'
import {
  newChatRuntimeDefaultsFromSettings,
  resolveInitialRuntimeSelection,
} from '@renderer/features/chat/runtime/browser-shell-runtime-selection'
import { useSettingsPreferencesSnapshot } from '@renderer/features/settings/hooks/use-settings-preferences-snapshot'
import type { SettingsPreferencesSnapshot } from '@renderer/features/settings/state/settings-preferences-store'
import { applyBoundNewtabTabSnapshot } from './newtab-tab-snapshot'
import { initialProjectAttachmentSource, parseProjectAttachmentFromQuery, type ProjectAttachmentSource } from './project-attachment-seed'
export { initialProjectAttachmentSource, parseProjectAttachmentFromQuery, type ProjectAttachmentSource } from './project-attachment-seed'

export { applyBoundNewtabTabSnapshot } from './newtab-tab-snapshot'

type NewtabRuntimeGlobalSnapshot = Pick<
  NewtabGlobalSnapshot,
  | 'defaultRuntimeSelection'
  | 'permissions'
  | 'enterDuringTurn'
  | 'agentHarnessRuntimeCatalogs'
  | 'agentHarnessModelCatalogs'
>

export function runtimeGlobalSnapshotFromSettings(
  settingsPreferences: SettingsPreferencesSnapshot,
): NewtabRuntimeGlobalSnapshot {
  const runtimeSnapshot: NewtabRuntimeGlobalSnapshot = {
    defaultRuntimeSelection: resolveInitialRuntimeSelection(newChatRuntimeDefaultsFromSettings(settingsPreferences), {
      agentExecutionMode: 'project',
    }),
    enterDuringTurn: settingsPreferences.enterDuringTurn,
    agentHarnessRuntimeCatalogs: settingsPreferences.agentHarnessRuntimeCatalogs,
    agentHarnessModelCatalogs: settingsPreferences.agentHarnessModelCatalogs,
  }
  if (settingsPreferences.declaredChatDefaults?.permissions) {
    runtimeSnapshot.permissions = settingsPreferences.declaredChatDefaults.permissions
  }
  return runtimeSnapshot
}

const EMPTY_GLOBAL: NewtabGlobalSnapshot = {
  skills: [],
  recentProjects: [],
  archivedProjects: [],
  defaultRuntimeSelection: resolveInitialRuntimeSelection(null, { agentExecutionMode: 'project' }),
  agentHarnessRuntimeCatalogs: {},
  agentHarnessModelCatalogs: {},
}

export function initialNewtabGlobalSnapshotFromSources(
  settingsPreferences: SettingsPreferencesSnapshot,
  presentationSeed?: NewtabPresentationSeed | null,
): NewtabGlobalSnapshot {
  const settingsRuntimeSnapshot = runtimeGlobalSnapshotFromSettings(settingsPreferences)
  return {
    ...EMPTY_GLOBAL,
    ...(settingsPreferences.hydrated ? settingsRuntimeSnapshot : {}),
    // The URL seed is captured by the host at tab creation time. A new
    // renderer can synchronously read the previous persisted settings while
    // the user's latest default mutation is still crossing IPC, so the seed
    // must win until the host pushes its canonical global snapshot.
    ...(presentationSeed
      ? { defaultRuntimeSelection: presentationSeed.runtime.selection }
      : {}),
  }
}

export function shouldApplyLocalSettingsRuntimeSnapshot(
  settingsHydrated: boolean,
  hasPresentationSeed: boolean,
  hostGlobalApplied: boolean,
): boolean {
  return settingsHydrated && !hasPresentationSeed && !hostGlobalApplied
}

function initialTabSnapshot(info: ProjectAttachmentSource): NewtabTabSnapshot {
  return {
    browserTabId: null,
    automationGroupId: null,
    projectAttachment: parseProjectAttachmentFromQuery(initialProjectAttachmentSource(
      info, typeof window === 'undefined' ? '' : window.location.search,
    )),
  }
}

export function useNewtabSnapshot(
  info: ProjectAttachmentSource,
  presentationSeed?: NewtabPresentationSeed | null,
) {
  const settingsPreferences = useSettingsPreferencesSnapshot()
  const settingsRuntimeSnapshot = React.useMemo(
    () => runtimeGlobalSnapshotFromSettings(settingsPreferences),
    [settingsPreferences],
  )
  const [global, setGlobalState] = React.useState<NewtabGlobalSnapshot>(() =>
    initialNewtabGlobalSnapshotFromSources(settingsPreferences, presentationSeed),
  )
  // True once a real source's values are actually IN `global`. Until then it
  // holds the module-scope fallbacks in EMPTY_GLOBAL, and painting composer
  // identity (default model/effort/permissions) from those shows values the
  // user never chose — the new-tab "Extra High → High" effort flash.
  // Surfaces with a synchronous preload read are hydrated at first render;
  // the extension-hosted chat page flips this when the async bridge answers.
  // Deliberately set in the same state batch as the corresponding
  // setGlobalState so there is no commit where the gate is open but the
  // values are still the fallbacks.
  const [settingsApplied, setSettingsApplied] = React.useState(
    () => settingsPreferences.hydrated || Boolean(presentationSeed),
  )
  const [authoritativeSettingsApplied, setAuthoritativeSettingsApplied] = React.useState(
    () => settingsPreferences.hydrated && !presentationSeed,
  )
  const [hostGlobalApplied, setHostGlobalApplied] = React.useState(false)
  const runtimeDefaultsReady = settingsApplied || hostGlobalApplied
  const runtimeDefaultsAuthoritative = authoritativeSettingsApplied || hostGlobalApplied
  const [tab, setTabState] = React.useState<NewtabTabSnapshot>(() => initialTabSnapshot(info))
  // Once the host pushes its authoritative tab snapshot, the URL query is no
  // longer a source of truth for projectAttachment. This flag lets the
  // URL-seed effect below stop re-seeding so a later `info` change (e.g. the
  // contentview redirecting to a clean URL) can't clobber the host's value.
  const hasHostSnapshotRef = React.useRef(false)
  const applyGlobalSnapshot = React.useCallback((detail: NewtabGlobalSnapshot | null | undefined) => {
    if (!detail) return
    applyRuntimeProviderModelsFromSettingsPreferences({
      agentHarnessRuntimeCatalogs: detail.agentHarnessRuntimeCatalogs,
      agentHarnessModelCatalogs: detail.agentHarnessModelCatalogs,
    })
    setGlobalState({ ...EMPTY_GLOBAL, ...detail })
    setHostGlobalApplied(true)
  }, [])
  const applyTabSnapshot = React.useCallback((detail: NewtabTabSnapshot | null | undefined) => {
    if (!detail) return
    hasHostSnapshotRef.current = true
    setTabState((current) => applyBoundNewtabTabSnapshot(current, detail))
  }, [])

  React.useEffect(() => {
    // A seeded tab must not let a stale renderer-local settings read replace
    // the exact defaults captured by its creator. Once the host snapshot is
    // installed it remains the authority for subsequent live changes.
    if (!shouldApplyLocalSettingsRuntimeSnapshot(
      settingsPreferences.hydrated,
      Boolean(presentationSeed),
      hostGlobalApplied,
    )) return
    setGlobalState((prev) => {
      const next = {
        ...prev,
        ...settingsRuntimeSnapshot,
      }
      if (!settingsRuntimeSnapshot.permissions) delete next.permissions
      return next
    })
    setSettingsApplied(true)
    setAuthoritativeSettingsApplied(true)
  }, [hostGlobalApplied, presentationSeed, settingsPreferences.hydrated, settingsRuntimeSnapshot])

  /**
   * TipTap's suggestion plugin captures `slashCommandSuggestion.items`
   * at editor mount time and never re-reads it when React re-renders.
   * So a `useCallback` loader that depends on `global.skills` would
   * permanently capture the initial empty array, and skills arriving
   * later via the host snapshot would never reach the suggestion menu.
   *
   * The ref + stable-callback pattern (mirrors the pre-snapshot
   * `useNewtabSkills` hook) lets the captured callback re-read the
   * latest skills on every menu open.
   */
  const skillsRef = React.useRef<readonly BrowserShellSkillConfig[]>(EMPTY_GLOBAL.skills)
  React.useEffect(() => {
    skillsRef.current = global.skills
  }, [global.skills])

  /**
   * Refresh the URL-seeded attachment whenever `info` changes (e.g. the
   * contentview redirects from `?projectAttached=1` back to a clean URL) —
   * but only until the host has pushed its authoritative snapshot. After that
   * the host (and optimistic user actions) own `projectAttachment`, so a stray
   * `info` change must not overwrite it back to whatever the URL says.
   */
  React.useEffect(() => {
    if (hasHostSnapshotRef.current) return
    setTabState((prev) => ({
      ...prev,
      projectAttachment: parseProjectAttachmentFromQuery(initialProjectAttachmentSource(
        info, typeof window === 'undefined' ? '' : window.location.search,
      )),
    }))
  }, [info])

  const setProjectAttachment = React.useCallback(
    (next: NewtabTabSnapshot['projectAttachment']) => {
      setTabState((prev) => ({ ...prev, projectAttachment: next }))
    },
    [],
  )

  /**
   * Filter the latest skill set for the TipTap slash menu. Reads
   * `skillsRef.current` lazily on each invocation so TipTap's
   * captured-at-mount loader keeps seeing the freshest snapshot.
   */
  const suggestionLoader = React.useCallback<LoadSkillSuggestionItems>(
    async (rawQuery) => {
      const needle = rawQuery.trim().toLowerCase()
      const items = skillsRef.current.map((skill: BrowserShellSkillConfig) =>
        skillToCommandSuggestion(skill),
      )
      if (!needle) return items
      return items.filter((item) => {
        const haystack = `${item.name ?? ''} ${item.id} ${item.description ?? ''}`.toLowerCase()
        return haystack.includes(needle)
      })
    },
    [],
  )

  return {
    global,
    tab,
    runtimeDefaultsReady,
    runtimeDefaultsAuthoritative,
    setProjectAttachment,
    suggestionLoader,
    applyGlobalSnapshot,
    applyTabSnapshot,
  } as const
}
