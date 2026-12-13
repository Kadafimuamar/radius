import type { ReadSubagents, SendSubagentMessage } from '@inspector/chat-core'
import { type ChatPageCommand, type ChatPageSnapshot } from '@shared/internal-pages/contracts/chat'
import {
  type BrowserShellChatResumeAdviceRequest, type BrowserShellChatResumeAdviceResponse,
  type BrowserShellChatBackgroundTasksGetRequest, type BrowserShellChatBackgroundTasksGetResponse,
  type BrowserShellChatBackgroundTasksSnapshot, type BrowserShellChatResumeWarningDismissRequest,
  type BrowserShellChatBackgroundTaskStopRequest, type BrowserShellChatBackgroundTaskStopResponse,
  type BrowserShellChatResumeWarningDismissResponse,
} from '@shared/chat/contracts'
import type {
  BrowserShellAgentHarnessConnectRequest,
  BrowserShellAgentHarnessConnectResponse,
} from '@shared/agent-auth/contracts'
import { createChatBackgroundTasksRegistry } from '@renderer/features/chat/hooks/use-chat-background-tasks'

type RadiusCoreChatApi = {
  sendCommand(command: ChatPageCommand): void
  onSnapshot(listener: (snapshot: ChatPageSnapshot) => void): () => void
  resumeAdvice?(request: BrowserShellChatResumeAdviceRequest): Promise<BrowserShellChatResumeAdviceResponse>
  dismissResumeWarning?(
    request: BrowserShellChatResumeWarningDismissRequest,
  ): Promise<BrowserShellChatResumeWarningDismissResponse>
  connectAuth?(
    request: BrowserShellAgentHarnessConnectRequest,
  ): Promise<BrowserShellAgentHarnessConnectResponse>
  getSubagents?: ReadSubagents
  sendSubagentMessage?: SendSubagentMessage
  getBackgroundTasks?(
    request: BrowserShellChatBackgroundTasksGetRequest,
  ): Promise<BrowserShellChatBackgroundTasksGetResponse>
  onBackgroundTasksChanged?(
    listener: (snapshot: BrowserShellChatBackgroundTasksSnapshot) => void,
  ): () => void
  stopBackgroundTask?(
    request: BrowserShellChatBackgroundTaskStopRequest,
  ): Promise<BrowserShellChatBackgroundTaskStopResponse>
}

export const readInternalPageSubagents: ReadSubagents = async request => {
  const api = getRadiusCoreChatApi()
  if (!api?.getSubagents) return { ok: false, agents: [], error: 'Subagent history is unavailable.' }
  return api.getSubagents(request)
}

export const sendInternalPageSubagentMessage: SendSubagentMessage = async request => {
  const api = getRadiusCoreChatApi()
  if (!api?.sendSubagentMessage) return { ok: false, error: 'Subagent messaging is unavailable.' }
  return api.sendSubagentMessage(request)
}

export function getRadiusCoreChatApi(): RadiusCoreChatApi | null {
  const root = window as Window & {
    chrome?: {
      corona?: {
        agent?: Partial<RadiusCoreChatApi>
      }
    }
  }
  const chat = root.chrome?.corona?.agent
  if (
    typeof chat?.sendCommand !== 'function' ||
    typeof chat.onSnapshot !== 'function'
  ) {
    return null
  }
  return chat as RadiusCoreChatApi
}

export const radiusCoreBackgroundTasksRegistry = createChatBackgroundTasksRegistry({
  getTasks: async (conversationId) => {
    const chatApi = getRadiusCoreChatApi()
    if (!chatApi?.getBackgroundTasks) {
      return { ok: false, conversationId, tasks: [], error: 'Background tasks unavailable.' }
    }
    return await chatApi.getBackgroundTasks({ conversationId })
  },
  subscribe: (listener) => getRadiusCoreChatApi()?.onBackgroundTasksChanged?.(listener) ?? (() => {}),
})
