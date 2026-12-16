export interface CoalescedSchedule {
  cancel(): void
}

/**
 * Drain a burst of IPC messages in one task. Frame pacing belongs to the text
 * renderer. Waiting for a frame here also delays short deltas and makes event
 * delivery depend on whether a background tab is painting.
 */
export function scheduleCoalesced(callback: () => void): CoalescedSchedule {
  const { port1, port2 } = new MessageChannel()
  const cancel = () => {
    port1.onmessage = null
    port1.close()
    port2.close()
  }
  port1.onmessage = () => {
    cancel()
    callback()
  }
  port2.postMessage(null)
  return { cancel }
}
