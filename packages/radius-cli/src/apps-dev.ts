import { lstat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout } from 'node:timers/promises'

import { RadiusCliError } from './client.js'
import type { RadiusAutomationCommand } from './protocol.js'

export type AppsDevOptions = {
  path: string
  profileId: string
  once: boolean
  expectedDigest?: string
  noOpen: boolean
  view?: string
  appInstance?: string
}

type RecordValue = Record<string, unknown>
export type AppsDevEvent = RecordValue & { event: string }
export type AppsDevIO = {
  request(command: RadiusAutomationCommand): Promise<unknown>
  confirm(review: AppsDevEvent): Promise<boolean>
  emit(event: AppsDevEvent, error?: boolean): void
  signal: AbortSignal
  /** Injectable only for deterministic tests; no CLI polling/timing override. */
  wait?: () => Promise<void>
}

function record(value: unknown): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RadiusCliError('PROTOCOL_INCOMPATIBLE', 'Expected an Apps host object')
  }
  return value as RecordValue
}
function list(value: unknown): RecordValue[] {
  if (!Array.isArray(value)) throw new RadiusCliError('PROTOCOL_INCOMPATIBLE', 'Expected an Apps host list')
  return value.map(record)
}
function text(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new RadiusCliError('PROTOCOL_INCOMPATIBLE', 'Missing Apps host identity')
  return value
}
function digest(value: unknown): string {
  const result = text(value)
  if (!/^[a-f0-9]{64}$/.test(result)) throw new RadiusCliError('PROTOCOL_INCOMPATIBLE', 'Invalid Apps host digest')
  return result
}
function installation(value: unknown): RecordValue {
  const result = record(value)
  text(result.id); text(result.appId); digest(result.releaseDigest)
  if (!Number.isSafeInteger(result.epoch) || Number(result.epoch) < 1 || typeof result.enabled !== 'boolean') {
    throw new RadiusCliError('PROTOCOL_INCOMPATIBLE', 'Invalid Apps installation revision')
  }
  return result
}

async function bundlePath(path: string): Promise<string> {
  try {
    const info = await lstat(path)
    if (info.isFile() && basename(path) === 'radius-app.json') return dirname(path)
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new RadiusCliError('INVALID_ARGUMENT', 'Use a real local bundle/app directory or its radius-app.json, not an archive or symlink')
    }
    try {
      // A root manifest takes precedence, even when invalid. Never fall back
      // around a malformed/symlink manifest to some other executable payload.
      await lstat(join(path, 'radius-app.json'))
      return path
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const child = join(path, 'bundle')
    const bundle = await lstat(child)
    if (!bundle.isDirectory() || bundle.isSymbolicLink()) {
      throw new RadiusCliError('INVALID_ARGUMENT', 'The app directory bundle/ must be a real directory, not a symlink')
    }
    // Do not realpath a symlink into an apparently trusted root. The host must
    // still no-follow, snapshot and digest-check this literal child on each call.
    return child
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new RadiusCliError('NOT_FOUND', 'Local app path is missing or has neither radius-app.json nor a bundle/ directory', { path })
    }
    throw error
  }
}

/** A public-operation orchestrator, not another validator, bundle store or runtime.
 * Polling review observes byte changes/atomic saves/new files using the host's
 * bounded, no-follow snapshot validator. Only its canonical digest is authority.
 */
