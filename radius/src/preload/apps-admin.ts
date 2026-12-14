import { contextBridge, ipcRenderer } from 'electron'
import { appBridgeDocumentNonce, appBridgeUnavailable, unwrapAppBridgeReply } from '../shared/apps/bridge-reply'

// First-party management only. The main handler rejects app/artifact sessions even for hello.
const CHANNEL = 'radius:apps:admin'
async function send(input: Record<string, unknown>): Promise<unknown> {
  let reply: unknown
  try { reply = await ipcRenderer.invoke(CHANNEL, input) }
  catch { throw appBridgeUnavailable() }
  return unwrapAppBridgeReply(reply)
}
if (process.isMainFrame) {
  let nonce: Promise<string> | undefined
  contextBridge.exposeInMainWorld('radiusAppsAdmin', Object.freeze({
    async call(operation: string, input: unknown = {}): Promise<unknown> {
      nonce ??= send({ method: 'hello' }).then(appBridgeDocumentNonce)
      return send({ method: 'call', operation, input, nonce: await nonce })
    },
  }))
}
