import type { BrowserTabPlacement, BrowserWindowModel } from '@inspector/browser-runtime'
import { browserShellMetadataWithTabExtras, browserShellTabExtrasFromMetadata } from '@shared/tabs/tab-extras'
import { tabGroupProjectContext, tabProjectFromExtras } from '@shared/tabs/tab-project-context'
import type { TabGroup } from '@shared/tabs/tab-group-observation'
import { projectIdForRootPath } from '@shared/workspaces/project-record'
import { nativeProductGroups as projectNativeProductGroups } from '@shared/tabs/native-product-groups'
import { DEFAULT_CHAT_CHROME_TITLE } from '@shared/tabs/browser-tab-title'
import { parseRadiusCoreSurfaceUrl } from '@shared/radius-core-surfaces/urls'

/** Product label supplied before native publication, not a later sidebar
 * override. The fork replaces this initial observation with document titles. */
export function nativeTabInitialTitle(url: string): string | undefined {
  return parseRadiusCoreSurfaceUrl(url)?.surfaceName === 'chat' ? DEFAULT_CHAT_CHROME_TITLE : undefined
}

export function nativeProductGroups(model: BrowserWindowModel): TabGroup[] {
  return projectNativeProductGroups(model, { rejectMalformedMetadata: true })
}

/** Decode durable project identity; never interpret an opaque id as a path. */
export function nativeGroupProject(model: BrowserWindowModel, group: TabGroup) {
  const members = new Set(group.tabIds)
  const extras = model.states.filter(tab => members.has(tab.id))
    .map(tab => browserShellTabExtrasFromMetadata(tab.metadata))
    .find(extras => extras?.projectPath && projectIdForRootPath(extras.projectPath) === group.projectId)
  return tabGroupProjectContext(group, extras).groupProject
}

/** Radius workspace policy, not tab mechanics. Only native membership and
 * persisted native annotations may seed an explicitly grouped/split create. */
export function metadataForNativeTabCreation(source: BrowserWindowModel | (() => BrowserWindowModel),
  placement: BrowserTabPlacement | undefined, metadata: unknown): unknown {
  if (!placement || 'afterTabId' in placement) return metadata
  const model = typeof source === 'function' ? source() : source
  const anchor = 'splitTabId' in placement ? model.states.find(tab => tab.id === placement.splitTabId) : undefined
  if ('splitTabId' in placement && !anchor) throw Error('Native split anchor is no longer available')
  const groupId = 'groupId' in placement ? placement.groupId : anchor?.groupId
  const native = groupId === undefined ? undefined : model.groups.find(group => group.id === groupId)
  if (groupId !== undefined && groupId > 0 && !native) throw Error('Native group is no longer available')
  const extras = anchor && browserShellTabExtrasFromMetadata(anchor.metadata)
  let group: TabGroup | undefined
  if (native) {
    const root = JSON.parse(native.metadataJson ?? '{}')
    const annotation = root?.radius?.group
    group = {
      id: typeof annotation?.id === 'string' ? annotation.id : `native-${native.id}`,
      nativeGroupId: native.id, name: native.title ?? '', collapsed: native.collapsed,
      createdAt: 0, tabIds: model.states.filter(tab => tab.groupId === native.id).map(tab => tab.id),
      ...(annotation?.kind === 'project-chat' ? { kind: 'project-chat' as const,
        projectId: typeof annotation.projectId === 'string' ? annotation.projectId : '' } : {}),
      ...(annotation?.workspaceKind === 'worktree' || annotation?.workspaceKind === 'project'
        ? { workspaceKind: annotation.workspaceKind } : {}),
    }
    if (group.kind === 'project-chat' && !group.projectId) throw Error('Native project group has no folder identity')
  }
  const context = tabGroupProjectContext(group, extras)
  if (context.groupProjectId && !context.groupProject) throw Error('Native project group workspace is unresolved')
  const project = context.groupProject ?? tabProjectFromExtras(extras)
  // A new pane shares its workspace, not the source conversation, draft,
  // scratch directory, page attachment, or per-document surface identity.
  const scope = { profileId: extras?.profileId, browsingSessionId: extras?.browsingSessionId,
    ...project,
    ...(project?.projectPath === extras?.projectPath ? { worktreeStatus: extras?.worktreeStatus,
      worktreeRetrying: extras?.worktreeRetrying } : {}) }
  return browserShellMetadataWithTabExtras(metadata, scope, false, group?.id)
}
