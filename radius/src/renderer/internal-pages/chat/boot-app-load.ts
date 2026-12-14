interface BootClock {
  requestAnimationFrame(callback: () => void): number
  cancelAnimationFrame(id: number): void
  setTimeout(callback: () => void, delay: number): number
  clearTimeout(id: number): void
}

type BootPage = Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>

/** Give the already editable boot shell a rendering opportunity before the
 * heavy app evaluates. This is a task boundary, not an input/animation delay.
 * Hidden prewarm documents must never wait for a throttled animation frame. */
export function loadChatAppAfterBoot(load: () => void, clock: BootClock = window,
  page: BootPage = document): void {
  if (page.visibilityState !== 'visible') { load(); return }
  let started = false
  let frame: number | null = null
  let task: number | null = null
  const start = () => {
    if (started) return
    started = true
    if (frame !== null) clock.cancelAnimationFrame(frame)
    if (task !== null) clock.clearTimeout(task)
    page.removeEventListener('visibilitychange', visibilityChanged)
    load()
  }
  const visibilityChanged = () => {
    if (page.visibilityState !== 'visible') start()
  }
  page.addEventListener('visibilitychange', visibilityChanged)
  frame = clock.requestAnimationFrame(() => {
    frame = null
    if (!started) task = clock.setTimeout(start, 0)
  })
}
