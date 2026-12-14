import { randomUUID } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import fs, { type FileHandle } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { AppContractError, APP_GENERATION_LIMITS, APP_LIMITS, type AppArtifact, type AppEvent, type AppInstallation, type AppInstance, type AppRun, type AppTriggerBinding } from '../../../shared/apps/contract'
import { APP_JSON_LIMITS, canonicalAppJson, parseAppJson } from '../../../shared/apps/manifest'
import type { AppReleaseRevocation } from './revocation'

export type StoredAppArtifact = Omit<AppArtifact, 'html'> & { digest: string; bytes: number }
export interface AppState {
  schemaVersion: 1
  installations: AppInstallation[]
  instances: AppInstance[]
  runs: AppRun[]
  triggers: AppTriggerBinding[]
  artifacts: StoredAppArtifact[]
  events: AppEvent[]
  sequence: number
  revocations?: AppReleaseRevocation[]
}
const empty = (): AppState => ({ schemaVersion: 1, installations: [], instances: [], runs: [], triggers: [], artifacts: [], events: [], sequence: 0, revocations: [] })
const owners = new Map<string, string>()
export type AppStateHealth = { status: 'healthy' | 'closed' } | { status: 'poisoned'; error: { code: 'EFFECT_UNKNOWN'; message: string } }
export const APP_LEDGER_LIMITS = Object.freeze({ bytes: Math.min(APP_LIMITS.storeBytes, APP_JSON_LIMITS.bytes), triggers: 1024, occurrences: 4096, eventDepth: 4 })

