import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { nativeSessionSnapshot, type NativeSessionCapture } from './native-session-snapshot'
import { browserShellTabSessionSnapshotForNativeRestore, normalizeBrowserShellProfileTabSessionSnapshot, normalizeBrowserShellTabSessionSnapshot,
  upsertProfileWindowSession, type BrowserShellPersistedWindowState } from '@shared/tabs/tab-session'
import { compareTabSessionSnapshots } from './tab-session-equivalence'
import { preparedSpaceHasContent } from '../profiles/window-manager/prepared-space-session'
import { profileSessionFileRevision } from './profile-session-file-revision'

export interface ProfileWindowWriteRequest {
  storagePath: string
  sessionId: string
  windowState: BrowserShellPersistedWindowState
  active: boolean
  skipPreparedEmpty: boolean
  newtabOverride?: string
  capture: NativeSessionCapture
  excludedTabIds: number[]
}
export type ProfileWindowWriteReceipt = { token: string; previous: string | null; skipped: boolean }

/** Executed only in the shared storage worker. The primary file is NEVER
 * changed here; main must recheck current native and application policy first. */
export function createProfileSessionStorage() {
  const prepared = new Map<string, string>()
  const discardWindow = (token: string): void => {
    const path = prepared.get(token)
    if (!path) return
    try { unlinkSync(path) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    prepared.delete(token)
  }
  return {
    prepareWindow(request: ProfileWindowWriteRequest): ProfileWindowWriteReceipt {
      if (!isAbsolute(request.storagePath) || !request.sessionId || request.sessionId.length > 512) throw Error('Invalid native profile write scope')
      if (prepared.size >= 128) throw Error('Too many uncommitted profile writes')
      // Match the native store's existing Radius normalization boundary, notably
      // stable project-group aliases. Do this before computing expected bytes.
      const decoded = nativeSessionSnapshot(request.capture, new Set(request.excludedTabIds))
      // Normalization rejects empty windows. A prepared Space can legitimately
      // have nothing left after excluding agent-owned tabs.
      if (!decoded.tabs.length && !decoded.groups.length) {
        if (request.skipPreparedEmpty) return { token: '', previous: null, skipped: true }
        throw Error('Native session store rejected the empty snapshot')
      }
      const snapshot = normalizeBrowserShellTabSessionSnapshot(decoded)
      if (!snapshot) throw Error('Invalid normalized native window session')
      if (request.skipPreparedEmpty && !preparedSpaceHasContent(snapshot, request.newtabOverride)) return { token: '', previous: null, skipped: true }
      const file = join(request.storagePath, 'BrowserTabSession.json')
      const previous = profileSessionFileRevision(file)
      const current = previous === null ? null : normalizeBrowserShellProfileTabSessionSnapshot(JSON.parse(readFileSync(file, 'utf8')))
      if (previous !== null && !current) throw Error('Invalid profile session; existing data was not overwritten')
      if (profileSessionFileRevision(file) !== previous) throw Error('Profile changed during preparation')
      const updatedAt = Date.now()
      const next = upsertProfileWindowSession(current, request.sessionId,
        { ...browserShellTabSessionSnapshotForNativeRestore(snapshot), window: request.windowState },
        { active: request.active, updatedAt, maxWindows: Math.max(50, (current?.windows.length ?? 0) + 1) })
      const bytes = JSON.stringify(next) + '\n'
      const token = randomUUID(), temporary = join(request.storagePath, `BrowserTabSession.json.radius-${token}.tmp`)
      mkdirSync(request.storagePath, { recursive: true, mode: 0o700 })
      let fd: number | undefined
      try {
        fd = openSync(temporary, 'wx', 0o600)
        prepared.set(token, temporary)
        writeFileSync(fd, bytes, 'utf8'); fsyncSync(fd); closeSync(fd); fd = undefined
        const readback = normalizeBrowserShellProfileTabSessionSnapshot(JSON.parse(readFileSync(temporary, 'utf8')))
        if (!readback || !compareTabSessionSnapshots(readback, next).equivalent) throw Error('Prepared native session failed readback')
        return { token, previous, skipped: false }
      } catch (error) {
        if (fd !== undefined) closeSync(fd)
        discardWindow(token)
        throw error
      }
    },
    discardWindow,
    close(): void { for (const token of prepared.keys()) discardWindow(token) },
  }
}
