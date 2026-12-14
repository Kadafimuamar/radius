import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import type { RadiusAutomationCommand } from '@sandbox-technologies/radius-cli/protocol'
import { APP_LIMITS, AppContractError, type AppPrincipal, type AppTrustKeys, type AppWorkerExecutor, type JsonObject, type JsonValue } from '../../../shared/apps/contract'
import { canonicalAppJson, parseAppJson } from '../../../shared/apps/manifest'
import { fetchAppCatalog, fetchAppCatalogRelease, fetchAppCatalogRevocations, type AppCatalogOptions } from './catalog-client'
import { verifyAppRevocation } from './revocation'
import { RadiusAppRuntime, type AppHostPorts } from './runtime'
import type { AppBundleStoreLimits } from './bundle-store'

export type ManagedAppHost = AppHostPorts & { openManagement(): Promise<JsonValue>; dispose(): Promise<void> }
export interface RadiusAppsServiceOptions {
  root: string
  defaultProfileId: string
  profiles(): readonly string[]
  worker: AppWorkerExecutor
  trustKeys?: AppTrustKeys
  catalog?: AppCatalogOptions
  /** Host/test-only lower aggregate bundle quotas, never transport input. */
  bundleStoreLimits?: Partial<AppBundleStoreLimits>
  createHost(profileId: string, runtime: () => RadiusAppRuntime | undefined, admin: (operation: string, input: unknown) => Promise<JsonValue>): ManagedAppHost
}
function fail(code: string, message: string): never { throw new AppContractError(code, message) }
function data(value: unknown, fields?: readonly string[]): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value) || (fields && Object.keys(value).some(key => !fields.includes(key)))) fail('INVALID_ARGUMENT', 'Invalid app command fields')
  if (Buffer.byteLength(canonicalAppJson(value)) > APP_LIMITS.inputBytes) fail('LIMIT_EXCEEDED', 'App command is too large')
  return value as JsonObject
}
function text(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 4096 || /\p{Cc}/u.test(value)) fail('INVALID_ARGUMENT', 'Expected a nonempty app identifier or path')
  return value
}
const json = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue

/** Transport-independent composition root. No surface can choose its own role.
 * Every runtime is pinned to a persistent profile, independent of UI focus. */
