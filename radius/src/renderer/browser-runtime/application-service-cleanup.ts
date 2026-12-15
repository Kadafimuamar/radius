/** Dispose a document's product owners in dependency order. Detach this
 * callback before invoking external code: cleanup can synchronously reenter
 * the window lifecycle. One failing owner must not strand the others, and the
 * caller must still see failure rather than acknowledge successful shutdown.
 * This only handles synchronous disposal, not async-work draining. */
export function createApplicationServiceCleanup(
  disposers: readonly (() => unknown)[],
): () => void {
  let pending = [...disposers]
  return () => {
    const current = pending
    pending = []
    let failed = false, failure: unknown
    for (const dispose of current) {
      try { dispose() } catch (error) {
        if (!failed) { failed = true; failure = error }
      }
    }
    if (failed) throw failure
  }
}
