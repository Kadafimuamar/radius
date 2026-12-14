import { app, BrowserWindow, ipcMain } from 'electron'
import { CHAT_INSPECTOR_CHANNEL, type ChatInspectorRequest } from '@shared/chat/inspector'
import { getChatInspectorService, type ChatInspectorService } from './chat-inspector-service'

export function registerChatInspectorHandlers(service?: ChatInspectorService): void {
  ipcMain.handle(CHAT_INSPECTOR_CHANNEL, (event, request: ChatInspectorRequest) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner || owner.webContents !== event.sender || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('Chat inspector is only available to the trusted chat host.')
    }
    return (service ??= getChatInspectorService()).request(request, { allowOpenWorktree: true })
  })
  app.once('will-quit', () => service?.close())
}
