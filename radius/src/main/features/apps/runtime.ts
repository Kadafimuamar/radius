import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  APP_API_VERSION, APP_GENERATION_POLICY, APP_LIMITS, AppContractError,
  type AppAction, type AppArtifact, type AppBundle, type AppCapturedContext,
  type AppCapability, type AppEvent, type AppInstallation, type AppInstance, type AppInvocation, type AppManifest, type AppPrincipal,
  type AppRun, type AppTriggerBinding, type AppTrustKeys, type AppWorkerExecutor, type JsonObject, type JsonValue,
} from '../../../shared/apps/contract'
import { APP_HOST_EVENTS, canonicalAppJson, validateAppValue } from '../../../shared/apps/manifest'
import { AppBundleStore, type AppBundleStoreLimits } from './bundle-store'
import { verifyAppRevocation } from './revocation'
import { DurableAppState, type AppState, type StoredAppArtifact } from './durable-state'
import { appDailyInstant, appLocalDate, appLocalTime, appPreviousDay, appTimeZone, dueAppTrigger, nextAppDate } from './schedule'

export interface AppGenerationStatus {
  available: boolean
  unavailable: string | null
  selectedAgent?: { id: string; label: string } | null
  agents?: { id: string; label: string }[]
}
export interface AppHostPorts {
  capabilityUnavailableReasons?: Partial<Record<AppCapability, string>>
  captureContext?(target: { tabId: string; windowId?: string }): Promise<AppCapturedContext>
  validateContext?(context: AppCapturedContext): Promise<boolean>
  splitTab?(context: AppCapturedContext, direction: string, signal: AbortSignal): Promise<JsonValue>
  createDraft?(context: AppCapturedContext, text: string, signal: AbortSignal): Promise<JsonValue>
  readActivity?(range: { since: string; until: string; fields: string[] }): Promise<JsonObject[]>
  /** Legacy/test hosts attest readiness here. Selection-aware hosts additionally
   * require generationStatus; the boolean alone never overrides that check. */
  agentAvailable?: boolean
  generationStatus?(configuration: JsonObject): Promise<AppGenerationStatus>
  generate?(input: { runId: string; appId: string; prompt: string; context: string; configuration?: JsonObject; scratchDirectory: string; authentication?: 'subscription'; usageBudget?: { maxTotalTokens: number; maxCostUsd?: number }; signal: AbortSignal }): Promise<{ html: string; title?: string }>
  openView?(input: { bundle: AppBundle; installation: AppInstallation; instance?: AppInstance; view: string }): Promise<JsonValue>
  openArtifact?(artifact: AppArtifact): Promise<JsonValue>
  artifactDeliveryReady?(): Promise<boolean>
  revokeViews?(installationId: string, instanceId?: string): void
  closeView?(viewId: string, principal: AppPrincipal): Promise<JsonValue>
}
export interface AppRuntimeOptions {
  root: string
  worker: AppWorkerExecutor
  host?: AppHostPorts
  trustKeys?: AppTrustKeys
  clock?: () => number
  deadlineMs?: number
  /** Trusted host test seam, never an app-controlled budget. */
  hostDrainMs?: number
  /** Trusted host/test-only lower snapshot ceilings, never dispatch arguments. */
  bundleStoreLimits?: Partial<AppBundleStoreLimits>
  /** Persistent profile registry check; private/deleted profiles fail closed. */
  isAvailable?: () => boolean
}
type ContextGrant = { owner: string; expires: number; target: AppCapturedContext }
type Subscription = { owner: AppPrincipal; installationId: string; instanceId?: string; epoch: number; after: number; expires: number; runId?: string }
const terminal = (status: AppRun['status']): boolean => !['queued', 'running', 'cancelling'].includes(status)
const hash = (value: unknown): string => createHash('sha256').update(canonicalAppJson(value)).digest('hex')
const id = (prefix: string): string => `${prefix}_${randomUUID()}`
const clone = <T>(value: T): T => structuredClone(value)
const json = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue
function fail(code: string, message: string): never { throw new AppContractError(code, message) }
function object(value: unknown, keys?: readonly string[], maxBytes: number = APP_LIMITS.inputBytes): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('INVALID_ARGUMENT', 'Expected an object')
  if (keys && Object.keys(value).some(key => !keys.includes(key))) return fail('INVALID_ARGUMENT', 'Unknown argument')
  if (Buffer.byteLength(canonicalAppJson(value)) > maxBytes) return fail('LIMIT_EXCEEDED', 'Input is too large')
  return value as JsonObject
}
function text(value: unknown, name: string, max = 512): string {
  if (typeof value !== 'string' || !value || value.length > max || /\p{Cc}/u.test(value)) return fail('INVALID_ARGUMENT', `Invalid ${name}`)
  return value
}
function admin(principal: AppPrincipal): void { if (principal.kind !== 'user') fail('PERMISSION_DENIED', 'Only a user-authorized Radius surface can administer apps') }
function invocation(value: JsonObject): AppInvocation {
  object(value, ['installationId', 'instanceId', 'action', 'input', 'contextHandle', 'idempotencyKey'])
  return { installationId: text(value.installationId, 'installation ID'), action: text(value.action, 'action ID'), input: object(value.input), idempotencyKey: text(value.idempotencyKey, 'idempotency key'),
    ...(value.instanceId !== undefined ? { instanceId: text(value.instanceId, 'instance ID') } : {}),
    ...(value.contextHandle !== undefined ? { contextHandle: text(value.contextHandle, 'context handle') } : {}) }
}
function errorOf(error: unknown): { code: string; message: string } {
  return { code: error instanceof AppContractError ? error.code : 'INTERNAL_ERROR', message: error instanceof AppContractError ? error.message.slice(0, 500) : 'App operation failed' }
}

