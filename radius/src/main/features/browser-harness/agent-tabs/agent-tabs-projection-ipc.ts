import { BrowserWindow, ipcMain } from 'electron'
import { isDeepStrictEqual } from 'node:util'
import { AGENT_TABS_CONNECT, AGENT_TABS_DISCONNECT, AGENT_TABS_PROJECTION } from '@shared/tabs/agent-tabs'
import { agentTabsProjection, observeAgentTabsProjection } from './native-agent-tabs-registry'

/** Projection leases are document-scoped; ownership is native-window-scoped. */
export function registerAgentTabsProjectionIpc(trusted: (window: BrowserWindow, url: string) => boolean): void {
  const clients = new Map<number, { token: string; dispose(): void }>()
  ipcMain.handle(AGENT_TABS_CONNECT, (event, token: unknown) => {
    const sender = event.sender
    const window = BrowserWindow.fromWebContents(sender)
    if (!window || window.webContents !== sender || event.senderFrame !== sender.mainFrame
      || !trusted(window, event.senderFrame.url)) throw new Error('Untrusted Agent Tabs document')
    if (typeof token !== 'string' || !token || token.length > 128) throw new Error('Invalid Agent Tabs subscription')
    clients.get(sender.id)?.dispose()
    const initial = agentTabsProjection(window)
    let publishedTabs = initial.tabs
    const off = observeAgentTabsProjection(() => {
      if (!sender.isDestroyed() && !window.isDestroyed()) {
        const snapshot = agentTabsProjection(window)
        // This is a complete projection, not a sequential delta stream. A
        // foreign window's revision does not change this subscriber's policy.
        if (isDeepStrictEqual(snapshot.tabs, publishedTabs)) return
        const previous = publishedTabs
        publishedTabs = snapshot.tabs
        try {
          sender.send(AGENT_TABS_PROJECTION, { token, snapshot })
        } catch (error) {
          // Preserve a newer reentrant publication; otherwise allow retry.
          if (publishedTabs === snapshot.tabs) publishedTabs = previous
          throw error
        }
      }
    })
    const dispose = () => {
      off()
      sender.removeListener('destroyed', dispose)
      sender.removeListener('render-process-gone', dispose)
      sender.removeListener('did-start-navigation', navigation)
      if (clients.get(sender.id)?.token === token) clients.delete(sender.id)
    }
    const navigation = (_event: unknown, _url: string, inPlace: boolean, main: boolean) => {
      if (main && !inPlace) dispose()
    }
    clients.set(sender.id, { token, dispose })
    sender.once('destroyed', dispose)
    sender.once('render-process-gone', dispose)
    sender.on('did-start-navigation', navigation)
    return initial
  })
  ipcMain.handle(AGENT_TABS_DISCONNECT, (event, token: unknown) => {
    const client = clients.get(event.sender.id)
    if (client && client.token === token) client.dispose()
  })
}
