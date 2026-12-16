import type {
  BrowserShellChatContextPayload,
} from '@shared/chat/contracts'

export type RadiusAgentHostImage = {
  type: 'image'
  data: string
  mimeType: string
}

export type RadiusAgentHostBrowserHarnessContext = Pick<
  BrowserShellChatContextPayload,
  | 'identity'
  | 'surfaceMode'
  | 'currentBrowserTab'
  | 'visibleBrowserTabs'
  | 'browserViewContext'
  | 'openBrowserTabs'
  | 'attachedPages'
  | 'browserUrl'
> & {
  controlLease?: RadiusAgentHostBrowserHarnessControlLease
}

export type RadiusAgentHostBrowserHarnessControlLease = {
  requestId: string
  turnId: string
  token: string
}

export type RadiusAgentHostBrowserHarnessRpcConfig = {
  url: string
  token: string
}