/** Profile-owned host. App documents/workers never receive this object or administrative tokens. */
export class RadiusAppRuntime {
  readonly bundles: AppBundleStore
  private readonly host: AppHostPorts
  private readonly clock: () => number
  private readonly active = new Map<string, { abort: AbortController; task: Promise<void> }>()
  private readonly contexts = new Map<string, ContextGrant>()
  private readonly subscriptions = new Map<string, Subscription>()
  private readonly pendingHostCalls = new Map<string, Set<Promise<unknown>>>()
  private pumping = false
  private closed = false
  private ticking = false
  private timer?: ReturnType<typeof setInterval>
  private constructor(private readonly options: AppRuntimeOptions, private readonly state: DurableAppState) {
    this.bundles = new AppBundleStore(join(options.root, 'bundles'), { limits: options.bundleStoreLimits, assertRuntimeOwner: () => this.state.assertHealthy() })
    this.host = options.host ?? {}
    this.clock = options.clock ?? Date.now
  }
  static async create(options: AppRuntimeOptions): Promise<RadiusAppRuntime> {
    const state = await DurableAppState.create(join(options.root, 'ledger'))
    try {
      const runtime = new RadiusAppRuntime(options, state)
      await runtime.bundles.checkQuota()
      for (const installation of runtime.state.read().installations) if (!installation.removed) await runtime.bundles.get(installation.releaseDigest)
      return runtime
    } catch (error) { await state.close(); throw error }
  }
  start(): void {
    if (this.timer || this.closed) return
    this.timer = setInterval(() => { void this.tick().catch(() => {}) }, 15_000)
    this.timer.unref?.()
    void this.tick().catch(() => {})
  }
  private now(): string { return new Date(this.clock()).toISOString() }
  private installation(state: AppState, installationId: string): AppInstallation {
    return state.installations.find(item => item.id === installationId && !item.removed) ?? fail('NOT_FOUND', 'App installation not found')
  }
  private visible(principal: AppPrincipal, installation: AppInstallation, instanceId?: string): void {
    if (principal.kind === 'user') return
    if (principal.kind === 'agent') {
      if (!installation.allowAgentInvocation) fail('PERMISSION_DENIED', 'Agent invocation has not been approved for this installation')
      return
    }
    if (principal.installationId !== installation.id || principal.epoch !== installation.epoch || (principal.releaseDigest && principal.releaseDigest !== installation.releaseDigest) || (principal.instanceId && instanceId !== principal.instanceId)) fail('PERMISSION_DENIED', 'This principal cannot access the requested app resource')
    if (!installation.enabled) fail('APP_DISABLED', 'App is disabled')
  }
  private instance(state: AppState, installationId: string, instanceId?: string): AppInstance | undefined {
    if (!instanceId) return undefined
    return state.instances.find(item => item.id === instanceId && item.installationId === installationId) ?? fail('NOT_FOUND', 'App instance not found')
  }
  private grants(manifest: AppManifest, values: unknown): string[] {
    if (!Array.isArray(values) || values.length > 64 || values.some(value => typeof value !== 'string' || !Object.hasOwn(manifest.requires, value)) || new Set(values).size !== values.length) return fail('INVALID_ARGUMENT', 'Grants must name distinct declared requirement IDs')
    return [...values].sort()
  }
  private checkRequirements(installation: AppInstallation, action: AppAction): void {
    if (!installation.enabled) fail('APP_DISABLED', 'App is disabled')
    if (action.requires.some(requirement => !installation.grants.includes(requirement))) fail('PERMISSION_DENIED', 'The action requires permissions that have not been granted')
  }
  private assertReleaseAllowed(state: AppState, appId: string, digest: string): void {
    if (state.revocations?.some(r => `catalog:${r.publisherId}:${r.appId}` === appId && r.digest === digest)) fail('PERMISSION_DENIED', 'This release was revoked by its publisher')
  }
  private async available(bundle: AppBundle, action: AppAction, configuration: JsonObject = {}): Promise<string | null> {
    for (const name of action.requires) {
      const capability = bundle.manifest.requires[name].capability
      if ((capability === 'agent.run' && (!this.host.agentAvailable || !this.host.generate)) || (capability === 'tabs.read' && !this.host.captureContext) || (capability === 'tabs.layout' && !this.host.splitTab) || (capability === 'chat.draft' && !this.host.createDraft) || (capability === 'activity.read' && !this.host.readActivity) || (capability === 'artifacts.open' && !this.host.openArtifact)) return this.host.capabilityUnavailableReasons?.[capability] ?? `${capability} is unavailable on this host`
      if (capability === 'agent.run' && this.host.generationStatus) {
        const status = await this.host.generationStatus(configuration)
        if (!status.available) return status.unavailable ?? 'Selected agent is unavailable'
      }
    }
    return null
  }
  private async generationProfile(configuration: JsonObject = {}) {
    const available = this.host.agentAvailable === true && typeof this.host.generate === 'function'
    if (available && this.host.generationStatus) return { profile: 'restricted-generation' as const,
      ...await this.host.generationStatus(configuration), ...APP_GENERATION_POLICY,
      executionLimits: { timeoutMs: APP_LIMITS.deadlineMs, concurrentPerInstance: 1 } }
    return { profile: 'restricted-generation' as const, available, ...APP_GENERATION_POLICY,
      executionLimits: { timeoutMs: APP_LIMITS.deadlineMs, concurrentPerInstance: 1 },
      unavailable: available ? null : this.host.capabilityUnavailableReasons?.['agent.run'] ?? 'A restricted subscription-authenticated agent is unavailable' }
  }
  private emit(state: AppState, installationId: string, name: string, payload: JsonValue, instanceId?: string, runId?: string): void {
    const run = state.runs.find(r => r.id === runId)
    state.events.push({ id: id('event'), sequence: ++state.sequence, installationId, epoch: state.installations.find(i => i.id === installationId)?.epoch ?? 0, ...(instanceId ? { instanceId } : {}), ...(runId ? { runId, rootRunId: run?.eventRootRunId ?? runId, depth: run?.eventDepth ?? 0 } : {}), name, payload: clone(payload), at: this.now() })
    if (state.events.length > APP_LIMITS.events) state.events.splice(0, state.events.length - APP_LIMITS.events)
  }
  private runFor(principal: AppPrincipal, runId: string): AppRun {
    const state = this.state.read()
    const run = state.runs.find(item => item.id === runId) ?? fail('NOT_FOUND', 'Run not found')
    if (principal.kind !== 'user') this.visible(principal, this.installation(state, run.installationId), run.instanceId)
    if (principal.kind === 'agent' && run.callerId !== principal.id) fail('PERMISSION_DENIED', 'Agent may inspect only its own runs')
    return run
  }
  private runMetadata(run: AppRun): JsonObject {
    // Guest exception text may contain formerly authorized data. The public
    // metadata path never returns it, configuration, context or effect detail.
    return json({ id: run.id, installationId: run.installationId, ...(run.instanceId ? { instanceId: run.instanceId } : {}), action: run.action, status: run.status, createdAt: run.createdAt, deadline: run.deadline, ...(run.authentication ? { authentication: run.authentication } : {}), ...(run.usageBudget ? { usageBudget: run.usageBudget } : {}), ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}), ...(run.error ? { error: { code: run.error.code } } : {}), effects: run.effects.map(({ method, status, at }) => ({ method, status, at })) }) as JsonObject
  }
  private async runPayload(principal: AppPrincipal, run: AppRun): Promise<JsonValue> {
    if (principal.kind === 'user') return json(run)
    const installation = this.installation(this.state.read(), run.installationId)
    const [old, current] = await Promise.all([this.bundles.get(run.releaseDigest), this.bundles.get(installation.releaseDigest)])
    const live = this.installation(this.state.read(), run.installationId)
    this.visible(principal, live, run.instanceId)
    if (live.epoch !== installation.epoch) fail('PERMISSION_DENIED', 'Receipt authority changed while reading')
    const action = old.manifest.provides.actions[run.action]
    this.checkRequirements(installation, action)
    if (action.requires.some(name => !Object.hasOwn(current.manifest.requires, name) || canonicalAppJson(old.manifest.requires[name]) !== canonicalAppJson(current.manifest.requires[name]))) fail('PERMISSION_DENIED', 'The receipt contains data outside current permissions')
    return { ...this.runMetadata(run), ...(run.result !== undefined ? { result: run.result } : {}) }
  }

  async dispatch(principal: AppPrincipal, operation: string, rawInput: unknown = {}): Promise<JsonValue> {
    if (this.closed || this.options.isAvailable?.() === false) fail('APP_DISABLED', 'App runtime or profile is unavailable')
    // Catalog releases are fetched by the trusted host and independently bounded
    // by bundle validation; ordinary action/transport inputs keep the smaller cap.
    const releaseBytes = Math.ceil(APP_LIMITS.bundleBytes * 4 / 3) + 1024 * 1024
    const input = object(rawInput, undefined, operation === 'apps.install' || operation === 'apps.update' ? releaseBytes : APP_LIMITS.inputBytes)
    switch (operation) {
      case 'apps.list': {
        object(input, [])
        if (principal.kind === 'view' || principal.kind === 'trigger') this.visible(principal, this.installation(this.state.read(), text(principal.installationId, 'installation ID')), principal.instanceId)
        const list = this.state.read().installations.filter(i => !i.removed && (principal.kind === 'user' || (principal.kind === 'agent' && i.allowAgentInvocation) || i.id === principal.installationId))
        return json(await Promise.all(list.map(async installation => ({ ...installation, name: (await this.bundles.get(installation.releaseDigest)).manifest.name }))))
      }
      case 'apps.describe': {
        object(input, ['installationId', 'instanceId'])
        const installation = this.installation(this.state.read(), text(input.installationId, 'installation ID'))
        this.visible(principal, installation, typeof input.instanceId === 'string' ? input.instanceId : principal.instanceId)
        const bundle = await this.bundles.get(installation.releaseDigest)
        const instance = this.instance(this.state.read(), installation.id, typeof input.instanceId === 'string' ? input.instanceId : principal.instanceId)
        const generation = await this.generationProfile(instance?.configuration)
        const actions = await Promise.all(Object.entries(bundle.manifest.provides.actions).map(async ([name, action]) => [name, { ...action,
          unavailable: !installation.enabled ? 'App is disabled' : action.requires.some(r => !installation.grants.includes(r)) ? 'Required permissions are missing' : await this.available(bundle, action, instance?.configuration) }]))
        return json({ apiVersion: APP_API_VERSION, installation, manifest: bundle.manifest, limits: APP_LIMITS, generation, executionProfiles: ['quickjs-worker', ...(generation.available ? ['restricted-generation'] : [])], actions: Object.fromEntries(actions) })
      }
      case 'apps.install': {
        admin(principal); object(input, ['path', 'grants', 'allowAgentInvocation', 'release', 'expectedDigest'], releaseBytes)
        if (!!input.path === !!input.release) fail('INVALID_ARGUMENT', 'Specify a local path or signed release')
        const bundle = input.path ? await this.bundles.stageLocal(text(input.path, 'bundle path', 4096)) : await this.bundles.stageCatalog(input.release, this.options.trustKeys ?? {})
        if (input.expectedDigest !== undefined && input.expectedDigest !== bundle.digest) fail('STALE_RELEASE', 'Bundle changed after permission review')
        const grants = this.grants(bundle.manifest, input.grants ?? [])
        const appId = bundle.source.kind === 'local' ? `local:${bundle.manifest.id}` : `catalog:${bundle.source.publisherId}:${bundle.manifest.id}`
        return json(await this.state.mutate(state => {
          if (state.installations.filter(i => !i.removed).length >= APP_LIMITS.installations || state.installations.length >= APP_LIMITS.installations) fail('LIMIT_EXCEEDED', 'Installation limit reached')
          if (state.installations.some(i => !i.removed && i.appId === appId)) fail('CONFLICT', 'App is already installed; use an explicit update')
          this.assertReleaseAllowed(state, appId, bundle.digest)
          const installation: AppInstallation = { id: id('install'), appId, releaseDigest: bundle.digest, enabled: true, grants, epoch: 1, allowAgentInvocation: input.allowAgentInvocation === true, createdAt: this.now() }
          state.installations.push(installation)
          return installation
        }))
      }
      case 'apps.enable': case 'apps.disable': case 'apps.remove': case 'apps.grants': case 'apps.update':
        return this.administer(principal, operation, input)
      case 'apps.revocations': admin(principal); object(input, []); return json(this.state.read().revocations ?? [])
      case 'apps.applyRevocation': {
        admin(principal); object(input, ['revocation'])
        const revoked = verifyAppRevocation(input.revocation, this.options.trustKeys ?? {})
        const affected = await this.state.mutate(state => {
          state.revocations ??= []
          if (!state.revocations.some(r => r.publisherId === revoked.publisherId && r.appId === revoked.appId && r.digest === revoked.digest)) {
            if (state.revocations.length >= 2048) fail('LIMIT_EXCEEDED', 'Revocation ledger is full')
            state.revocations.push(revoked)
          }
          const affected: string[] = []
          for (const installation of state.installations) if (!installation.removed && installation.appId === `catalog:${revoked.publisherId}:${revoked.appId}` && installation.releaseDigest === revoked.digest && installation.enabled) {
            installation.enabled = false; installation.epoch++; affected.push(installation.id)
            for (const binding of state.triggers) if (binding.installationId === installation.id) binding.enabled = false
          }
          return affected
        })
        for (const installationId of affected) this.host.revokeViews?.(installationId)
        await this.cancelMatching(run => affected.includes(run.installationId))
        return { revoked: true, affected }
      }
      case 'instances.create': {
        admin(principal); object(input, ['installationId', 'configuration'])
        const installation = this.installation(this.state.read(), text(input.installationId, 'installation ID'))
        if (!installation.enabled) fail('APP_DISABLED', 'App is disabled')
        const bundle = await this.bundles.get(installation.releaseDigest)
        const configuration = object(input.configuration ?? {})
        validateAppValue(bundle.manifest.configurationSchema, configuration)
        if (bundle.manifest.instances.mode === 'none') fail('INVALID_ARGUMENT', 'This app does not have instances')
        return json(await this.state.mutate(state => {
          const live = this.installation(state, installation.id)
          if (live.epoch !== installation.epoch) fail('STALE_RELEASE', 'Installation changed')
          if (state.instances.length >= APP_LIMITS.instances) fail('LIMIT_EXCEEDED', 'Instance limit reached')
          if (bundle.manifest.instances.mode === 'single' && state.instances.some(i => i.installationId === live.id)) fail('CONFLICT', 'This app already has its single instance')
          const instance: AppInstance = { id: id('instance'), installationId: live.id, configuration: clone(configuration), configurationRevision: 1, stateSchemaVersion: bundle.manifest.instances.stateSchemaVersion, state: null, revision: 0, createdAt: this.now() }
          state.instances.push(instance)
          return instance
        }))
      }
      case 'instances.configure': {
        admin(principal); object(input, ['installationId', 'instanceId', 'expectedConfigurationRevision', 'configuration'])
        const installationId = text(input.installationId, 'installation ID')
        const instanceId = text(input.instanceId, 'instance ID')
        const installation = this.installation(this.state.read(), installationId)
        if (!installation.enabled) fail('APP_DISABLED', 'App is disabled')
        if (!Number.isSafeInteger(input.expectedConfigurationRevision) || Number(input.expectedConfigurationRevision) < 1) fail('INVALID_ARGUMENT', 'Expected configuration revision is required')
        const configuration = object(input.configuration)
        const bundle = await this.bundles.get(installation.releaseDigest)
        validateAppValue(bundle.manifest.configurationSchema, configuration)
        return json(await this.state.mutate(state => {
          const live = this.installation(state, installationId)
          if (!live.enabled || live.epoch !== installation.epoch) fail('STALE_RELEASE', 'Installation changed during configuration review')
          const instance = this.instance(state, installationId, instanceId) ?? fail('NOT_FOUND', 'Instance not found')
          if (instance.configurationRevision !== input.expectedConfigurationRevision) fail('REVISION_CONFLICT', 'Configuration changed; read before retrying')
          if (canonicalAppJson(instance.configuration) !== canonicalAppJson(configuration)) {
            if (instance.configurationRevision >= Number.MAX_SAFE_INTEGER) fail('LIMIT_EXCEEDED', 'Configuration revision limit reached')
            instance.configuration = clone(configuration); instance.configurationRevision++
            // Already admitted runs retain their snapshot. Future background work
            // requires a fresh user decision for the changed input/configuration.
            for (const binding of state.triggers) if (binding.installationId === installationId && binding.instanceId === instanceId) {
              if (binding.revision >= Number.MAX_SAFE_INTEGER) fail('LIMIT_EXCEEDED', 'Trigger revision limit reached')
              binding.enabled = false; binding.revision++
            }
          }
          const { state: _state, ...metadata } = instance
          return metadata
        }))
      }
      case 'instances.list': {
        object(input, ['installationId'])
        const installation = this.installation(this.state.read(), text(input.installationId, 'installation ID'))
        this.visible(principal, installation, principal.instanceId)
        return json(this.state.read().instances.filter(i => i.installationId === installation.id && (!principal.instanceId || principal.instanceId === i.id)).map(({ state: _state, ...metadata }) => metadata))
      }
      case 'instances.get': {
        object(input, ['installationId', 'instanceId'])
        const installation = this.installation(this.state.read(), text(input.installationId, 'installation ID'))
        const instanceId = text(input.instanceId, 'instance ID')
        this.visible(principal, installation, instanceId)
        const instance = this.instance(this.state.read(), installation.id, instanceId)
        if (!instance) fail('NOT_FOUND', 'Instance not found')
        const { state: _state, ...metadata } = instance
        return json(metadata)
      }
      case 'instances.destroy': {
        admin(principal); object(input, ['instanceId'])
        const instanceId = text(input.instanceId, 'instance ID')
        const instance = this.state.read().instances.find(i => i.id === instanceId) ?? fail('NOT_FOUND', 'Instance not found')
        await this.state.mutate(state => {
          state.instances = state.instances.filter(i => i.id !== instanceId)
          state.triggers = state.triggers.filter(t => t.instanceId !== instanceId)
        })
        this.host.revokeViews?.(instance.installationId, instanceId)
        await this.cancelMatching(run => run.instanceId === instanceId)
        return { removed: true }
      }
      case 'contexts.create': {
        if (principal.kind !== 'user' && principal.kind !== 'agent') fail('PERMISSION_DENIED', 'A host surface must choose the browser target')
        object(input, ['tabId', 'windowId'])
        if (!this.host.captureContext) fail('CAPABILITY_UNAVAILABLE', 'Browser context capture is unavailable')
        const target = await this.host.captureContext({ tabId: text(input.tabId, 'tab ID'), ...(input.windowId ? { windowId: text(input.windowId, 'window ID') } : {}) })
        for (const [key, grant] of this.contexts) if (grant.expires <= this.clock()) this.contexts.delete(key)
        if (this.contexts.size >= 256) fail('LIMIT_EXCEEDED', 'Too many live context handles')
        const handle = id('context')
        this.contexts.set(handle, { owner: principal.id, target, expires: this.clock() + APP_LIMITS.contextTtlMs })
        return { contextHandle: handle, expiresAt: new Date(this.clock() + APP_LIMITS.contextTtlMs).toISOString() }
      }
      case 'apps.invoke': return this.runPayload(principal, await this.invoke(principal, invocation(input)))
      case 'runs.get': object(input, ['runId']); return this.runPayload(principal, this.runFor(principal, text(input.runId, 'run ID')))
      case 'runs.list': {
        object(input, ['installationId', 'instanceId'])
        const installationId = text(input.installationId, 'installation ID')
        const instanceId = typeof input.instanceId === 'string' ? input.instanceId : principal.instanceId
        this.visible(principal, this.installation(this.state.read(), installationId), instanceId)
        return json(this.state.read().runs.filter(r => r.installationId === installationId && (!instanceId || r.instanceId === instanceId) && (principal.kind !== 'agent' || r.callerId === principal.id)).map(r => this.runMetadata(r)))
      }
      case 'runs.cancel': {
        object(input, ['runId'])
        const run = this.runFor(principal, text(input.runId, 'run ID'))
        await this.cancelMatching(r => r.id === run.id)
        return this.runMetadata(this.runFor(principal, run.id))
      }
      case 'views.open': {
        object(input, ['installationId', 'instanceId', 'view'])
        const installation = this.installation(this.state.read(), text(input.installationId, 'installation ID'))
        const instanceId = typeof input.instanceId === 'string' ? input.instanceId : undefined
        this.visible(principal, installation, instanceId)
        if (!installation.enabled) fail('APP_DISABLED', 'App is disabled')
        if (principal.kind === 'trigger') fail('PERMISSION_DENIED', 'A trigger cannot open arbitrary app views')
        const bundle = await this.bundles.get(installation.releaseDigest)
        const view = text(input.view ?? 'main', 'view ID')
        if (!Object.hasOwn(bundle.manifest.provides.views, view)) fail('NOT_FOUND', 'App view not found')
        const instance = this.instance(this.state.read(), installation.id, instanceId)
        if (bundle.manifest.instances.mode !== 'none' && !instance) fail('INVALID_ARGUMENT', 'An instance is required')
        if (!this.host.openView) fail('CAPABILITY_UNAVAILABLE', 'App views are unavailable')
        const latest = this.installation(this.state.read(), installation.id)
        this.visible(principal, latest, instanceId)
        if (latest.epoch !== installation.epoch || !latest.enabled || this.options.isAvailable?.() === false) fail('PERMISSION_DENIED', 'View authority changed while opening')
        this.instance(this.state.read(), installation.id, instanceId)
        return this.host.openView({ bundle, installation, instance, view })
      }
      case 'views.close': {
        object(input, ['viewId'])
        if (!this.host.closeView) fail('CAPABILITY_UNAVAILABLE', 'View closing is unavailable')
        return this.host.closeView(text(input.viewId, 'view ID'), principal)
      }
      case 'artifacts.list': {
        object(input, ['installationId', 'instanceId'])
        const installationId = text(input.installationId, 'installation ID')
        const instanceId = typeof input.instanceId === 'string' ? input.instanceId : principal.instanceId
        if (principal.kind !== 'user') {
          const installation = this.installation(this.state.read(), installationId)
          this.visible(principal, installation, instanceId)
          const bundle = await this.bundles.get(installation.releaseDigest)
          if (!installation.grants.some(g => bundle.manifest.requires[g]?.capability === 'artifacts.read')) fail('PERMISSION_DENIED', 'Artifact metadata access has not been approved')
        }
        return json(this.state.read().artifacts.filter(a => a.installationId === installationId && (!instanceId || a.instanceId === instanceId)).map(({ digest: _digest, bytes: _bytes, ...metadata }) => metadata))
      }
      case 'artifacts.open': {
        object(input, ['artifactId'])
        const { artifact, epoch } = await this.artifactFor(principal, text(input.artifactId, 'artifact ID'))
        if (!this.host.openArtifact) fail('CAPABILITY_UNAVAILABLE', 'Artifact views are unavailable')
        if (epoch !== undefined && this.installation(this.state.read(), artifact.installationId).epoch !== epoch) fail('PERMISSION_DENIED', 'Artifact authority changed while reading')
        if (this.options.isAvailable?.() === false) fail('APP_DISABLED', 'Owning profile is unavailable')
        return this.host.openArtifact(artifact)
      }
      case 'triggers.list': {
        object(input, ['installationId'])
        const installationId = text(input.installationId, 'installation ID')
        this.visible(principal, this.installation(this.state.read(), installationId), principal.instanceId)
        return json(this.state.read().triggers.filter(t => t.installationId === installationId && (!principal.instanceId || principal.instanceId === t.instanceId)))
      }
      case 'triggers.configure': return json(await this.configureTrigger(principal, input))
      case 'triggers.preview': {
        object(input, ['timeZone', 'localTime', 'installationId', 'instanceId', 'trigger', 'input', 'expectedConfigurationRevision'])
        if (input.expectedConfigurationRevision !== undefined && (input.installationId === undefined || input.instanceId === undefined || !Number.isSafeInteger(input.expectedConfigurationRevision) || Number(input.expectedConfigurationRevision) < 1)) fail('INVALID_ARGUMENT', 'Expected configuration revision requires an instance')
        const timeZone = appTimeZone(input.timeZone); const localTime = appLocalTime(input.localTime)
        let date = appLocalDate(this.clock(), timeZone)
        if (input.installationId !== undefined) {
          const installation = this.installation(this.state.read(), text(input.installationId, 'installation ID'))
          const instanceId = typeof input.instanceId === 'string' ? input.instanceId : undefined
          this.visible(principal, installation, instanceId)
          if (input.expectedConfigurationRevision !== undefined && this.instance(this.state.read(), installation.id, instanceId)?.configurationRevision !== input.expectedConfigurationRevision) fail('REVISION_CONFLICT', 'Configuration changed after schedule review')
          const binding = this.state.read().triggers.find(t => t.installationId === installation.id && t.instanceId === instanceId && t.trigger === input.trigger)
          if (binding && (binding.timeZone !== timeZone || binding.localTime !== localTime || (input.input !== undefined && hash(binding.input) !== hash(object(input.input))))) date = nextAppDate(date)
          if (binding?.effectiveDate && binding.effectiveDate > date) date = binding.effectiveDate
          while (binding?.occurrences.includes(date)) date = nextAppDate(date)
        }
        const instant = appDailyInstant(date, localTime, timeZone)
        return { date, scheduledAt: new Date(instant).toISOString(), timeZone, localTime, catchUpToday: instant <= this.clock() }
      }
      case 'events.list': return this.listEvents(principal, input)
      case 'events.subscribe': case 'runs.subscribe': {
        object(input, ['installationId', 'instanceId', 'after', 'runId'])
        for (const [key, sub] of this.subscriptions) if (sub.expires <= this.clock()) this.subscriptions.delete(key)
        if (this.subscriptions.size >= APP_LIMITS.subscriptions) fail('LIMIT_EXCEEDED', 'Subscription limit reached')
        const run = operation === 'runs.subscribe' ? this.runFor(principal, text(input.runId, 'run ID')) : undefined
        const installationId = run?.installationId ?? text(input.installationId, 'installation ID')
        const instanceId = run?.instanceId ?? (typeof input.instanceId === 'string' ? input.instanceId : principal.instanceId)
        const installation = this.installation(this.state.read(), installationId)
        this.visible(principal, installation, instanceId)
        const subscriptionId = id('subscription')
        this.subscriptions.set(subscriptionId, { owner: clone(principal), installationId, instanceId, epoch: installation.epoch, after: typeof input.after === 'number' ? input.after : 0, expires: this.clock() + 60_000, runId: run?.id })
        return { subscriptionId, expiresAt: new Date(this.clock() + 60_000).toISOString() }
      }
      case 'events.poll': case 'events.unsubscribe': {
        object(input, ['subscriptionId'])
        const subscriptionId = text(input.subscriptionId, 'subscription ID')
        const sub = this.subscriptions.get(subscriptionId)
        if (!sub || sub.owner.id !== principal.id || sub.expires <= this.clock()) fail('NOT_FOUND', 'Subscription expired or not owned')
        if (operation === 'events.unsubscribe') { this.subscriptions.delete(subscriptionId); return { removed: true } }
        const installation = this.installation(this.state.read(), sub.installationId)
        if (installation.epoch !== sub.epoch) { this.subscriptions.delete(subscriptionId); fail('PERMISSION_DENIED', 'Subscription authority was revoked') }
        const result = await this.listEvents(principal, { installationId: sub.installationId, ...(sub.instanceId ? { instanceId: sub.instanceId } : {}), after: sub.after, ...(sub.runId ? { runId: sub.runId } : {}) }) as JsonObject
        sub.after = result.sequence as number; sub.expires = this.clock() + 60_000
        return result
      }
      default: return fail('NOT_FOUND', 'Unknown Radius Apps operation')
    }
  }

  private async listEvents(principal: AppPrincipal, input: JsonObject): Promise<JsonValue> {
    object(input, ['installationId', 'instanceId', 'after', 'runId'])
    const installationId = text(input.installationId, 'installation ID')
    const instanceId = typeof input.instanceId === 'string' ? input.instanceId : principal.instanceId
    const state = this.state.read()
    const installation = this.installation(state, installationId)
    this.visible(principal, installation, instanceId)
    const after = input.after ?? 0
    if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0 || after > state.sequence) fail('INVALID_ARGUMENT', 'Invalid event cursor')
    const allowedRunIds = new Set(state.runs.filter(r => r.callerId === principal.id).map(r => r.id))
    const bundle = await this.bundles.get(installation.releaseDigest)
    const allowedHostEvents = new Set(installation.grants.flatMap(g => bundle.manifest.requires[g]?.capability === 'events.subscribe' ? bundle.manifest.requires[g].scope.events as string[] : []))
    // Recheck after loading metadata: a grant change may have invalidated this page.
    this.visible(principal, this.installation(this.state.read(), installationId), instanceId)
    if (this.installation(this.state.read(), installationId).epoch !== installation.epoch) fail('PERMISSION_DENIED', 'Event authority changed')
    return json({ sequence: state.sequence, gap: after > 0 && after < (state.events[0]?.sequence ?? state.sequence + 1) - 1, events: state.events.filter(e => e.sequence > after && e.installationId === installationId && e.epoch === installation.epoch && (!instanceId || instanceId === e.instanceId) && (!input.runId || e.runId === input.runId) && (principal.kind !== 'agent' || (e.runId && allowedRunIds.has(e.runId))) && (principal.kind === 'user' || !APP_HOST_EVENTS.includes(e.name as typeof APP_HOST_EVENTS[number]) || allowedHostEvents.has(e.name))) })
  }

  private async administer(principal: AppPrincipal, operation: string, input: JsonObject): Promise<JsonValue> {
    admin(principal)
    object(input, ['installationId', 'grants', 'allowAgentInvocation', 'path', 'release', 'expectedEpoch', 'expectedReleaseDigest', 'expectedDigest'], Math.ceil(APP_LIMITS.bundleBytes * 4 / 3) + 1024 * 1024)
    const installation = this.installation(this.state.read(), text(input.installationId, 'installation ID'))
    if ((input.expectedEpoch !== undefined && input.expectedEpoch !== installation.epoch) || (input.expectedReleaseDigest !== undefined && input.expectedReleaseDigest !== installation.releaseDigest)) fail('STALE_RELEASE', 'Installation changed after review')
    const oldBundle = await this.bundles.get(installation.releaseDigest)
    let bundle = oldBundle
    if (operation === 'apps.update') {
      if (this.hasPendingHostWork(installation.id)) fail('RUN_CONFLICT', 'Unconfirmed host work must settle before an update')
      if (!!input.path === !!input.release) fail('INVALID_ARGUMENT', 'Specify a local path or signed release')
      bundle = input.path ? await this.bundles.stageLocal(text(input.path, 'bundle path', 4096)) : await this.bundles.stageCatalog(input.release, this.options.trustKeys ?? {})
      if (input.expectedDigest !== undefined && input.expectedDigest !== bundle.digest) fail('STALE_RELEASE', 'Update changed after permission review')
      if (bundle.manifest.id !== oldBundle.manifest.id || canonicalAppJson(bundle.source) !== canonicalAppJson(oldBundle.source)) fail('PERMISSION_DENIED', 'An update cannot silently change app identity or publisher provenance')
      if (bundle.source.kind === 'catalog' && bundle.manifest.version === oldBundle.manifest.version && bundle.digest !== oldBundle.digest) fail('PERMISSION_DENIED', 'A published version cannot be replaced with different bytes')
      if (this.state.read().runs.some(r => r.installationId === installation.id && !terminal(r.status))) fail('RUN_CONFLICT', 'Finish or cancel active runs before activating an update')
      if (this.state.read().instances.some(i => i.installationId === installation.id && i.stateSchemaVersion !== bundle.manifest.instances.stateSchemaVersion)) fail('INCOMPATIBLE_STATE', 'Existing instances require an explicit state migration')
      if (bundle.manifest.instances.mode !== oldBundle.manifest.instances.mode) fail('INCOMPATIBLE_STATE', 'An update cannot change the instance mode')
    }
    const grants = input.grants !== undefined ? this.grants(bundle.manifest, input.grants) : operation === 'apps.update' ? installation.grants.filter(name => Object.hasOwn(bundle.manifest.requires, name) && canonicalAppJson(bundle.manifest.requires[name]) === canonicalAppJson(oldBundle.manifest.requires[name])) : installation.grants
    const result = await this.state.mutate(state => {
      const live = this.installation(state, installation.id)
      if (live.epoch !== installation.epoch) fail('STALE_RELEASE', 'Installation changed; review the current version')
      if (operation === 'apps.update' && state.runs.some(r => r.installationId === live.id && !terminal(r.status))) fail('RUN_CONFLICT', 'An action was admitted while the update was staging')
      if (operation === 'apps.update' && this.hasPendingHostWork(live.id)) fail('RUN_CONFLICT', 'Unconfirmed host work prevents activation')
      if (operation === 'apps.enable' || operation === 'apps.update') this.assertReleaseAllowed(state, live.appId, bundle.digest)
      if (operation === 'apps.enable') live.enabled = true
      if (operation === 'apps.disable' || operation === 'apps.remove') live.enabled = false
      if (operation === 'apps.remove') { live.removed = true; live.grants = []; state.triggers = state.triggers.filter(t => t.installationId !== live.id) }
      else { live.grants = grants; live.releaseDigest = bundle.digest }
      if (typeof input.allowAgentInvocation === 'boolean') live.allowAgentInvocation = input.allowAgentInvocation
      live.epoch++
      for (const trigger of state.triggers) if (trigger.installationId === live.id) trigger.enabled = false
      return live
    })
    this.host.revokeViews?.(installation.id)
    await this.cancelMatching(run => run.installationId === installation.id)
    return json(result)
  }

  async invoke(principal: AppPrincipal, request: AppInvocation, trigger?: { bindingId: string; revision: number; occurrence: string; instant: number; event?: AppEvent }): Promise<AppRun> {
    object(request, ['installationId', 'instanceId', 'action', 'input', 'contextHandle', 'idempotencyKey'])
    const installationId = text(request.installationId, 'installation ID')
    const actionId = text(request.action, 'action ID', 120)
    const key = text(request.idempotencyKey, 'idempotency key', 200)
    const input = object(request.input)
    const snapshot = this.state.read()
    const installation = this.installation(snapshot, installationId)
    if (this.hasPendingHostWork(installationId, true)) fail('RUN_CONFLICT', 'Earlier host work has an unconfirmed outcome')
    this.visible(principal, installation, request.instanceId)
    const fingerprint = hash({ action: actionId, input, instanceId: request.instanceId ?? null, contextHandle: request.contextHandle ?? null })
    const previous = snapshot.runs.find(r => r.installationId === installationId && r.callerId === principal.id && r.idempotencyKey === key && Date.parse(r.createdAt) > this.clock() - APP_LIMITS.idempotencyMs)
    if (previous) {
      if (previous.fingerprint !== fingerprint) fail('IDEMPOTENCY_CONFLICT', 'Key was already used with different inputs')
      // Recheck grants before returning a retained payload after revocation.
      const old = await this.bundles.get(previous.releaseDigest)
      this.checkRequirements(installation, old.manifest.provides.actions[previous.action])
      return previous
    }
    const bundle = await this.bundles.get(installation.releaseDigest)
    const action = bundle.manifest.provides.actions[actionId]
    if (!action) fail('NOT_FOUND', 'Action not found')
    this.checkRequirements(installation, action)
    const instance = this.instance(snapshot, installationId, request.instanceId)
    const unavailable = await this.available(bundle, action, instance?.configuration)
    if (unavailable) fail('CAPABILITY_UNAVAILABLE', unavailable)
    validateAppValue(action.inputSchema, input)
    if (bundle.manifest.instances.mode !== 'none' && !instance) fail('INVALID_ARGUMENT', 'An app instance is required')
    if (bundle.manifest.instances.mode === 'none' && instance) fail('INVALID_ARGUMENT', 'A stateless app cannot target an instance')
    const grant = request.contextHandle ? this.contexts.get(request.contextHandle) : undefined
    if (request.contextHandle && (!grant || grant.owner !== principal.id || grant.expires <= this.clock())) fail('TARGET_EXPIRED', 'Context handle is expired or belongs to another caller')
    if (action.contexts.includes('tab') && !grant) fail('USER_ACTION_REQUIRED', 'Choose an explicit browser target for this action')
    const now = this.now()
    const run: AppRun = {
      id: id('run'), installationId, ...(instance ? { instanceId: instance.id } : {}), action: actionId, input: clone(input),
      callerId: principal.id, callerKind: principal.kind, idempotencyKey: key, fingerprint, releaseDigest: installation.releaseDigest, epoch: installation.epoch,
      configuration: clone(instance?.configuration ?? {}), configurationRevision: instance?.configurationRevision ?? 0,
      ...(grant ? { context: clone(grant.target) } : {}), status: 'queued', createdAt: now,
      deadline: new Date(Date.parse(now) + Math.max(1, Math.min(this.options.deadlineMs ?? APP_LIMITS.deadlineMs, APP_LIMITS.deadlineMs))).toISOString(),
      logicalTime: trigger ? new Date(trigger.instant).toISOString() : now, effects: [],
      ...(action.implementation.kind === 'agent' ? { ...APP_GENERATION_POLICY } : {}),
      ...(trigger?.event ? { eventRootRunId: trigger.event.rootRunId ?? trigger.event.runId, eventDepth: (trigger.event.depth ?? 0) + 1 } : {}),
    }
    const accepted = await this.state.mutate(state => {
      const live = this.installation(state, installationId)
      if (live.epoch !== installation.epoch) fail('STALE_RELEASE', 'Installation changed before admission')
      this.checkRequirements(live, action)
      const duplicate = state.runs.find(r => r.installationId === installationId && r.callerId === principal.id && r.idempotencyKey === key && Date.parse(r.createdAt) > this.clock() - APP_LIMITS.idempotencyMs)
      if (duplicate) { if (duplicate.fingerprint !== fingerprint) fail('IDEMPOTENCY_CONFLICT', 'Conflicting idempotency key'); return duplicate }
      if (action.implementation.kind === 'agent' && state.runs.some(r => r.installationId === installationId &&
        r.instanceId === instance?.id && !terminal(r.status))) fail('RUN_CONFLICT', 'An agent run for this app instance is already queued or active')
      if (instance && this.instance(state, installationId, instance.id)?.configurationRevision !== instance.configurationRevision) fail('REVISION_CONFLICT', 'Instance configuration changed before admission')
      if (state.runs.filter(r => !terminal(r.status)).length >= APP_LIMITS.queued) fail('LIMIT_EXCEEDED', 'App run queue is full')
      state.runs = state.runs.filter(r => !terminal(r.status) || Date.parse(r.createdAt) > this.clock() - APP_LIMITS.idempotencyMs)
      if (state.runs.length >= APP_LIMITS.runs) fail('LIMIT_EXCEEDED', 'Run receipt capacity reached')
      if (trigger) {
        const binding = state.triggers.find(t => t.id === trigger.bindingId)
        if (!binding || !binding.enabled || binding.revision !== trigger.revision || binding.occurrences.includes(trigger.occurrence)) fail('STALE_TRIGGER', 'Trigger changed or occurrence was already claimed')
        if (trigger.event) {
          if (trigger.event.sequence <= (binding.eventAfter ?? 0)) fail('STALE_TRIGGER', 'Event was already consumed')
          if ((run.eventDepth ?? 0) > 4 || state.runs.filter(r => r.eventRootRunId === run.eventRootRunId).length >= 16) fail('LIMIT_EXCEEDED', 'Event chain/fan-out limit reached')
          binding.eventAfter = trigger.event.sequence
        } else {
          if (binding.occurrences.length >= 4096) fail('LIMIT_EXCEEDED', 'Trigger occurrence ledger is full')
          binding.occurrences.push(trigger.occurrence)
        }
        run.trigger = { bindingId: binding.id, revision: binding.revision, occurrence: trigger.occurrence, delivery: binding.delivery }
      }
      state.runs.push(run)
      this.emit(state, installationId, 'run.queued', { runId: run.id }, instance?.id, run.id)
      return run
    })
    void this.pump().catch(() => {})
    return accepted
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.closed) return
    this.pumping = true
    try {
      while (this.active.size < APP_LIMITS.concurrent && !this.closed) {
        const state = this.state.read()
        const activeRuns = state.runs.filter(r => this.active.has(r.id))
        const next = state.runs.find(r => r.status === 'queued' && !this.active.has(r.id) && !activeRuns.some(a => (a.instanceId ?? a.installationId) === (r.instanceId ?? r.installationId)))
        if (!next) break
        const abort = new AbortController()
        // Reserve before execution can yield or a sibling completion pumps again.
        const entry = { abort, task: Promise.resolve() }
        this.active.set(next.id, entry)
        entry.task = this.execute(next.id, abort).catch(() => {}).finally(() => { this.active.delete(next.id); void this.pump().catch(() => {}) })
      }
    } finally { this.pumping = false }
  }

  private authority(runId: string, signal: AbortSignal): { run: AppRun; installation: AppInstallation; instance?: AppInstance } {
    if (this.closed || this.options.isAvailable?.() === false || signal.aborted) fail('CANCELLED', 'Run or owning profile is unavailable')
    const state = this.state.read()
    const run = state.runs.find(r => r.id === runId) ?? fail('NOT_FOUND', 'Run no longer exists')
    const installation = this.installation(state, run.installationId)
    if (!installation.enabled || installation.epoch !== run.epoch || installation.releaseDigest !== run.releaseDigest || run.status === 'cancelling' || terminal(run.status)) fail('PERMISSION_DENIED', 'Run authority is no longer valid')
    if (this.clock() >= Date.parse(run.deadline)) fail('DEADLINE_EXCEEDED', 'Run deadline exceeded')
    const instance = this.instance(state, installation.id, run.instanceId)
    if (run.instanceId && !instance) fail('NOT_FOUND', 'Instance no longer exists')
    return { run, installation, instance }
  }

  private async execute(runId: string, abort: AbortController): Promise<void> {
    const initial = this.state.read().runs.find(r => r.id === runId)
    if (!initial || terminal(initial.status)) return
    const timer = setTimeout(() => abort.abort(new AppContractError('DEADLINE_EXCEEDED', 'Run deadline exceeded')), Math.max(1, Date.parse(initial.deadline) - this.clock()))
    let calls = 0
    try {
      await this.state.mutate(state => {
        const run = state.runs.find(r => r.id === runId)
        if (!run || run.status !== 'queued') fail('CANCELLED', 'Run was cancelled before execution')
        if (this.hasPendingHostWork(run.installationId, true)) fail('EFFECT_UNKNOWN', 'Earlier host work has not settled')
        run.status = 'running'; this.emit(state, run.installationId, 'run.running', { runId }, run.instanceId, runId)
      })
      const { run } = this.authority(runId, abort.signal)
      const bundle = await this.bundles.get(run.releaseDigest)
      const action = bundle.manifest.provides.actions[run.action]
      const call = async (method: string, input: JsonObject): Promise<JsonValue> => {
        if (++calls > APP_LIMITS.maxHostCalls) fail('LIMIT_EXCEEDED', 'Run host-call budget exhausted')
        const promise = this.hostCall(runId, bundle, action, method, object(input), abort.signal)
        const pending = this.pendingHostCalls.get(runId) ?? new Set<Promise<unknown>>()
        this.pendingHostCalls.set(runId, pending); pending.add(promise)
        const finished = (): void => { pending.delete(promise); if (!pending.size) this.pendingHostCalls.delete(runId) }
        void promise.then(finished, finished)
        return promise
      }
      let result: JsonValue
      if (action.implementation.kind === 'handler') {
        if (!bundle.manifest.worker) fail('CAPABILITY_UNAVAILABLE', 'App has no worker')
        const modules = Object.fromEntries(Object.entries(bundle.files).filter(([name]) => /\.[cm]?js$/.test(name)).map(([name, bytes]) => [name, Buffer.from(bytes, 'base64').toString('utf8')]))
        result = await this.options.worker.execute({ modules, entry: bundle.manifest.worker.entry, exportName: action.implementation.export, input: run.input, metadata: { runId, installationId: run.installationId, ...(run.instanceId ? { instanceId: run.instanceId } : {}), configuration: run.configuration, logicalTime: run.logicalTime }, deadlineMs: Date.parse(run.deadline) }, call, abort.signal)
      } else {
        const generated = await this.generate(runId, bundle, action, abort.signal)
        result = await call('artifacts.publish', { html: generated.html, title: generated.title ?? bundle.manifest.name })
      }
      if (!await this.drainHostCalls(runId)) fail('EFFECT_UNKNOWN', 'Host work did not confirm completion within the shutdown budget')
      this.authority(runId, abort.signal)
      if (Buffer.byteLength(JSON.stringify(result)) > APP_LIMITS.outputBytes) fail('LIMIT_EXCEEDED', 'Action result is too large')
      validateAppValue(action.outputSchema, result)
      await this.state.mutate(state => {
        const current = state.runs.find(r => r.id === runId)
        const installation = this.installation(state, run.installationId)
        if (!current || current.status !== 'running' || installation.epoch !== run.epoch || abort.signal.aborted) fail('CANCELLED', 'Authority changed before completion')
        current.status = 'succeeded'; current.result = clone(result); current.finishedAt = this.now()
        this.emit(state, run.installationId, 'run.succeeded', { runId }, run.instanceId, runId)
        this.emit(state, run.installationId, 'run.completed', { runId, status: 'succeeded' }, run.instanceId, runId)
      })
      await this.deliver(runId)
    } catch (error) {
      const drained = await this.drainHostCalls(runId)
      const uncertain = !drained || (error as { code?: string })?.code === 'EFFECT_UNKNOWN' || this.state.read().runs.find(r => r.id === runId)?.effects.some(effect => effect.status === 'unknown')
      await this.state.mutate(state => {
        const run = state.runs.find(r => r.id === runId)
        if (!run || terminal(run.status)) return
        run.status = uncertain ? 'interrupted' : abort.signal.aborted && (abort.signal.reason as { code?: string })?.code !== 'DEADLINE_EXCEEDED' ? 'cancelled' : 'failed'
        run.error = uncertain ? { code: 'EFFECT_UNKNOWN', message: 'Host execution or effects could not be confirmed; inspect before retrying' } : errorOf(abort.signal.aborted ? abort.signal.reason ?? new AppContractError('CANCELLED', 'Run cancelled') : error)
        run.finishedAt = this.now(); this.emit(state, run.installationId, `run.${run.status}`, { runId, code: run.error.code }, run.instanceId, runId)
        this.emit(state, run.installationId, 'run.completed', { runId, status: run.status }, run.instanceId, runId)
      }).catch(() => {})
    } finally { clearTimeout(timer) }
  }

  private hasPendingHostWork(installationId: string, terminalOnly = false): boolean {
    return this.state.read().runs.some(run => run.installationId === installationId && (!terminalOnly || terminal(run.status)) && this.pendingHostCalls.has(run.id))
  }
  private async drainHostCalls(runId: string): Promise<boolean> {
    const pending = this.pendingHostCalls.get(runId)
    if (!pending?.size) return true
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        Promise.allSettled([...pending]).then(() => true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), Math.max(1, Math.min(this.options.hostDrainMs ?? 5000, 5000))) }),
      ])
    } finally { if (timer) clearTimeout(timer) }
  }

  private async generate(runId: string, bundle: AppBundle, action: AppAction, signal: AbortSignal): Promise<{ html: string; title?: string }> {
    const { run } = this.authority(runId, signal)
    if (action.implementation.kind !== 'agent') fail('INVALID_ARGUMENT', 'Handler agent calls must use a declared agent action')
    if (!this.host.agentAvailable || !this.host.generate) fail('CAPABILITY_UNAVAILABLE', 'A restricted subscription-authenticated agent is unavailable')
    const generation = action.requires.some(r => bundle.manifest.requires[r].capability === 'agent.run')
    if (!generation) fail('PERMISSION_DENIED', 'agent.run is not declared by this action')
    // Inputs/configuration are already pinned and schema-validated at admission.
    // They remain untrusted model data, never extra system/developer instructions.
    const context = { schemaVersion: 1, logicalTime: run.logicalTime, configuration: run.configuration,
      input: run.input, activity: [] as JsonObject[] }
    const prompt = Buffer.from(bundle.files[action.implementation.prompt], 'base64').toString('utf8')
    const promptBytes = Buffer.byteLength(prompt)
    const encodeContext = (): string => {
      const encoded = canonicalAppJson(context)
      if (promptBytes + Buffer.byteLength(encoded) > APP_LIMITS.inputBytes) fail('LIMIT_EXCEEDED', 'Combined generation prompt and context exceed the input limit')
      return encoded
    }
    encodeContext()
    let recordCount = 0
    for (const binding of action.implementation.context) {
      this.authority(runId, signal)
      if (!action.requires.includes(binding.requirement) || bundle.manifest.requires[binding.requirement]?.capability !== 'activity.read' || !this.host.readActivity) fail('PERMISSION_DENIED', 'Activity context is not authorized')
      const zone = appTimeZone(run.configuration.timeZone ?? 'UTC')
      const fields = bundle.manifest.requires[binding.requirement].scope.fields as string[]
      const range = appPreviousDay(Date.parse(run.logicalTime), zone)
      const rows = await this.host.readActivity({ ...range, fields: [...fields] })
      this.authority(runId, signal)
      // Project a second time at the broker, even if a host adapter accidentally
      // returns extra metadata. No messages, paths, IDs or tool logs are exposed.
      if (!Array.isArray(rows) || (recordCount += rows.length) > 500) fail('LIMIT_EXCEEDED', 'Activity record limit exceeded')
      const records = rows.map(row => {
        if (!row || typeof row !== 'object' || Array.isArray(row)) fail('INVALID_ARGUMENT', 'Invalid activity record')
        return Object.fromEntries(fields.map(field => [field, typeof row[field] === 'string' ? row[field] : null]))
      })
      context.activity.push({ requirement: binding.requirement, ...range, fields: [...fields], records })
      encodeContext()
    }
    this.authority(runId, signal)
    const encodedContext = encodeContext()
    const directory = join(this.options.root, 'scratch', run.id)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    let quarantined = false
    try {
      this.authority(runId, signal)
      return await this.host.generate({ runId, appId: run.installationId, prompt, context: encodedContext, configuration: clone(run.configuration), scratchDirectory: directory,
        ...(run.usageBudget ? { usageBudget: { ...run.usageBudget } } : { ...APP_GENERATION_POLICY }), signal })
    }
    catch (error) { quarantined = (error as { code?: string })?.code === 'EFFECT_UNKNOWN'; throw error }
    finally { if (!quarantined) await rm(directory, { recursive: true, force: true }) }
  }

  private async hostCall(runId: string, bundle: AppBundle, action: AppAction, method: string, input: JsonObject, signal: AbortSignal): Promise<JsonValue> {
    const { run, installation, instance } = this.authority(runId, signal)
    this.checkRequirements(installation, action)
    const capability = (name: string): void => {
      if (!action.requires.some(key => bundle.manifest.requires[key].capability === name && installation.grants.includes(key))) fail('PERMISSION_DENIED', `${name} is not available to this action`)
    }
    switch (method) {
      case 'storage.read': object(input, []); capability('storage.instance'); if (!instance) fail('INVALID_ARGUMENT', 'No instance state'); return { revision: instance.revision, value: clone(instance.state) }
      case 'storage.compareAndSet': {
        object(input, ['expectedRevision', 'value']); capability('storage.instance')
        if (!instance || !Number.isSafeInteger(input.expectedRevision) || !Object.hasOwn(input, 'value')) fail('INVALID_ARGUMENT', 'A state value and expected revision are required')
        if (Buffer.byteLength(JSON.stringify(input.value)) > APP_LIMITS.stateBytes) fail('LIMIT_EXCEEDED', 'Instance state is too large')
        return this.state.mutate(state => {
          this.authority(runId, signal)
          const current = this.instance(state, installation.id, instance.id)
          if (!current || current.revision !== input.expectedRevision) fail('REVISION_CONFLICT', 'Instance state changed; read before retrying')
          current.state = clone(input.value); current.revision++
          const receipt = state.runs.find(r => r.id === runId)
          receipt?.effects.push({ method, status: 'committed', at: this.now() })
          this.emit(state, installation.id, 'instance.state.changed', { revision: current.revision }, instance.id, runId)
          return { revision: current.revision }
        })
      }
      case 'tabs.read': {
        object(input, []); capability('tabs.read'); const context = await this.target(run, signal)
        this.authority(runId, signal)
        const fields = action.requires.flatMap(key => bundle.manifest.requires[key].capability === 'tabs.read' ? bundle.manifest.requires[key].scope.fields as string[] : [])
        return Object.fromEntries([...new Set(fields)].map(field => [field, field === 'title' ? context.title : context.url]))
      }
      case 'tabs.split': {
        object(input, ['direction']); capability('tabs.layout'); const context = await this.target(run, signal)
        if (!['left', 'right', 'up', 'down'].includes(input.direction as string)) fail('INVALID_ARGUMENT', 'Invalid split direction')
        const split = this.host.splitTab
        if (!split) fail('CAPABILITY_UNAVAILABLE', 'Native tab layout is unavailable')
        return this.effect(runId, method, signal, () => split(context, input.direction as string, signal))
      }
      case 'chat.createDraft': {
        object(input, ['text']); capability('chat.draft'); const context = await this.target(run, signal)
        if (typeof input.text !== 'string' || input.text.length > 16_384) fail('INVALID_ARGUMENT', 'Invalid draft text')
        const draft = this.host.createDraft
        if (!draft) fail('CAPABILITY_UNAVAILABLE', 'Chat drafts are unavailable')
        return this.effect(runId, method, signal, () => draft(context, input.text as string, signal))
      }
      case 'events.emit': {
        object(input, ['name', 'payload'])
        const name = text(input.name, 'event name', 120)
        const event = bundle.manifest.provides.events[name]
        if (!event || name.startsWith('run.')) fail('PERMISSION_DENIED', 'Event is not declared by this app')
        validateAppValue(event.payloadSchema, input.payload)
        await this.state.mutate(state => { this.authority(runId, signal); this.emit(state, installation.id, `app.${name}`, input.payload, instance?.id, runId) })
        return null
      }
      case 'artifacts.publish': {
        object(input, ['html', 'title']); capability('artifacts.write')
        if (typeof input.html !== 'string' || !input.html.trim() || Buffer.byteLength(input.html) > APP_LIMITS.outputBytes) fail('INVALID_ARGUMENT', 'Invalid HTML artifact')
        const title = text(input.title, 'artifact title', 200)
        const artifactId = id('artifact')
        const bytes = Buffer.from(input.html)
        const directory = join(this.options.root, 'artifacts')
        await mkdir(directory, { recursive: true, mode: 0o700 })
        const path = join(directory, `${artifactId}.html`)
        const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
        try { await file.writeFile(bytes); await file.sync() } finally { await file.close() }
        const artifactDirectory = await open(directory, constants.O_RDONLY)
        try { await artifactDirectory.sync() } finally { await artifactDirectory.close() }
        // Keep an unreachable orphan on ledger failure. The commit may have
        // reached disk before a directory fsync error; deleting here could
        // destroy an artifact referenced by a successfully renamed ledger.
        await this.state.mutate(state => {
          this.authority(runId, signal)
          if (state.artifacts.length >= APP_LIMITS.artifacts || state.artifacts.reduce((n, a) => n + a.bytes, 0) + bytes.length > APP_LIMITS.storeBytes) fail('LIMIT_EXCEEDED', 'Artifact storage is full')
          state.artifacts.push({ id: artifactId, installationId: installation.id, ...(instance ? { instanceId: instance.id } : {}), runId, releaseDigest: run.releaseDigest, title, createdAt: this.now(), digest: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length })
          state.runs.find(r => r.id === runId)?.effects.push({ method, status: 'committed', at: this.now() })
          this.emit(state, installation.id, 'artifact.created', { artifactId }, instance?.id, runId)
        })
        return { artifactId }
      }
      case 'artifacts.read': case 'artifacts.open': {
        object(input, ['artifactId']); capability(method)
        const artifactId = text(input.artifactId, 'artifact ID')
        const stored = this.state.read().artifacts.find(a => a.id === artifactId && a.installationId === installation.id && (!instance || a.instanceId === instance.id)) ?? fail('NOT_FOUND', 'Artifact is not owned by this instance')
        const artifact = await this.readArtifact(stored)
        this.authority(runId, signal)
        if (method === 'artifacts.read') return { html: artifact.html, title: artifact.title }
        const openArtifact = this.host.openArtifact
        if (!openArtifact) fail('CAPABILITY_UNAVAILABLE', 'Artifact views are unavailable')
        return this.effect(runId, method, signal, () => openArtifact(artifact))
      }
      default: return fail('PERMISSION_DENIED', 'Host operation is not exposed to app workers')
    }
  }
  private async target(run: AppRun, signal: AbortSignal): Promise<AppCapturedContext> {
    if (!run.context || !this.host.validateContext || !await this.host.validateContext(run.context)) fail('TARGET_EXPIRED', 'The captured browser document is no longer available')
    this.authority(run.id, signal)
    return run.context
  }
  private async effect(runId: string, method: string, signal: AbortSignal, perform: () => Promise<JsonValue>): Promise<JsonValue> {
    const effectIndex = await this.state.mutate(state => {
      this.authority(runId, signal)
      const run = state.runs.find(r => r.id === runId) ?? fail('NOT_FOUND', 'Run no longer exists')
      run.effects.push({ method, status: 'unknown', at: this.now() })
      return run.effects.length - 1
    })
    this.authority(runId, signal)
    const result = await perform()
    await this.state.mutate(state => { const effect = state.runs.find(r => r.id === runId)?.effects[effectIndex]; if (effect) effect.status = 'committed' })
    this.authority(runId, signal)
    return result
  }
  private async readArtifact(stored: StoredAppArtifact): Promise<AppArtifact> {
    const file = await open(join(this.options.root, 'artifacts', `${stored.id}.html`), constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== stored.bytes || stat.size > APP_LIMITS.outputBytes) fail('CORRUPT_STATE', 'Artifact file is invalid')
      const bytes = await file.readFile()
      if (createHash('sha256').update(bytes).digest('hex') !== stored.digest) fail('CORRUPT_STATE', 'Artifact integrity check failed')
      const { digest: _digest, bytes: _bytes, ...metadata } = stored
      return { ...metadata, html: bytes.toString('utf8') }
    } finally { await file.close() }
  }
  private async artifactFor(principal: AppPrincipal, artifactId: string): Promise<{ artifact: AppArtifact; epoch?: number }> {
    const state = this.state.read()
    const stored = state.artifacts.find(a => a.id === artifactId) ?? fail('NOT_FOUND', 'Artifact not found')
    let epoch: number | undefined
    if (principal.kind !== 'user') {
      const installation = this.installation(state, stored.installationId)
      this.visible(principal, installation, stored.instanceId)
      const bundle = await this.bundles.get(installation.releaseDigest)
      if (!installation.grants.some(g => bundle.manifest.requires[g]?.capability === 'artifacts.open')) fail('PERMISSION_DENIED', 'Artifact display has not been approved')
      epoch = installation.epoch
    }
    const artifact = await this.readArtifact(stored)
    if (epoch !== undefined) {
      const installation = this.installation(this.state.read(), stored.installationId)
      this.visible(principal, installation, stored.instanceId)
      if (installation.epoch !== epoch) fail('PERMISSION_DENIED', 'Artifact authority changed while reading')
    }
    return { artifact, epoch }
  }

  private async configureTrigger(principal: AppPrincipal, input: JsonObject): Promise<AppTriggerBinding> {
    admin(principal); object(input, ['installationId', 'instanceId', 'trigger', 'enabled', 'localTime', 'timeZone', 'delivery', 'input', 'expectedConfigurationRevision'])
    const snapshot = this.state.read()
    const installation = this.installation(snapshot, text(input.installationId, 'installation ID'))
    const instanceId = typeof input.instanceId === 'string' ? input.instanceId : undefined
    const instance = this.instance(snapshot, installation.id, instanceId)
    if (input.expectedConfigurationRevision !== undefined) {
      if (!instance || !Number.isSafeInteger(input.expectedConfigurationRevision) || Number(input.expectedConfigurationRevision) < 1) fail('INVALID_ARGUMENT', 'Expected configuration revision requires an instance')
      if (instance.configurationRevision !== input.expectedConfigurationRevision) fail('REVISION_CONFLICT', 'Configuration changed after trigger review')
    }
    const bundle = await this.bundles.get(installation.releaseDigest)
    const name = text(input.trigger, 'trigger ID')
    const trigger = bundle.manifest.provides.triggers[name] ?? fail('NOT_FOUND', 'Trigger not found')
    const action = bundle.manifest.provides.actions[trigger.action]
    if (bundle.manifest.instances.mode !== 'none' && !instance) fail('INVALID_ARGUMENT', 'An instance is required')
    if (typeof input.enabled !== 'boolean') fail('INVALID_ARGUMENT', 'Explicit enabled state is required')
    if (input.enabled) {
      this.checkRequirements(installation, action)
      if (action.contexts.includes('tab')) fail('USER_ACTION_REQUIRED', 'A background trigger cannot capture a focused tab')
      const unavailable = await this.available(bundle, action, instance?.configuration)
      if (unavailable) fail('CAPABILITY_UNAVAILABLE', unavailable)
    }
    const args = object(input.input ?? trigger.input)
    validateAppValue(action.inputSchema, args)
    const zone = trigger.kind === 'schedule' ? appTimeZone(input.timeZone ?? instance?.configuration.timeZone) : undefined
    const time = trigger.kind === 'schedule' ? appLocalTime(input.localTime ?? trigger.suggested?.localTime) : undefined
    const delivery = input.delivery ?? 'none'
    if (delivery !== 'none' && delivery !== 'background-tab') fail('INVALID_ARGUMENT', 'Invalid delivery policy')
    if (delivery === 'background-tab' && !installation.grants.some(g => bundle.manifest.requires[g]?.capability === 'artifacts.open')) fail('PERMISSION_DENIED', 'Automatic artifact display requires its own permission')
    return this.state.mutate(state => {
      const live = this.installation(state, installation.id)
      if (live.epoch !== installation.epoch) fail('STALE_RELEASE', 'Installation changed')
      if (instance && this.instance(state, installation.id, instance.id)?.configurationRevision !== instance.configurationRevision) fail('REVISION_CONFLICT', 'Configuration changed before trigger approval')
      let binding = state.triggers.find(t => t.installationId === live.id && t.instanceId === instanceId && t.trigger === name)
      if (!binding) {
        if (state.triggers.length >= 1024) fail('LIMIT_EXCEEDED', 'Trigger limit reached')
        binding = { id: id('trigger'), installationId: live.id, ...(instanceId ? { instanceId } : {}), trigger: name, enabled: false, revision: 0, input: args, delivery, occurrences: [] }
        state.triggers.push(binding)
      } else if (zone && (binding.timeZone !== zone || binding.localTime !== time || hash(binding.input) !== hash(args))) {
        binding.effectiveDate = nextAppDate(appLocalDate(this.clock(), zone))
      }
      binding.enabled = input.enabled === true; binding.revision++; binding.input = clone(args); binding.delivery = delivery
      if (trigger.kind === 'event') binding.eventAfter = state.sequence
      if (zone && time) { binding.timeZone = zone; binding.localTime = time }
      return binding
    })
  }
  async tick(): Promise<void> {
    if (this.closed || this.options.isAvailable?.() === false || this.ticking) return
    this.ticking = true
    try {
      for (const binding of this.state.read().triggers) {
        if (!binding.enabled) continue
        const installation = this.installation(this.state.read(), binding.installationId)
        const bundle = await this.bundles.get(installation.releaseDigest)
        const definition = bundle.manifest.provides.triggers[binding.trigger]
        if (definition?.kind === 'event') { await this.eventTrigger(binding, installation, definition.action, definition.event); continue }
        const due = dueAppTrigger(binding, this.clock())
        if (!due) continue
        try {
          const installation = this.installation(this.state.read(), binding.installationId)
          const bundle = await this.bundles.get(installation.releaseDigest)
          const trigger = bundle.manifest.provides.triggers[binding.trigger]
          if (!trigger || trigger.kind !== 'schedule') continue
          await this.invoke({ kind: 'trigger', id: binding.id, installationId: installation.id, ...(binding.instanceId ? { instanceId: binding.instanceId } : {}), epoch: installation.epoch, releaseDigest: installation.releaseDigest }, { installationId: installation.id, ...(binding.instanceId ? { instanceId: binding.instanceId } : {}), action: trigger.action, input: binding.input, idempotencyKey: `${binding.id}/${due.date}` }, { bindingId: binding.id, revision: binding.revision, occurrence: due.date, instant: due.instant })
        } catch (error) {
          if (error instanceof AppContractError && ['STALE_TRIGGER', 'LIMIT_EXCEEDED'].includes(error.code)) continue
          await this.state.mutate(state => { const live = state.triggers.find(t => t.id === binding.id); if (live?.revision === binding.revision) live.enabled = false })
        }
      }
      for (const run of this.state.read().runs) if (run.status === 'succeeded' && run.trigger?.delivery === 'background-tab' && !run.effects.some(effect => effect.method === 'artifacts.deliver')) await this.deliver(run.id)
    } finally { this.ticking = false }
  }
  private async eventTrigger(binding: AppTriggerBinding, installation: AppInstallation, action: string, name: string): Promise<void> {
    const snapshot = this.state.read()
    for (const event of snapshot.events) {
      if (event.sequence <= (binding.eventAfter ?? 0) || event.installationId !== installation.id || event.epoch !== installation.epoch || event.instanceId !== binding.instanceId || event.name !== name || (event.depth ?? 0) >= 4) continue
      try {
        await this.invoke({ kind: 'trigger', id: binding.id, installationId: installation.id, instanceId: binding.instanceId, epoch: installation.epoch, releaseDigest: installation.releaseDigest }, { installationId: installation.id, ...(binding.instanceId ? { instanceId: binding.instanceId } : {}), action, input: binding.input, idempotencyKey: `${binding.id}/event:${event.sequence}` }, { bindingId: binding.id, revision: binding.revision, occurrence: `event:${event.sequence}`, instant: Date.parse(event.at), event })
      } catch (error) {
        if (!(error instanceof AppContractError) || !['STALE_TRIGGER', 'LIMIT_EXCEEDED'].includes(error.code)) {
          await this.state.mutate(state => { const current = state.triggers.find(t => t.id === binding.id); if (current?.revision === binding.revision) current.enabled = false })
          return
        }
        // Event delivery is bounded and may have gaps. Never retry an unbounded
        // backlog or mint a new lineage to get around a fan-out limit.
      }
    }
    await this.state.mutate(state => { const current = state.triggers.find(t => t.id === binding.id); if (current?.revision === binding.revision) current.eventAfter = Math.max(current.eventAfter ?? 0, snapshot.sequence) })
  }
  private async deliver(runId: string): Promise<void> {
    const state = this.state.read()
    const run = state.runs.find(r => r.id === runId)
    if (!run || run.callerKind !== 'trigger' || run.status !== 'succeeded' || run.effects.some(effect => effect.method === 'artifacts.deliver') || !run.result || typeof run.result !== 'object' || Array.isArray(run.result)) return
    const binding = state.triggers.find(t => t.id === run.callerId)
    const artifactId = run.result.artifactId
    if (!binding || !binding.enabled || binding.revision !== run.trigger?.revision || run.trigger.delivery !== 'background-tab' || binding.delivery !== 'background-tab' || typeof artifactId !== 'string' || !this.host.openArtifact) return
    if (this.host.artifactDeliveryReady && !await this.host.artifactDeliveryReady()) return
    const installation = this.installation(state, run.installationId)
    const bundle = await this.bundles.get(installation.releaseDigest)
    if (!installation.enabled || installation.epoch !== run.epoch || !installation.grants.some(g => bundle.manifest.requires[g]?.capability === 'artifacts.open')) return
    const artifact = state.artifacts.find(a => a.id === artifactId && a.runId === run.id)
    if (!artifact) return
    const index = await this.state.mutate(current => {
      const live = this.installation(current, installation.id)
      if (live.epoch !== run.epoch || !live.enabled) fail('PERMISSION_DENIED', 'Delivery authority was revoked')
      const trigger = current.triggers.find(t => t.id === binding.id)
      if (!trigger?.enabled || trigger.revision !== run.trigger?.revision || trigger.delivery !== 'background-tab') fail('PERMISSION_DENIED', 'Trigger delivery authority changed')
      const receipt = current.runs.find(r => r.id === runId) ?? fail('NOT_FOUND', 'Run no longer exists')
      if (receipt.effects.some(effect => effect.method === 'artifacts.deliver')) fail('CONFLICT', 'Artifact delivery was already claimed')
      receipt.effects.push({ method: 'artifacts.deliver', status: 'unknown', at: this.now() })
      return receipt.effects.length - 1
    })
    const content = await this.readArtifact(artifact)
    const latest = this.state.read()
    const current = this.installation(latest, installation.id)
    const currentBinding = latest.triggers.find(t => t.id === binding.id)
    if (current.epoch !== run.epoch || !current.enabled || !currentBinding?.enabled || currentBinding.revision !== run.trigger?.revision) return
    await this.host.openArtifact(content)
    await this.state.mutate(current => { const effect = current.runs.find(r => r.id === runId)?.effects[index]; if (effect) effect.status = 'committed' })
  }

  private async cancelMatching(matches: (run: AppRun) => boolean): Promise<void> {
    const ids = await this.state.mutate(state => {
      const ids: string[] = []
      for (const run of state.runs) if (matches(run) && !terminal(run.status)) {
        ids.push(run.id)
        if (!this.active.has(run.id)) { run.status = 'cancelled'; run.finishedAt = this.now(); run.error = { code: 'CANCELLED', message: 'Cancelled before dispatch' } }
        else run.status = 'cancelling'
      }
      return ids
    })
    for (const runId of ids) this.active.get(runId)?.abort.abort(new AppContractError('CANCELLED', 'Run cancelled'))
    await Promise.all(ids.map(runId => this.active.get(runId)?.task))
  }
  async idle(): Promise<void> { while (this.active.size || this.state.read().runs.some(r => r.status === 'queued')) { await this.pump(); await Promise.all([...this.active.values()].map(a => a.task)) } }
  async close(): Promise<void> {
    if (this.closed) return
    if (this.timer) clearInterval(this.timer)
    this.closed = true
    for (const entry of this.active.values()) entry.abort.abort(new AppContractError('CANCELLED', 'Radius is shutting down'))
    await Promise.all([...this.active.values()].map(a => a.task))
    this.contexts.clear(); this.subscriptions.clear()
    await this.state.close()
  }
}