function check(ok: unknown, message: string): asserts ok { if (!ok) throw new AppContractError('CORRUPT_STATE', message) }
function row(value: unknown, fields: readonly string[], required: readonly string[] = fields): void {
  check(value && typeof value === 'object' && !Array.isArray(value), 'Expected ledger record')
  check(Object.keys(value).every(k => fields.includes(k)) && required.every(k => Object.hasOwn(value, k)), 'Invalid/missing ledger fields')
}
function text(value: unknown, label: string, maximum = 512, emptyAllowed = false): asserts value is string { check(typeof value === 'string' && value.length <= maximum && (emptyAllowed || value.length > 0), `Invalid ${label}`) }
function uint(value: unknown, label: string, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): asserts value is number { check(typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum, `Invalid ${label}`) }
function bool(value: unknown): void { check(typeof value === 'boolean', 'Invalid ledger boolean') }
function identifier(value: unknown, prefix: string): asserts value is string { text(value, 'host identity', 128); check(new RegExp(`^${prefix}_[A-Za-z0-9-]+$`).test(value), 'Invalid/path-unsafe host identity') }
function localName(value: unknown): void { text(value, 'local identifier', 64); check(/^[A-Za-z][A-Za-z0-9_-]*$/.test(value) && !['constructor', 'prototype', '__proto__'].includes(value), 'Invalid local identifier') }
function digest(value: unknown): void { check(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value), 'Invalid digest') }
function timestamp(value: unknown): void {
  text(value, 'timestamp', 24)
  check(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value, 'Invalid canonical timestamp')
}
function date(value: unknown): void {
  text(value, 'calendar date', 10)
  check(/^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00.000Z`)) && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value, 'Invalid calendar date')
}
function delivery(value: unknown): void { check(value === 'none' || value === 'background-tab', 'Invalid artifact delivery policy') }
function json(value: unknown, maximum: number, objectOnly = false): void {
  if (objectOnly) check(value && typeof value === 'object' && !Array.isArray(value), 'Expected JSON object')
  check(Buffer.byteLength(canonicalAppJson(value)) <= maximum, 'Ledger JSON field exceeds limit')
}
const terminal = (status: string): boolean => ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(status)

/** Receives strictly normalized JSON, never getters/prototypes/undefined. Optional
 * historical run/instance links may be pruned, but present links cannot cross owners. */
function assertState(value: unknown): asserts value is AppState {
  row(value, ['schemaVersion', 'installations', 'instances', 'runs', 'triggers', 'artifacts', 'events', 'sequence', 'revocations'], ['schemaVersion', 'installations', 'instances', 'runs', 'triggers', 'artifacts', 'events', 'sequence'])
  const state = value as AppState
  check(state.schemaVersion === 1, 'Unsupported app ledger schema'); uint(state.sequence, 'event sequence')
  if (state.revocations !== undefined) {
    check(Array.isArray(state.revocations) && state.revocations.length <= 2048, 'Invalid revocation inventory')
    const identities = new Set<string>()
    for (const r of state.revocations) {
      row(r, ['publisherId', 'appId', 'digest', 'revokedAt', 'reason'])
      text(r.publisherId, 'revocation publisher', 128); check(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(r.publisherId), 'Invalid publisher')
      text(r.appId, 'revocation app', 128); check(/^[a-z][a-z0-9.-]*$/.test(r.appId), 'Invalid app')
      digest(r.digest); timestamp(r.revokedAt); text(r.reason, 'revocation reason', 1000); check(!/\p{Cc}/u.test(r.reason), 'Invalid reason')
      const key = `${r.publisherId}/${r.appId}/${r.digest}`; check(!identities.has(key), 'Duplicate revocation'); identities.add(key)
      check(!state.installations.some(i => i.appId === `catalog:${r.publisherId}:${r.appId}` && i.releaseDigest === r.digest && i.enabled), 'Revoked release cannot be enabled')
    }
  }
  const tables = [[state.installations, APP_LIMITS.installations, 'install'], [state.instances, APP_LIMITS.instances, 'instance'], [state.runs, APP_LIMITS.runs, 'run'], [state.triggers, APP_LEDGER_LIMITS.triggers, 'trigger'], [state.artifacts, APP_LIMITS.artifacts, 'artifact'], [state.events, APP_LIMITS.events, 'event']] as const
  for (const [entries, maximum, prefix] of tables) {
    check(Array.isArray(entries) && entries.length <= maximum, `Invalid ${prefix} ledger count`)
    const ids = new Set<string>()
    for (const entry of entries) { check(entry && typeof entry === 'object' && !Array.isArray(entry), 'Invalid ledger entry'); identifier(entry.id, prefix); check(!ids.has(entry.id), 'Duplicate ledger identity'); ids.add(entry.id) }
  }
  const installations = new Map(state.installations.map(i => [i.id, i]))
  const instances = new Map(state.instances.map(i => [i.id, i]))
  const runs = new Map(state.runs.map(i => [i.id, i]))
  const triggers = new Map(state.triggers.map(i => [i.id, i]))
  const installation = (id: unknown): AppInstallation => { identifier(id, 'install'); const i = installations.get(id); check(i, 'Unknown installation reference'); return i }
  const instanceScope = (id: unknown, owner: string, mustExist = false): void => {
    if (id === undefined) return
    identifier(id, 'instance'); const instance = instances.get(id)
    check((!mustExist || instance) && (!instance || instance.installationId === owner), 'Cross-owner/missing instance reference')
  }
  const runScope = (id: unknown, owner: string, instanceId?: string): AppRun | undefined => {
    if (id === undefined) return undefined
    identifier(id, 'run'); const run = runs.get(id)
    check(!run || (run.installationId === owner && run.instanceId === instanceId), 'Cross-owner run reference'); return run
  }
  for (const i of state.installations) {
    row(i, ['id', 'appId', 'releaseDigest', 'enabled', 'grants', 'epoch', 'allowAgentInvocation', 'removed', 'createdAt'], ['id', 'appId', 'releaseDigest', 'enabled', 'grants', 'epoch', 'allowAgentInvocation', 'createdAt'])
    text(i.appId, 'app identity'); check(/^[A-Za-z0-9][A-Za-z0-9_.:-]*:[a-z][a-z0-9.-]*$/.test(i.appId), 'Unnamespaced app identity')
    digest(i.releaseDigest); bool(i.enabled); bool(i.allowAgentInvocation); if (i.removed !== undefined) bool(i.removed)
    uint(i.epoch, 'authority epoch', 1); timestamp(i.createdAt)
    check(Array.isArray(i.grants) && i.grants.length <= 64 && new Set(i.grants).size === i.grants.length, 'Invalid grant inventory'); for (const grant of i.grants) localName(grant)
  }
  for (const i of state.instances) {
    row(i, ['id', 'installationId', 'configuration', 'configurationRevision', 'stateSchemaVersion', 'state', 'revision', 'createdAt'])
    installation(i.installationId); json(i.configuration, APP_LIMITS.inputBytes, true); json(i.state, APP_LIMITS.stateBytes)
    uint(i.configurationRevision, 'configuration revision', 1); uint(i.stateSchemaVersion, 'state schema version', 1, 2_147_483_647); uint(i.revision, 'state revision'); timestamp(i.createdAt)
  }
  for (const r of state.runs) {
    row(r, ['id', 'installationId', 'instanceId', 'action', 'input', 'callerId', 'callerKind', 'idempotencyKey', 'fingerprint', 'releaseDigest', 'epoch', 'configuration', 'configurationRevision', 'context', 'status', 'createdAt', 'deadline', 'finishedAt', 'logicalTime', 'usageBudget', 'authentication', 'trigger', 'eventRootRunId', 'eventDepth', 'result', 'error', 'effects'], ['id', 'installationId', 'action', 'input', 'callerId', 'callerKind', 'idempotencyKey', 'fingerprint', 'releaseDigest', 'epoch', 'configuration', 'configurationRevision', 'status', 'createdAt', 'deadline', 'logicalTime', 'effects'])
    const owner = installation(r.installationId); instanceScope(r.instanceId, owner.id); localName(r.action)
    json(r.input, APP_LIMITS.inputBytes, true); text(r.callerId, 'caller identity'); text(r.idempotencyKey, 'idempotency key', 200)
    check(['user', 'agent', 'view', 'trigger'].includes(r.callerKind), 'Invalid caller kind'); digest(r.fingerprint); digest(r.releaseDigest)
    uint(r.epoch, 'run authority epoch', 1, owner.epoch); json(r.configuration, APP_LIMITS.inputBytes, true); uint(r.configurationRevision, 'run configuration revision')
    check(['queued', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'interrupted'].includes(r.status), 'Invalid run status')
    timestamp(r.createdAt); timestamp(r.deadline); timestamp(r.logicalTime)
    if (r.authentication !== undefined) check(r.authentication === 'subscription' && r.usageBudget === undefined, 'Invalid generation authentication policy')
    check(Date.parse(r.deadline) >= Date.parse(r.createdAt) && Date.parse(r.deadline) - Date.parse(r.createdAt) <= APP_LIMITS.deadlineMs, 'Invalid run deadline budget')
    if (r.usageBudget !== undefined) {
      row(r.usageBudget, ['maxTotalTokens', 'maxCostUsd'])
      uint(r.usageBudget.maxTotalTokens, 'generation token budget', 1, APP_GENERATION_LIMITS.maxTotalTokens)
      check(typeof r.usageBudget.maxCostUsd === 'number' && Number.isFinite(r.usageBudget.maxCostUsd) && r.usageBudget.maxCostUsd > 0 && r.usageBudget.maxCostUsd <= APP_GENERATION_LIMITS.maxCostUsd, 'Invalid generation cost budget')
    }
    check(terminal(r.status) === Object.hasOwn(r, 'finishedAt'), 'Invalid terminal receipt timestamp'); if (r.finishedAt !== undefined) timestamp(r.finishedAt)
    if (Object.hasOwn(r, 'result')) json(r.result, APP_LIMITS.outputBytes)
    if (r.status === 'succeeded') check(Object.hasOwn(r, 'result') && !r.error, 'Succeeded receipt lacks result or carries an error')
    if (['failed', 'cancelled', 'interrupted'].includes(r.status)) check(r.error, 'Failed receipt lacks an error')
    if (r.error !== undefined) { row(r.error, ['code', 'message']); text(r.error.code, 'error code', 64); check(/^[A-Z][A-Z0-9_]*$/.test(r.error.code), 'Invalid error code'); text(r.error.message, 'error message', 4096, true) }
    check(Array.isArray(r.effects) && r.effects.length <= APP_LIMITS.maxHostCalls + 1, 'Invalid effect ledger')
    for (const effect of r.effects) {
      row(effect, ['method', 'status', 'at', 'detail'], ['method', 'status', 'at']); text(effect.method, 'effect method', 128)
      check(/^[A-Za-z][A-Za-z0-9_.-]*$/.test(effect.method) && ['committed', 'failed', 'unknown'].includes(effect.status), 'Invalid effect receipt'); timestamp(effect.at)
      if (effect.detail !== undefined) text(effect.detail, 'effect detail', 4096, true)
    }
    if (r.context !== undefined) {
      row(r.context, ['tabId', 'windowId', 'documentId', 'title', 'url'])
      for (const field of ['tabId', 'windowId', 'documentId'] as const) text(r.context[field], 'captured target identity')
      text(r.context.title, 'captured title', 16_384, true); text(r.context.url, 'captured URL', 16_384, true)
    }
    if (r.eventRootRunId !== undefined) runScope(r.eventRootRunId, owner.id, r.instanceId)
    if (r.eventDepth !== undefined) { uint(r.eventDepth, 'event chain depth', 1, APP_LEDGER_LIMITS.eventDepth); identifier(r.eventRootRunId, 'run') }
    if (r.trigger !== undefined) {
      row(r.trigger, ['bindingId', 'revision', 'occurrence', 'delivery']); identifier(r.trigger.bindingId, 'trigger'); uint(r.trigger.revision, 'trigger receipt revision', 1); delivery(r.trigger.delivery)
      check(r.callerKind === 'trigger' && r.callerId === r.trigger.bindingId, 'Forged trigger receipt caller'); text(r.trigger.occurrence, 'trigger occurrence', 32)
      if (r.trigger.occurrence.startsWith('event:')) { check(/^event:[1-9][0-9]*$/.test(r.trigger.occurrence), 'Invalid event occurrence'); uint(Number(r.trigger.occurrence.slice(6)), 'event occurrence sequence', 1, state.sequence) } else date(r.trigger.occurrence)
      const binding = triggers.get(r.trigger.bindingId)
      check(!binding || (binding.installationId === owner.id && binding.instanceId === r.instanceId && binding.revision >= r.trigger.revision), 'Cross-owner/future trigger receipt')
    }
  }
  for (const t of state.triggers) {
    row(t, ['id', 'installationId', 'instanceId', 'trigger', 'enabled', 'revision', 'input', 'timeZone', 'localTime', 'effectiveDate', 'delivery', 'occurrences', 'eventAfter'], ['id', 'installationId', 'trigger', 'enabled', 'revision', 'input', 'delivery', 'occurrences'])
    const owner = installation(t.installationId); instanceScope(t.instanceId, owner.id, true); localName(t.trigger); bool(t.enabled); uint(t.revision, 'trigger revision', 1); json(t.input, APP_LIMITS.inputBytes, true); delivery(t.delivery)
    check(Array.isArray(t.occurrences) && t.occurrences.length <= APP_LEDGER_LIMITS.occurrences && new Set(t.occurrences).size === t.occurrences.length, 'Invalid occurrence inventory')
    for (const occurrence of t.occurrences) date(occurrence)
    check((t.timeZone === undefined) === (t.localTime === undefined), 'Incomplete daily schedule metadata')
    if (t.timeZone !== undefined) {
      text(t.timeZone, 'IANA timezone', 100)
      try { new Intl.DateTimeFormat('en', { timeZone: t.timeZone }).format(0) } catch { throw new AppContractError('CORRUPT_STATE', 'Invalid IANA timezone') }
      check(typeof t.localTime === 'string' && /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(t.localTime), 'Invalid daily localTime')
    }
    if (t.effectiveDate !== undefined) { date(t.effectiveDate); check(t.timeZone !== undefined, 'Date without schedule metadata') }
    if (t.eventAfter !== undefined) uint(t.eventAfter, 'event cursor', 0, state.sequence)
  }
  let artifactBytes = 0
  for (const a of state.artifacts) {
    row(a, ['id', 'installationId', 'instanceId', 'runId', 'releaseDigest', 'title', 'createdAt', 'digest', 'bytes'], ['id', 'installationId', 'runId', 'releaseDigest', 'title', 'createdAt', 'digest', 'bytes'])
    const owner = installation(a.installationId); instanceScope(a.instanceId, owner.id); identifier(a.runId, 'run'); const run = runScope(a.runId, owner.id, a.instanceId)
    digest(a.releaseDigest); digest(a.digest); if (run) check(a.releaseDigest === run.releaseDigest, 'Artifact release disagrees with producing run')
    text(a.title, 'artifact title', 200); timestamp(a.createdAt); uint(a.bytes, 'artifact bytes', 1, APP_LIMITS.outputBytes); artifactBytes += a.bytes
  }
  check(artifactBytes <= APP_LIMITS.storeBytes, 'Artifact storage quota exceeded')
  let sequence = 0
  for (const e of state.events) {
    row(e, ['id', 'sequence', 'installationId', 'epoch', 'instanceId', 'runId', 'rootRunId', 'depth', 'name', 'payload', 'at'], ['id', 'sequence', 'installationId', 'epoch', 'name', 'payload', 'at'])
    const owner = installation(e.installationId); instanceScope(e.instanceId, owner.id); runScope(e.runId, owner.id, e.instanceId); runScope(e.rootRunId, owner.id, e.instanceId)
    uint(e.sequence, 'event sequence', sequence + 1, state.sequence); sequence = e.sequence; uint(e.epoch, 'event authority epoch', 1, owner.epoch)
    text(e.name, 'event name', 128); check(/^[A-Za-z][A-Za-z0-9_.-]*$/.test(e.name), 'Invalid event name'); json(e.payload, APP_LIMITS.outputBytes); timestamp(e.at)
    if (e.depth !== undefined) uint(e.depth, 'event chain depth', 0, APP_LEDGER_LIMITS.eventDepth)
    if ((e.depth ?? 0) > 0) identifier(e.rootRunId, 'run')
  }
}

function validateTransition(before: AppState, after: AppState): void {
  check(after.sequence >= before.sequence, 'Event sequence cannot move backwards')
  for (const revoked of before.revocations ?? []) check((after.revocations ?? []).some(item => canonicalAppJson(item) === canonicalAppJson(revoked)), 'Release revocations cannot be removed or changed')
  const triggers = new Map(before.triggers.map(t => [t.id, t])); const installations = new Map(before.installations.map(i => [i.id, i]))
  const instances = new Map(before.instances.map(i => [i.id, i]))
  for (const instance of after.instances) {
    const old = instances.get(instance.id)
    if (!old) continue
    check(instance.installationId === old.installationId && instance.configurationRevision >= old.configurationRevision, 'Instance identity/configuration revision changed illegally')
    if (canonicalAppJson(instance.configuration) !== canonicalAppJson(old.configuration)) check(instance.configurationRevision > old.configurationRevision, 'Configuration changed without a new revision')
  }
  for (const i of after.installations) { const old = installations.get(i.id); if (old) check(i.epoch >= old.epoch && i.appId === old.appId, 'Installation authority moved backwards or changed identity') }
  for (const t of after.triggers) {
    const old = triggers.get(t.id); if (!old) continue
    check(t.installationId === old.installationId && t.instanceId === old.instanceId && t.trigger === old.trigger && t.revision >= old.revision, 'Trigger identity/revision changed illegally')
    check((t.eventAfter ?? -1) >= (old.eventAfter ?? -1), 'Event cursor cannot move backwards')
    const dates = new Set(t.occurrences); check(old.occurrences.every(d => dates.has(d)), 'Prior occurrence claims cannot be discarded')
  }
}

function code(error: unknown): string | undefined { return (error as NodeJS.ErrnoException)?.code }
function same(a: BigIntStats, b: BigIntStats): boolean { return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.uid === b.uid && a.nlink === b.nlink && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs }
function regular(info: BigIntStats): void {
  if (!info.isFile() || info.nlink !== 1n || (info.mode & 0o077n) !== 0n || (typeof process.geteuid === 'function' && info.uid !== BigInt(process.geteuid()))) throw new AppContractError('CORRUPT_STATE', 'Ledger files must be host-private regular files without links')
}
async function readBounded(path: string, maximum: number): Promise<{ bytes: Buffer; stat: BigIntStats }> {
  const before = await fs.lstat(path, { bigint: true }); regular(before)
  if (before.size > BigInt(maximum)) throw new AppContractError('CORRUPT_STATE', 'Oversized ledger file')
  const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!same(before, await handle.stat({ bigint: true }))) throw new AppContractError('CORRUPT_STATE', 'Ledger changed while opening')
    const bytes = Buffer.alloc(Number(before.size) + 1)
    let offset = 0
    while (offset < bytes.length) { const read = await handle.read(bytes, offset, bytes.length - offset, offset); if (!read.bytesRead) break; offset += read.bytesRead }
    if (offset !== Number(before.size) || !same(before, await handle.stat({ bigint: true })) || !same(before, await fs.lstat(path, { bigint: true }))) throw new AppContractError('CORRUPT_STATE', 'Ledger changed while reading')
    return { bytes: bytes.subarray(0, offset), stat: before }
  } finally { await handle.close() }
}
function parseBytes(bytes: Buffer): unknown {
  try { return parseAppJson(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)) } catch { throw new AppContractError('CORRUPT_STATE', 'Invalid strict JSON ledger') }
}
type Owner = { pid: number; id: string }
function parseOwner(bytes: Buffer): Owner {
  const value = parseBytes(bytes)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppContractError('RUNTIME_IN_USE', 'Invalid owner record')
  const owner = value as Owner
  if (Object.keys(value).length !== 2 || !Number.isSafeInteger(owner.pid) || owner.pid < 1 || owner.pid > 2_147_483_647 || typeof owner.id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(owner.id)) throw new AppContractError('RUNTIME_IN_USE', 'Invalid owner token/PID')
  return owner
}
function alive(pid: number): boolean { try { process.kill(pid, 0); return true } catch (error) { return code(error) !== 'ESRCH' } }
function normalized(value: unknown): { value: AppState; bytes: string } {
  try {
    const bytes = canonicalAppJson(value)
    if (Buffer.byteLength(bytes) > APP_LEDGER_LIMITS.bytes) throw new AppContractError('LIMIT_EXCEEDED', 'App ledger storage limit reached')
    const clean = parseAppJson(bytes); assertState(clean)
    return { value: clean, bytes }
  } catch (error) {
    if (error instanceof AppContractError && ['CORRUPT_STATE', 'LIMIT_EXCEEDED'].includes(error.code)) throw error
    throw new AppContractError('CORRUPT_STATE', 'Ledger must contain bounded strict JSON data')
  }
}

/** Electron's profile singleton is the primary cross-process lock. This owner
 * record is additional fail-closed evidence, not a portable compare/unlink lock.
 * Once rename is attempted, failure poisons the runtime: disk may contain the
 * new ledger. Neither stale reads nor another write are safe until close/reopen. */
export class DurableAppState {
  private value: AppState = empty()
  private tail: Promise<void> = Promise.resolve()
  private closing = false
  private closed = false
  private closePromise?: Promise<void>
  private failure?: AppContractError
  private owner?: FileHandle
  private rootIdentity?: BigIntStats
  private readonly lockId = randomUUID()
  private constructor(readonly root: string) {}

  static async create(root: string): Promise<DurableAppState> {
    if (!constants.O_NOFOLLOW || !constants.O_DIRECTORY) throw new AppContractError('CAPABILITY_UNAVAILABLE', 'Platform lacks safe ledger filesystem support')
    const requested = resolve(root)
    await fs.mkdir(requested, { recursive: true, mode: 0o700 })
    const initial = await fs.lstat(requested, { bigint: true })
    if (!initial.isDirectory() || (initial.mode & 0o077n) !== 0n || (typeof process.geteuid === 'function' && initial.uid !== BigInt(process.geteuid()))) throw new AppContractError('INVALID_PATH', 'App ledger must be a private real host directory')
    const canonical = await fs.realpath(requested)
    const resolved = await fs.lstat(canonical, { bigint: true })
    if (initial.dev !== resolved.dev || initial.ino !== resolved.ino) throw new AppContractError('INVALID_PATH', 'Ledger directory changed')
    if (owners.has(canonical)) throw new AppContractError('RUNTIME_IN_USE', 'An app runtime already owns this directory')
    const store = new DurableAppState(canonical); owners.set(canonical, store.lockId); store.rootIdentity = resolved
    try {
      const path = join(canonical, 'owner.json')
      try {
        const previous = await readBounded(path, 4096); const owner = parseOwner(previous.bytes)
        if (alive(owner.pid)) throw new AppContractError('RUNTIME_IN_USE', 'App runtime owner is still alive')
        const checked = await readBounded(path, 4096)
        if (!same(previous.stat, checked.stat) || !previous.bytes.equals(checked.bytes) || alive(owner.pid) || !same(checked.stat, await fs.lstat(path, { bigint: true }))) throw new AppContractError('RUNTIME_IN_USE', 'Runtime ownership changed during stale recovery')
        // The profile singleton serializes this non-atomic compare/unlink pair.
        await fs.unlink(path)
      } catch (error) { if (code(error) !== 'ENOENT') throw error }
      store.owner = await fs.open(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      await store.owner.writeFile(canonicalAppJson({ pid: process.pid, id: store.lockId })); await store.owner.sync()
      await store.syncDirectory()
      try {
        const read = await readBounded(join(canonical, 'state.json'), APP_LEDGER_LIMITS.bytes)
        store.value = normalized(parseBytes(read.bytes)).value
      } catch (error) { if (code(error) !== 'ENOENT') throw error }
      await store.mutate(state => {
        for (const run of state.runs) if (['queued', 'running', 'cancelling'].includes(run.status)) {
          run.status = 'interrupted'; run.finishedAt = new Date().toISOString()
          run.error = { code: 'EFFECT_UNKNOWN', message: 'Runtime stopped before execution completion was recorded; not automatically retried' }
        }
      })
      return store
    } catch (error) { await store.close(); throw error }
  }

  health(): AppStateHealth {
    if (this.failure) return { status: 'poisoned', error: { code: 'EFFECT_UNKNOWN', message: this.failure.message } }
    return { status: this.closed || this.closing ? 'closed' : 'healthy' }
  }
  assertHealthy(): void {
    if (this.failure) throw this.failure
    if (this.closed || this.closing) throw new AppContractError('APP_DISABLED', 'Runtime is closed')
  }
  private poison(): AppContractError {
    this.failure ??= new AppContractError('EFFECT_UNKNOWN', 'App ledger persistence/ownership is uncertain; stop effects and reopen the runtime before continuing')
    return this.failure
  }
  private async assertOwner(): Promise<void> {
    try {
      const root = await fs.lstat(this.root, { bigint: true })
      if (!this.rootIdentity || !root.isDirectory() || root.dev !== this.rootIdentity.dev || root.ino !== this.rootIdentity.ino || root.uid !== this.rootIdentity.uid || (root.mode & 0o077n) !== 0n || !this.owner) throw new Error('Ledger directory ownership changed')
      const held = await this.owner.stat({ bigint: true })
      const current = await readBounded(join(this.root, 'owner.json'), 4096); const token = parseOwner(current.bytes)
      if (held.ino !== current.stat.ino || held.dev !== current.stat.dev || token.pid !== process.pid || token.id !== this.lockId) throw new Error('Ledger owner changed')
    } catch { throw this.poison() }
  }
  private async syncDirectory(): Promise<void> {
    const directory = await fs.open(this.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try { await directory.sync() } finally { await directory.close() }
  }
  read(): AppState { this.assertHealthy(); return structuredClone(this.value) }

  mutate<T>(change: (state: AppState) => T): Promise<T> {
    try { this.assertHealthy() } catch (error) { return Promise.reject(error) }
    const operation = this.tail.then(async () => {
      if (this.failure) throw this.failure
      if (this.closed) throw new AppContractError('APP_DISABLED', 'Runtime is closed')
      await this.assertOwner()
      const candidate = structuredClone(this.value)
      const returned = change(candidate)
      if (returned && typeof returned === 'object' && typeof (returned as { then?: unknown }).then === 'function') {
        void Promise.resolve(returned).catch(() => undefined)
        throw new AppContractError('INVALID_ARGUMENT', 'Ledger mutation callbacks must be synchronous')
      }
      const result = structuredClone(returned)
      const next = normalized(candidate)
      validateTransition(this.value, next.value)
      const temporary = join(this.root, `state-${randomUUID()}.tmp`)
      let renameAttempted = false
      try {
        const file = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
        try { await file.writeFile(next.bytes); await file.sync() } finally { await file.close() }
        await this.assertOwner()
        renameAttempted = true
        await fs.rename(temporary, join(this.root, 'state.json'))
        await this.syncDirectory()
        await this.assertOwner()
        this.value = next.value
        return result
      } catch (error) { if (renameAttempted) throw this.poison(); throw error }
      finally { await fs.rm(temporary, { force: true }).catch(() => { /* Orphan temps are never committed ledgers. */ }) }
    })
    this.tail = operation.then(() => undefined, () => undefined)
    return operation
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closing = true
    this.closePromise = (async () => {
      await this.tail
      try {
        if (this.owner) {
          const path = join(this.root, 'owner.json'); const held = await this.owner.stat({ bigint: true })
          const current = await readBounded(path, 4096); const token = parseOwner(current.bytes)
          if (held.dev === current.stat.dev && held.ino === current.stat.ino && token.id === this.lockId && token.pid === process.pid && same(current.stat, await fs.lstat(path, { bigint: true }))) await fs.unlink(path)
        }
      } catch { /* Never delete another generation or mask an original failure. */ }
      finally {
        await this.owner?.close().catch(() => undefined)
        this.owner = undefined; this.closed = true
        if (owners.get(this.root) === this.lockId) owners.delete(this.root)
      }
    })()
    return this.closePromise
  }
}
