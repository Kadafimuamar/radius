import type { ProjectGitDiffLiveTurnMessage } from '@shared/internal-pages/contracts/diffs'
import {
  browserShellRadiusTurnStore,
  type BrowserShellRadiusTurnCompletion,
} from './browser-shell-radius-turn-store'

const latestUpdateByConversationProject = new Map<string, ProjectGitDiffLiveTurnMessage>()

function updateKey(update: ProjectGitDiffLiveTurnMessage): string {
  return `${update.conversationId}\0${update.projectPath}`
}

function rememberLatestUpdate(update: ProjectGitDiffLiveTurnMessage): boolean {
  const key = updateKey(update)
  const current = latestUpdateByConversationProject.get(key)
  if (current && current.turnIndex > update.turnIndex) return false
  latestUpdateByConversationProject.set(key, update)
  return true
}

export function projectGitDiffLiveTurnUpdateFromCompletion(
  completion: BrowserShellRadiusTurnCompletion,
): ProjectGitDiffLiveTurnMessage | null {
  const hasFileChanges = completion.hasFileChanges
  const projectPath = completion.projectPath?.trim()
  if (!hasFileChanges || !projectPath) return null

  return {
    conversationId: completion.conversationId,
    projectPath,
    turnId: completion.turnId,
    turnIndex: completion.turnIndex,
  }
}

export function subscribeProjectGitDiffLiveTurnUpdates(
  listener: (update: ProjectGitDiffLiveTurnMessage) => void,
): () => void {
  for (const update of latestUpdateByConversationProject.values()) listener(update)
  return browserShellRadiusTurnStore.subscribeTurnCompleted((completion) => {
    const update = projectGitDiffLiveTurnUpdateFromCompletion(completion)
    if (update && rememberLatestUpdate(update)) listener(update)
  })
}
