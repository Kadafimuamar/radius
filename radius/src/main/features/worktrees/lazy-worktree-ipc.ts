import { ipcMain, type IpcMain } from 'electron'
import {
  WORKTREE_CREATE_CHANNEL, WORKTREE_CREATE_WITH_DIALOG_CHANNEL, WORKTREE_LIST_CHANNEL,
  WORKTREE_RENAME_CHANNEL, WORKTREE_DELETE_WITH_CONFIRMATION_CHANNEL,
  WORKTREE_GET_SETUP_CHANNEL, WORKTREE_RUN_SETUP_CHANNEL, WORKTREE_SHOW_FAILURE_CHANNEL,
} from '@shared/worktrees/contracts'
import type { WorktreeHandlerOptions } from './worktree-ipc'

type Port = Pick<IpcMain, 'handle'>
type Handler = Parameters<IpcMain['handle']>[1]
export const worktreeCommands = [WORKTREE_CREATE_CHANNEL, WORKTREE_CREATE_WITH_DIALOG_CHANNEL, WORKTREE_LIST_CHANNEL,
  WORKTREE_RENAME_CHANNEL, WORKTREE_DELETE_WITH_CONFIRMATION_CHANNEL,
  WORKTREE_GET_SETUP_CHANNEL, WORKTREE_RUN_SETUP_CHANNEL, WORKTREE_SHOW_FAILURE_CHANNEL] as const

/** Boot registers the protocol only. A retired document cannot start a Git
 * operation or native sheet when its first-use import eventually resolves. */
export function createLazyWorktreeIpc(port: Port, load: () => Promise<(port: Port) => void>) {
  let pending: Promise<Map<string, Handler>> | undefined
  let stopped = false, registered = false
  const ready = () => {
    if (!pending) {
      const attempt = Promise.resolve().then(() => {
        if (stopped) throw Error('Worktree runtime is stopped')
        return load()
      }).then(register => {
        if (stopped) throw Error('Worktree runtime is stopped')
        const handlers = new Map<string, Handler>()
        register({ handle(channel, handler) {
          if (!(worktreeCommands as readonly string[]).includes(channel) || handlers.has(channel)) throw Error('Unexpected worktree command')
          handlers.set(channel, handler)
        } })
        if (handlers.size !== worktreeCommands.length) throw Error('Incomplete worktree implementation')
        return handlers
      })
      pending = attempt
      void attempt.catch(() => { if (pending === attempt) pending = undefined })
    }
    return pending
  }
  return {
    register() {
      if (stopped || registered) return
      registered = true
      for (const channel of worktreeCommands) port.handle(channel, async (event, ...args) => {
        const sender = event.sender
        if (stopped || sender.isDestroyed() || event.senderFrame !== sender.mainFrame) throw Error('Worktree requester is unavailable')
        let live = true
        const retire = () => { live = false }
        sender.once('did-navigate', retire); sender.once('render-process-gone', retire); sender.once('destroyed', retire)
        try {
          const handlers = await ready()
          if (stopped || !live || sender.isDestroyed()) throw Error('Worktree requester is unavailable')
          const handler = handlers.get(channel)
          if (!handler) throw Error('Worktree command is unavailable')
          return handler(event, ...args)
        } finally {
          sender.removeListener('did-navigate', retire); sender.removeListener('render-process-gone', retire); sender.removeListener('destroyed', retire)
        }
      })
    },
    stop() { stopped = true },
  }
}

let lazy: ReturnType<typeof createLazyWorktreeIpc> | undefined
export function registerWorktreeHandlers(options: WorktreeHandlerOptions = {}) {
  lazy ??= createLazyWorktreeIpc(ipcMain, async () => {
    const implementation = await import('./worktree-ipc')
    return port => implementation.registerWorktreeHandlers(options, port)
  })
  lazy.register()
}
export const stopWorktreeIpc = () => lazy?.stop()