export class RadiusAppsService {
  private readonly entries = new Map<string, Promise<{ runtime: RadiusAppRuntime; host: ManagedAppHost }>>()
  private readonly abort = new AbortController()
  private closed = false
  private schedulersStarted = false
  constructor(private readonly options: RadiusAppsServiceOptions) {}
  async start(): Promise<void> {
    // Restore enabled background work even when its profile has no open window.
    // Do not admit private/unknown profiles or create a cross-profile fallback.
    for (const profileId of this.options.profiles()) await this.entry(profileId)
  }
  /** Called after automation registration and initial browser restoration. */
  startSchedulers(): void {
    if (this.closed || this.schedulersStarted) return
    this.schedulersStarted = true
    for (const pending of this.entries.values()) void pending.then(entry => entry.runtime.start()).catch(() => {})
  }
  private entry(profileId: string): Promise<{ runtime: RadiusAppRuntime; host: ManagedAppHost }> {
    if (this.closed || !this.options.profiles().includes(profileId)) fail('PERMISSION_DENIED', 'Apps require an existing persistent Radius profile')
    let pending = this.entries.get(profileId)
    if (!pending) {
      pending = (async () => {
        let runtime: RadiusAppRuntime | undefined
        const host = this.options.createHost(profileId, () => runtime, (operation, input) => this.dispatch({ kind: 'user', id: `apps-manager:${profileId}` }, profileId, operation, input))
        try {
          runtime = await RadiusAppRuntime.create({ root: join(this.options.root, createHash('sha256').update(profileId).digest('hex')), worker: this.options.worker, host, trustKeys: this.options.trustKeys, bundleStoreLimits: this.options.bundleStoreLimits, isAvailable: () => !this.closed && this.options.profiles().includes(profileId) })
          if (this.closed) { await runtime.close(); await host.dispose(); fail('APP_DISABLED', 'Apps service is closed') }
          if (this.schedulersStarted) runtime.start()
          return { runtime, host }
        } catch (error) { await host.dispose(); throw error }
      })()
      this.entries.set(profileId, pending)
      void pending.catch(() => { if (this.entries.get(profileId) === pending) this.entries.delete(profileId) })
    }
    return pending
  }
  async command(access: 'user' | 'agent', command: RadiusAutomationCommand): Promise<JsonValue> {
    if (command.resource !== 'apps' || command.verb !== 'call' || command.subject !== undefined) fail('PERMISSION_DENIED', 'Only the public Apps call endpoint is exposed')
    const options = data(command.options ?? {}, ['operation', 'input', 'profileId'])
    const profileId = options.profileId === undefined ? this.options.defaultProfileId : text(options.profileId)
    // Token authentication establishes access; JSON never supplies a role,
    // sender, installation epoch or privileged native host command.
    return this.dispatch({ kind: access, id: `cli:${access}:${profileId}` }, profileId, text(options.operation), options.input ?? {})
  }
  private async dispatch(principal: AppPrincipal, profileId: string, operation: string, raw: unknown): Promise<JsonValue> {
    const input = data(raw)
    const { runtime, host } = await this.entry(profileId)
    const catalog = { ...this.options.catalog, signal: this.abort.signal }
    if (operation === 'apps.catalog') { data(input, []); return json(await fetchAppCatalog(catalog)) }
    if (['apps.manage', 'apps.review', 'apps.installFromCatalog', 'apps.updateFromCatalog', 'apps.syncRevocations'].includes(operation) && principal.kind !== 'user') fail('PERMISSION_DENIED', 'A user must review and administer installations')
    const syncRevocations = async (): Promise<JsonValue> => {
      const response = await fetchAppCatalogRevocations(catalog)
      // Reject a malformed/mixed-trust response before applying any of it.
      for (const revocation of response.revocations) verifyAppRevocation(revocation, this.options.trustKeys ?? {})
      for (const revocation of response.revocations) await runtime.dispatch(principal, 'apps.applyRevocation', { revocation: json(revocation) })
      return { checked: response.revocations.length }
    }
    if (operation === 'apps.syncRevocations') { data(input, []); return syncRevocations() }
    if (operation === 'apps.manage') { data(input, []); return host.openManagement() }
    if (operation === 'apps.review') {
      data(input, ['path', 'digest'])
      if (!!input.path === !!input.digest) fail('INVALID_ARGUMENT', 'Review a local path or a catalog digest')
      const bundle = input.path ? await runtime.bundles.stageLocal(text(input.path)) : await runtime.bundles.stageCatalog(await fetchAppCatalogRelease(catalog, text(input.digest)), this.options.trustKeys ?? {})
      return json({ digest: bundle.digest, manifest: bundle.manifest, source: bundle.source })
    }
    if (operation === 'apps.installFromCatalog' || operation === 'apps.updateFromCatalog') {
      data(input, ['digest', 'grants', 'allowAgentInvocation', ...(operation === 'apps.updateFromCatalog' ? ['installationId', 'expectedEpoch', 'expectedReleaseDigest'] : [])])
      const release = await fetchAppCatalogRelease(catalog, text(input.digest))
      await syncRevocations()
      return runtime.dispatch(principal, operation === 'apps.installFromCatalog' ? 'apps.install' : 'apps.update', { release: json(release), ...(input.installationId ? { installationId: input.installationId } : {}), ...(input.expectedEpoch !== undefined ? { expectedEpoch: input.expectedEpoch } : {}), ...(input.expectedReleaseDigest !== undefined ? { expectedReleaseDigest: input.expectedReleaseDigest } : {}), ...(input.grants !== undefined ? { grants: input.grants } : {}), ...(input.allowAgentInvocation !== undefined ? { allowAgentInvocation: input.allowAgentInvocation } : {}) })
    }
    return runtime.dispatch(principal, operation, input)
  }
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true; this.abort.abort()
    const entries = await Promise.allSettled(this.entries.values())
    await Promise.all(entries.flatMap(result => result.status === 'fulfilled' ? [(async () => { await result.value.runtime.close(); await result.value.host.dispose() })()] : []))
    this.entries.clear()
  }
}

/** Deployment-supplied public trust roots. Never read keys from a release. */
export async function readAppTrustKeys(path?: string): Promise<AppTrustKeys> {
  if (!path) return {}
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024) fail('INVALID_ARGUMENT', 'Invalid app trust-root file')
    const keys = data(parseAppJson(await file.readFile('utf8')))
    const trusted: AppTrustKeys = {}
    if (Object.keys(keys).length > 64) fail('LIMIT_EXCEEDED', 'Too many app trust keys')
    for (const [keyId, value] of Object.entries(keys)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(keyId)) fail('INVALID_ARGUMENT', 'Invalid trust-key ID')
      const key = data(value, ['publisherId', 'publicKeyPem'])
      if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(text(key.publisherId)) || typeof key.publicKeyPem !== 'string' || !key.publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----') || key.publicKeyPem.length > 8192) fail('INVALID_ARGUMENT', 'App trust roots must contain publisher-bound public keys')
      trusted[keyId] = { publisherId: text(key.publisherId), publicKeyPem: key.publicKeyPem }
    }
    return trusted
  } finally { await file.close() }
}
