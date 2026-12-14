import type { AgentEvent, CanonicalRadiusEventInput } from '@inspector/chat-core'
import type {
  BrowserShellChatEndPayload,
  BrowserShellChatStartRequest,
  BrowserShellPermissionReplyPayload,
  BrowserShellPlanReplyPayload,
  BrowserShellPlanReplyResponse,
} from '../chat/contracts.ts'
import type {
  AgentHarnessModelCatalogListInput,
  AgentHarnessRuntimeProviderModelCatalog,
  AgentHarnessRuntimeProviderRuntimeCatalog,
} from './harness-model-catalog.ts'
import type {
  BrowserShellAgentCredentialSource,
  BrowserShellAgentCredentialType,
} from '../agent-auth/contracts.ts'
import type {
  RadiusAgentHostBrowserHarnessControlLease,
  RadiusAgentHostBrowserHarnessRpcConfig,
  RadiusAgentHostImage,
} from './agent-host-contracts.ts'

export type AgentHarnessProcessCanonicalEventInput = Omit<
  CanonicalRadiusEventInput,
  'conversationId' | 'turnId' | 'seq' | 'source' | 'runId'
> & {
  runId?: string
  source?: CanonicalRadiusEventInput['source']
}

export type AgentHarnessProcessConversationTitleSource =
  | 'harness-native'
  | 'harness-generated'
  | 'harness-preview'
  | (string & {})

export type AgentHarnessProcessConversationTitleReplacePolicy =
  | 'if-generic'
  | 'if-not-user'
  | 'always'

export type AgentHarnessProcessConversationTitleUpdate = {
  title: string
  source?: AgentHarnessProcessConversationTitleSource
  replacePolicy?: AgentHarnessProcessConversationTitleReplacePolicy
  raw?: unknown
}

export type AgentHarnessProcessJsonRpcId = string | number

export type AgentHarnessProcessInitializeParams = {
  extensionId: string
  provider: string
  clientInfo: {
    name: string
    version: string
  }
}

export type AgentHarnessProcessTurnStartParams = {
  requestId: string
  chatId: string
  cwd: string
  request: BrowserShellChatStartRequest
  runId?: string
  browserHarnessControlLease?: RadiusAgentHostBrowserHarnessControlLease
  // Endpoint of main's browser-harness RPC server. External-process harnesses execute
  // browser tools over this endpoint; the in-process service is unreachable from the
  // worker (it imports electron).
  browserHarnessRpc?: RadiusAgentHostBrowserHarnessRpcConfig
  radiusProductSkillPaths?: string[]
  radiusProductSkillPluginPaths?: string[]
  secrets?: {
    env?: Record<string, string | undefined>
  }
  secretValues?: Record<string, string>
}

export type AgentHarnessProcessTurnSteerParams = {
  requestId: string
  message: string
  images?: RadiusAgentHostImage[]
}

export type AgentHarnessProcessTurnAbortParams = {
  requestId: string
}

export type AgentHarnessProcessPlanRespondParams = BrowserShellPlanReplyPayload
export type AgentHarnessProcessPlanRespondResult = Extract<BrowserShellPlanReplyResponse, { ok: true }>
export type AgentHarnessProcessPermissionRespondParams = BrowserShellPermissionReplyPayload
export type AgentHarnessProcessPermissionRespondResult = { handled: boolean }

export type AgentHarnessProcessSettingsStatusParams = {
  setupLaneId?: string
  secretValues?: Record<string, string>
}

export type AgentHarnessProcessSettingsSubmitParams = {
  setupLaneId: string
  values: Record<string, string | number | boolean | null>
  secretValues?: Record<string, string>
}

export type AgentHarnessProcessSettingsClearParams = {
  setupLaneId: string
}

export type AgentHarnessProcessSettingsExecuteParams = {
  operationId: string
  actionId: string
  setupLaneId?: string
}

export type AgentHarnessProcessSettingsCancelParams = {
  operationId: string
}

export type AgentHarnessProcessSettingsCancelResult = {
  canceled: boolean
}

export type AgentHarnessProcessModelsListParams = AgentHarnessModelCatalogListInput & {
  refresh?: boolean
}

