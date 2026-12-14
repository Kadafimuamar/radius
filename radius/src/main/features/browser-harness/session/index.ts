/**
 * Public surface of the session layer. Pure re-exports: the session classes
 * (`agent-browser-session.ts`, `agent-page.ts`) are Electron-free and
 * test-drivable; the Electron-backed providers and the `browserSessions`
 * singleton live in `wiring.ts`.
 */
export { AgentPage } from './agent-page.ts'
export type { AgentBrowserSession } from './agent-browser-session.ts'
export { isChatSurfaceUrl, CHAT_SURFACE_TARGET_ERROR } from './chat-surface-url.ts'
export { rendererTabIdentity } from './page-factory.ts'
export { findLiveWebContentsById, getAllTrackedWebContents } from './web-contents-tracker.ts'
export { assertBrowserTabControlHeld, browserSessions, resolveSnapshotWebContents } from './wiring.ts'
export { hasOtherBrowserTabController } from '../agent-tabs/native-agent-tab-ownership.ts'
