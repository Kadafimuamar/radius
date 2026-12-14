import type { BrowserWindowModel } from '@inspector/browser-runtime'
import type { TabGroup } from './tab-group-observation'

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const named = (value: unknown): value is string => typeof value === 'string' && value.length > 0

/** Persisted application annotations enrich native groups; a UI publication
 * cannot replace their identity, membership, position or durable policy. */
export function nativeProductGroups(model: BrowserWindowModel, options: { rejectMalformedMetadata?: boolean } = {}): TabGroup[] {
  const sectionOrder = new Map<number, number>()
  const members = new Map<number, number[]>()
  const positions = new Map<number, number>()
  const groupsByTab = new Map(model.states.map(tab => [tab.id, tab.groupId]))
  for (const id of model.ids) {
    positions.set(id, positions.size)
    const groupId = groupsByTab.get(id)
    if (groupId === undefined) continue
    const ids = members.get(groupId) ?? []
    ids.push(id); members.set(groupId, ids)
  }
  const groups = model.groups.map<TabGroup>(native => {
    let root: Record<string, unknown> = {}
    try { root = record(JSON.parse(native.metadataJson ?? '{}')) } catch (error) {
      // UI can still display a native group without annotations; commands
      // must not turn unreadable protection policy into edit permission.
      if (options.rejectMalformedMetadata) throw error
    }
    const annotation = record(record(root.radius).group)
    const persistent = record(root.electronPersistentTabGroup)
    const order = annotation.sectionOrder
    if (Number.isSafeInteger(order) && Number(order) >= 0) sectionOrder.set(native.id, Number(order))
    return {
      id: named(annotation.id) ? annotation.id : named(persistent.id) ? persistent.id : `native-${native.id}`,
      nativeGroupId: native.id, name: native.title ?? '', collapsed: native.collapsed,
      // Wrecking ball has no pinned-groups section: every folder lives in the
      // single Tabs list. Legacy sessions may still carry `pinned: true` in
      // metadata; treating them as pinned splits them out of group drag/drop
      // targets and causes nativeGroupMovePlan to reject drops above them.
      color: native.color, pinned: false, managed: annotation?.managed === true,
      createdAt: typeof annotation?.createdAt === 'number' && Number.isFinite(annotation.createdAt) ? annotation.createdAt : 0,
      tabIds: members.get(native.id) ?? [],
      ...(Number.isSafeInteger(native.index) && Number(native.index) >= 0 ? { nativeOrderIndex: native.index } : {}),
      ...(named(annotation?.savedGroupId) ? { savedGroupId: annotation.savedGroupId } : {}),
      ...(annotation.kind === 'user' || annotation.kind === 'project-chat' || annotation.kind === 'agent' ? { kind: annotation.kind } : {}),
      ...(named(annotation?.projectId) ? { projectId: annotation.projectId } : {}),
      ...(annotation?.workspaceKind === 'worktree' || annotation?.workspaceKind === 'project'
        ? { workspaceKind: annotation.workspaceKind } : {}),
    }
  })
  // This is application section policy from native-owned metadata, not a
  // renderer order store. Real group positions still follow native leaves.
  return groups.sort((left, right) => {
    const position = (group: TabGroup) => group.nativeOrderIndex
      ?? (group.tabIds.length ? positions.get(group.tabIds[0]) ?? -1 : model.ids.length)
    const boundary = position(left) - position(right)
    if (boundary) return boundary
    return (sectionOrder.get(left.nativeGroupId ?? -1) ?? Number.MAX_SAFE_INTEGER)
      - (sectionOrder.get(right.nativeGroupId ?? -1) ?? Number.MAX_SAFE_INTEGER)
  })
}