export async function runAppsDev(options: AppsDevOptions, io: AppsDevIO): Promise<void> {
  if (!options.profileId.trim()) throw new RadiusCliError('INVALID_REQUEST', 'apps dev requires an explicit profile')
  const path = await bundlePath(options.path)
  const call = async (operation: string, input: RecordValue = {}) => {
    io.signal.throwIfAborted()
    try {
      return await io.request({ resource: 'apps', verb: 'call', options: { operation, input, profileId: options.profileId } })
    } catch (error) {
      if (error instanceof RadiusCliError) {
        throw new RadiusCliError(error.code, error.message, { ...error.details, operation })
      }
      throw error
    }
  }
  let appId: string | undefined
  let installationId: string | undefined
  const rejectedDigests = new Set<string>()
  let inspectedRevision: string | undefined
  let attemptedOpenRevision: string | undefined
  const lastErrors = new Map<'reload' | 'runs', string>()
  const runs = new Map<string, string>()
  const reportError = (phase: 'reload' | 'runs', error: unknown) => {
    const normalized = error instanceof RadiusCliError ? error : new RadiusCliError('INTERNAL_ERROR', error instanceof Error ? error.message : String(error))
    if (options.once || ['CONSENT_REQUIRED', 'PROTOCOL_INCOMPATIBLE', 'PERMISSION_DENIED', 'AUTHENTICATION_FAILED', 'RADIUS_NOT_RUNNING'].includes(normalized.code)) throw normalized
    const event = { event: 'error', error: { code: normalized.code, message: normalized.message, details: normalized.details } }
    const signature = JSON.stringify(event)
    if (signature !== lastErrors.get(phase)) io.emit(event, true)
    lastErrors.set(phase, signature)
  }
  const inspectRuns = async () => {
    if (!installationId) return
    const receipts = list(await call('runs.list', { installationId }))
    const live = new Set<string>()
    for (const receipt of receipts) {
      const id = text(receipt.id)
      live.add(id)
      const signature = JSON.stringify(receipt)
      if (runs.get(id) === signature) continue
      runs.set(id, signature)
      io.emit({ event: 'run', receipt }, ['failed', 'cancelled', 'interrupted'].includes(String(receipt.status)))
    }
    for (const id of runs.keys()) if (!live.has(id)) runs.delete(id)
  }
  const present = async (current: RecordValue, manifest: RecordValue) => {
    const revision = `${current.id}:${current.epoch}:${current.releaseDigest}`
    if (inspectedRevision !== revision) {
      // Reads can be retried on the next poll. Only a successfully validated
      // inspection satisfies this revision, never a timeout or stale reply.
      const description = record(await call('apps.describe', { installationId: current.id }))
      const inspected = installation(description.installation)
      if (inspected.id !== current.id || inspected.appId !== current.appId || inspected.epoch !== current.epoch || inspected.releaseDigest !== current.releaseDigest) {
        throw new RadiusCliError('STALE_RELEASE', 'Installation changed before inspection; review the current profile before opening')
      }
      inspectedRevision = revision
      io.emit({ event: 'inspection', description })
    }
    if (options.noOpen || attemptedOpenRevision === revision) return
    // Opening is a mutation: a lost reply may still have created a view. Mark
    // it before attempting presentation and never replay it for this revision.
    attemptedOpenRevision = revision
    const views = record(record(manifest.provides).views)
    const view = options.view ?? 'main'
    let reason: string | undefined
    if (!current.enabled) reason = 'App is disabled; dev does not enable it.'
    else if (!Object.hasOwn(views, view)) {
      if (options.view) throw new RadiusCliError('NOT_FOUND', `View ${JSON.stringify(view)} is not declared`)
      reason = 'No main view; use --view VIEW if another view is declared.'
    } else if (record(manifest.instances).mode !== 'none' && !options.appInstance) {
      reason = 'This view requires existing state. Create/select it explicitly with instances.create/instances.list, then restart with --app-instance INSTANCE.'
    }
    if (reason) { io.emit({ event: 'view-skipped', installationId: current.id, reason }); return }
    const opened = await call('views.open', { installationId: current.id, view,
      ...(options.appInstance ? { instanceId: options.appInstance } : {}) })
    io.emit({ event: 'opened', installationId: current.id, value: opened })
  }

  io.emit({ event: 'watching', path, profileId: options.profileId, once: options.once })
  while (!io.signal.aborted) {
    try {
      const review = record(await call('apps.review', { path }))
      const reviewedDigest = digest(review.digest)
      const manifest = record(review.manifest)
      const nextAppId = `local:${text(manifest.id)}`
      text(manifest.version)
      if (record(review.source).kind !== 'local') throw new RadiusCliError('PERMISSION_DENIED', 'Dev only accepts host-validated local bundles')
      if (appId && appId !== nextAppId) throw new RadiusCliError('PERMISSION_DENIED', 'App identity changed while watching; restart and explicitly review the new app')
      appId = nextAppId
      if (options.expectedDigest && reviewedDigest !== options.expectedDigest) {
        throw new RadiusCliError('STALE_RELEASE', 'Local content does not match --expected-digest; review it again', { expectedDigest: options.expectedDigest, digest: reviewedDigest })
      }
      const matches = list(await call('apps.list')).filter(entry => entry.appId === appId && !entry.removed)
      if (matches.length > 1) throw new RadiusCliError('CONFLICT', 'Multiple installations match the local app; inspect the selected profile')
      let current = matches.length ? installation(matches[0]) : undefined
      if (installationId && current?.id !== installationId) throw new RadiusCliError('PERMISSION_DENIED', 'Installation was removed or replaced while watching; restart to review')
      if (current) installationId = text(current.id)
      if (current?.releaseDigest !== reviewedDigest && !rejectedDigests.has(reviewedDigest)) {
        // Record before consent/dispatch. Failure, decline or ambiguous timeout
        // must not result in another write to these bytes on the next poll.
        rejectedDigests.add(reviewedDigest)
        const proposal: AppsDevEvent = { event: 'review', action: current ? 'update' : 'install', path,
          profileId: options.profileId, digest: reviewedDigest, manifest, ...(current ? { installation: current } : {}),
          policy: 'No new grants or agent delegation. Updates disable triggers and revoke old views; unchanged grants may remain.' }
        io.emit(proposal)
        const approved = options.expectedDigest === reviewedDigest || await io.confirm(proposal)
        io.signal.throwIfAborted()
        if (!approved) {
          if (options.once) throw new RadiusCliError('CONSENT_REQUIRED', 'Installation/update was not approved')
          io.emit({ event: 'declined', digest: reviewedDigest })
        } else {
          const operation = current ? 'apps.update' : 'apps.install'
          const input = current
            ? { path, installationId: current.id, expectedDigest: reviewedDigest, expectedEpoch: current.epoch, expectedReleaseDigest: current.releaseDigest }
            : { path, expectedDigest: reviewedDigest, grants: [], allowAgentInvocation: false }
          current = installation(await call(operation, input))
          installationId = text(current.id)
          if (current.releaseDigest !== reviewedDigest || current.appId !== appId) throw new RadiusCliError('PROTOCOL_INCOMPATIBLE', 'Host returned a different installation identity/digest')
          rejectedDigests.delete(reviewedDigest)
          io.emit({ event: operation === 'apps.install' ? 'installed' : 'updated', installation: current, version: manifest.version })
        }
      }
      if (current?.releaseDigest === reviewedDigest) await present(current, manifest)
      lastErrors.delete('reload')
    } catch (error) {
      if (io.signal.aborted) break
      reportError('reload', error)
    }
    // Observe externally/user-admitted work even while local edits are invalid
    // or an update is blocked. Never invoke/cancel/retry a run on the user's behalf.
    try {
      await inspectRuns()
      lastErrors.delete('runs')
    } catch (error) {
      if (io.signal.aborted) break
      reportError('runs', error)
    }
    if (options.once || io.signal.aborted) break
    try { await (io.wait?.() ?? setTimeout(1000, undefined, { signal: io.signal })) } catch (error) {
      if (!io.signal.aborted) throw error
    }
  }
}
