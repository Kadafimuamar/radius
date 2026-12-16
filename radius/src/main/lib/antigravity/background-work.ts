import type { SessionUpdate } from '@agentclientprotocol/sdk'

export class AntigravityBackgroundWork {
  private readonly running = new Set<string>()
  // Set when the last background command settles and cleared by the usage
  // update that ends the CLI's turn: its follow-up reply comes in between.
  private awaitingUsage = false
  private tail?: { activity(): void; finish(): void }

  update(update: SessionUpdate): void {
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      if (update.status === 'completed' || update.status === 'failed') {
        if (this.running.delete(update.toolCallId) && !this.running.size) this.awaitingUsage = true
      } else if (update.kind === 'execute' || update.title === 'Run schedule' || update.title === 'Running schedule') {
        const raw = update.rawInput
        if (raw && typeof raw === 'object' && 'IsDaemon' in raw && raw.IsDaemon === true) {
          this.running.delete(update.toolCallId)
        } else {
          this.running.add(update.toolCallId)
        }
      }
    }
    if (update.sessionUpdate === 'usage_update') this.awaitingUsage = false
    this.tail?.activity()
    if (update.sessionUpdate === 'usage_update' && !this.running.size) this.tail?.finish()
  }

  wait(): Promise<void> | undefined {
    if (!this.running.size && !this.awaitingUsage) return undefined
    return new Promise(resolve => {
      let quiet: NodeJS.Timeout | undefined
      const finish = () => {
        clearTimeout(deferred)
        clearTimeout(quiet)
        this.tail = undefined
        resolve()
      }
      const deferred = setTimeout(finish, 30 * 60_000).unref()
      this.tail = {
        activity: () => {
          clearTimeout(quiet)
          // After the command settles the CLI may still emit its follow-up.
          if (!this.running.size) quiet = setTimeout(finish, 2000).unref()
        },
        finish,
      }
      // The command already settled: wait for its follow-up as activity would.
      if (!this.running.size) this.tail.activity()
    })
  }

  interrupt(): void {
    this.tail?.finish()
  }
}
