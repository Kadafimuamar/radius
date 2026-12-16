import type { ChatTurnService } from './chat-turn-service'
import { isPathWithinWorkspace } from '@main/features/worktrees/workspace-activity-guard'

type StartRequest = Parameters<ChatTurnService['startTurn']>[0]

/** Loading this facade registers no harnesses and opens no chat database. */
export function createChatTurnRuntime(load: () => Promise<ChatTurnService>,
  report: (error: unknown) => void = error => console.warn('[chat-runtime] Deferred command failed', error),
  cwdForStart: (request: StartRequest) => string = request => request.context?.identity?.projectPath ?? request.context?.identity?.cwdPath ?? '') {
  let service: ChatTurnService | undefined
  let loading: Promise<ChatTurnService> | undefined
  const starts = new Set<{ request: StartRequest; cwd: string; cancelled: boolean; admitted: boolean; done: Promise<void> }>()
  const get = (): Promise<ChatTurnService> => {
    loading ??= Promise.resolve().then(load).then(value => { service = value; return value })
    return loading
  }
  const method = <K extends keyof ChatTurnService>(name: K) =>
    async (...args: Parameters<ChatTurnService[K]>): Promise<Awaited<ReturnType<ChatTurnService[K]>>> => {
      const current = await get()
      return await Reflect.apply(current[name], current, args)
    }
  // Cleanup cannot start an agent runtime. If first use is already loading,
  // preserve cancellation/detach ordering rather than dropping the request.
  const ifStarted = (run: (current: ChatTurnService) => void): void => {
    if (service) run(service)
    else if (loading) void loading.then(run).catch(report)
  }
  return {
    get,
    service: {
      startTurn: async (...args: Parameters<ChatTurnService['startTurn']>): Promise<Awaited<ReturnType<ChatTurnService['startTurn']>>> => {
        let complete!: () => void
        const pending = { request: args[0], cwd: cwdForStart(args[0]), cancelled: false, admitted: false,
          done: new Promise<void>(resolve => { complete = resolve }) }
        starts.add(pending)
        try {
          const current = await get()
          if (pending.cancelled) return { ok: false, requestId: pending.request.requestId, error: 'The turn was cancelled before startup.' }
          pending.admitted = true
          const response = await current.startTurn(...args)
          if (pending.cancelled && response.ok) {
            current.cancelTurn({ requestId: pending.request.requestId, turnId: response.turnId })
          }
          return response
        } finally { starts.delete(pending); complete() }
      },
      continueTurn: method('continueTurn'),
      resumeTurn: method('resumeTurn'),
      hydrateConversation: method('hydrateConversation'),
      subscribeTurn: method('subscribeTurn'),
      attachBrowserControl: method('attachBrowserControl'),
      activeTurnForConversation: method('activeTurnForConversation'),
      readChatBlob: method('readChatBlob'),
      steerTurn: method('steerTurn'),
      pendingPermissionProvider: method('pendingPermissionProvider'),
      recordPermissionResolved: method('recordPermissionResolved'),
      resolveAsyncQuestion: method('resolveAsyncQuestion'),
      recordPlanResolved: method('recordPlanResolved'),
      cancelTurn: (...args: Parameters<ChatTurnService['cancelTurn']>) => {
        for (const start of starts) if (args[0].requestId === start.request.requestId) start.cancelled = true
        ifStarted(current => current.cancelTurn(...args))
      },
      cancelConversation: (...args: Parameters<ChatTurnService['cancelConversation']>) => {
        for (const start of starts) if (args[0] === start.request.conversationId) start.cancelled = true
        ifStarted(current => current.cancelConversation(...args))
      },
      unsubscribeTurn: (...args: Parameters<ChatTurnService['unsubscribeTurn']>) => ifStarted(current => current.unsubscribeTurn(...args)),
      detachBrowserControl: (...args: Parameters<ChatTurnService['detachBrowserControl']>) => ifStarted(current => current.detachBrowserControl(...args)),
      hasActiveTurns: () => starts.size > 0 || (service?.hasActiveTurns() ?? false),
      hasActiveProject: (projectPath: string) => [...starts].some(start => isPathWithinWorkspace(start.cwd, projectPath))
        || (service?.hasActiveProject(projectPath) ?? false),
      stopProject: async (projectPath: string) => {
        const pending = [...starts].filter(start => isPathWithinWorkspace(start.cwd, projectPath))
        const prevented = pending.filter(start => !start.admitted).length
        for (const start of pending) start.cancelled = true
        // Deletion must not race a first-use import or an admitted start that
        // has not yet published its active turn. Unrelated projects continue.
        await Promise.all(pending.map(start => start.done))
        const result = loading ? await (await loading).stopProject(projectPath) : { stoppedCount: 0, remainingCount: 0 }
        return { ...result, stoppedCount: result.stoppedCount + prevented }
      },
    },
  }
}