export type AgentHarnessProcessRequestMethod =
  | 'initialize'
  | 'models/list'
  | 'settings/status'
  | 'settings/submit'
  | 'settings/clear'
  | 'settings/execute'
  | 'settings/cancel'
  | 'turn/start'
  | 'turn/steer'
  | 'turn/abort'
  | 'permission/respond'
  | 'plan/respond'
  | 'shutdown'

export type AgentHarnessProcessRequestParamsByMethod = {
  initialize: AgentHarnessProcessInitializeParams
  'models/list': AgentHarnessProcessModelsListParams | undefined
  'settings/status': AgentHarnessProcessSettingsStatusParams | undefined
  'settings/submit': AgentHarnessProcessSettingsSubmitParams
  'settings/clear': AgentHarnessProcessSettingsClearParams
  'settings/execute': AgentHarnessProcessSettingsExecuteParams
  'settings/cancel': AgentHarnessProcessSettingsCancelParams
  'turn/start': AgentHarnessProcessTurnStartParams
  'turn/steer': AgentHarnessProcessTurnSteerParams
  'turn/abort': AgentHarnessProcessTurnAbortParams
  'permission/respond': AgentHarnessProcessPermissionRespondParams
  'plan/respond': AgentHarnessProcessPlanRespondParams
  shutdown: undefined
}

export type AgentHarnessProcessRequest<
  Method extends AgentHarnessProcessRequestMethod = AgentHarnessProcessRequestMethod,
> = {
  jsonrpc: '2.0'
  id: AgentHarnessProcessJsonRpcId
  method: Method
  params?: AgentHarnessProcessRequestParamsByMethod[Method]
}

export type AgentHarnessProcessResponse = {
  jsonrpc: '2.0'
  id: AgentHarnessProcessJsonRpcId
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

export type AgentHarnessProcessNotification =
  | {
      jsonrpc: '2.0'
      method: 'events/legacy'
      params: {
        requestId: string
        modelId: string
        event: AgentEvent
      }
    }
  | {
      jsonrpc: '2.0'
      method: 'events/canonical'
      params: {
        requestId: string
        modelId: string
        events: AgentHarnessProcessCanonicalEventInput[]
      }
    }
  | {
      jsonrpc: '2.0'
      method: 'conversation/title'
      params: {
        requestId: string
      } & AgentHarnessProcessConversationTitleUpdate
    }
  | {
      jsonrpc: '2.0'
      method: 'turn/steer-ready'
      params: { requestId: string }
    }
  | {
      jsonrpc: '2.0'
      method: 'turn/end'
      params: {
        requestId: string
        payload: BrowserShellChatEndPayload
      }
    }
  | {
      jsonrpc: '2.0'
      method: 'log'
      params: {
        level: 'debug' | 'info' | 'warn' | 'error'
        message: string
        details?: Record<string, unknown>
      }
    }
  | {
      jsonrpc: '2.0'
      method: 'health'
      params: {
        state: 'ready' | 'busy' | 'draining'
        details?: Record<string, unknown>
      }
    }

export type AgentHarnessProcessMessage =
  | AgentHarnessProcessRequest
  | AgentHarnessProcessResponse
  | AgentHarnessProcessNotification

export type AgentHarnessProcessInitializeResult = {
  ok: true
  extensionId: string
  provider: string
  protocolVersion: 1
}

export type AgentHarnessProcessModelsListResult = AgentHarnessRuntimeProviderRuntimeCatalog | null

export type AgentHarnessProcessSettingsStatusResult = {
  connected: boolean
  credentialSource: BrowserShellAgentCredentialSource
  credentialType: BrowserShellAgentCredentialType
  description?: string
  providerLabel?: string
  authLabel?: string
  canClear?: boolean
} | null

export type AgentHarnessProcessSettingsSubmitResult = {
  modelCatalog?: AgentHarnessRuntimeProviderModelCatalog
} | void

export type AgentHarnessProcessSettingsExecuteResult = {
  modelCatalog?: AgentHarnessRuntimeProviderModelCatalog
  openFilePath?: string
} | void
