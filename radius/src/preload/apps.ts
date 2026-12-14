import { contextBridge, ipcRenderer } from 'electron'
import { appBridgeDocumentNonce, appBridgeUnavailable, unwrapAppBridgeReply } from '../shared/apps/bridge-reply'

// Bundled alone as apps.js: no Radius shell API, Node API, or arbitrary IPC exposure.
const CHANNEL = 'radius:apps:view'
async function send(request: Record<string, unknown>): Promise<unknown> {
  let reply: unknown
  try { reply = await ipcRenderer.invoke(CHANNEL, request) }
  catch { throw appBridgeUnavailable() }
  return unwrapAppBridgeReply(reply)
}

if (process.isMainFrame) {
  // The nonce lives only in this isolated world's closure. Page JSON never supplies identity.
  let documentNonce: Promise<string> | undefined
  const nonce = (): Promise<string> => {
    documentNonce ??= send({ method: 'hello' }).then(appBridgeDocumentNonce)
    return documentNonce
  }
  const call = async (method: string, input: Record<string, unknown> = {}): Promise<unknown> =>
    send({ ...input, method, nonce: await nonce() })
  contextBridge.exposeInMainWorld('radiusApp', Object.freeze({
    describe: () => call('describe'),
    invoke: (action: string, input: unknown, options?: { contextHandle?: string }) => call('invoke', {
      action, input, ...(options?.contextHandle !== undefined ? { contextHandle: options.contextHandle } : {}),
    }),
    getRun: (runId: string) => call('getRun', { runId }),
    events: (after = 0) => call('events', { after }),
    getInstance: () => call('getInstance'),
    listRuns: () => call('listRuns'),
    cancelRun: (runId: string) => call('cancelRun', { runId }),
    listArtifacts: () => call('listArtifacts'),
    openArtifact: (artifactId: string) => call('openArtifact', { artifactId }),
    listTriggers: () => call('listTriggers'),
  }))
}
