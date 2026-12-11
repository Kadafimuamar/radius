/** While an accepted Quit or update restart closes every window, a page's
 * "Leave site?" question is answered "Leave" without being shown.
 *
 * By then the workspace session is saved and every window is going away.
 * Hidden Space windows have no visible surface to show the question on, so
 * nobody could answer it. On November 21, 2026 (0.1.101-nightly.34) one
 * unanswered question from a streaming chat page in a background Space left
 * the native close undecided. The update restart then hung on "Restarting to
 * install update…" and every later close was ignored. Answering here keeps
 * that question from ever reaching an unanswerable state.
 *
 * Ordinary tab closes, navigations and reloads keep their prompts. */
let waived: () => boolean = () => false

export function setUnloadPromptWaiver(predicate: () => boolean): void {
  waived = predicate
}

export function unloadPromptsWaived(): boolean {
  try { return waived() } catch { return false }
}

// Questions already on screen when shutdown is decided. Each entry answers
// its question "Leave" and removes its native dialog.
const openPrompts = new Set<() => void>()

/** Register an open "Leave site?" question so a decided shutdown can answer it. */
export function trackOpenUnloadPrompt(answerLeave: () => void): () => void {
  openPrompts.add(answerLeave)
  return () => { openPrompts.delete(answerLeave) }
}

/** Answer every open "Leave site?" question "Leave". Called once Quit is
 * confirmed or an update restart starts, before any window close begins. */
export function answerOpenUnloadPrompts(): number {
  const answers = [...openPrompts]
  openPrompts.clear()
  for (const answer of answers) {
    try { answer() } catch (error) { console.warn('[quit] Could not answer an open leave question', error) }
  }
  return answers.length
}
