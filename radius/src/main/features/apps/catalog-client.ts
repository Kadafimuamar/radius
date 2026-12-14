import { AppContractError, type AppManifest } from '../../../shared/apps/contract'
import { parseAppJson, parseAppManifest } from '../../../shared/apps/manifest'
import { decodeAppBase64, validateAppBundleFiles } from './release-verification'
import { parseAppRevocation } from './revocation'

export interface AppCatalogOptions {
  /** Fixed host configuration, never a request-controlled destination. */
  endpoint?: string
  /** Explicit test/development exception for literal loopback HTTP only. */
  allowLoopbackHttp?: boolean
  signal?: AbortSignal
}
export interface AppCatalogSummary {
  appId: string
  version: string
  apiVersion: 'radius.apps/1'
  publisherId: string
  digest: string
  manifest: AppManifest
  releaseUrl: string
}
export interface AppCatalog { schemaVersion: 1; releases: AppCatalogSummary[] }
export interface AppCatalogReleaseEnvelope {
  schemaVersion: 1
  keyId: string
  signature: string
  payload: { appId: string; version: string; apiVersion: 'radius.apps/1'; publisherId: string; digest: string; files: Record<string, string> }
}
export const APP_CATALOG_LIMITS = Object.freeze({ summariesBytes: 2 * 1024 * 1024, releaseBytes: 32 * 1024 * 1024, releases: 64, revocationsBytes: 2 * 1024 * 1024, revocations: 256, timeoutMs: 15_000 })
const DIGEST = /^[a-f0-9]{64}$/
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
function fail(message: string): never { throw new AppContractError('INVALID_ARGUMENT', message) }
function record(value: unknown, fields: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== fields.length || fields.some(k => !Object.hasOwn(value, k))) fail('Invalid catalog fields')
  return value as Record<string, unknown>
}
function endpoint(options: AppCatalogOptions): URL {
  if (!options.endpoint) throw new AppContractError('CAPABILITY_UNAVAILABLE', 'No Radius Apps catalog endpoint is configured')
  let url: URL
  try { url = new URL(options.endpoint) } catch { return fail('Invalid catalog endpoint') }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(options.allowLoopbackHttp === true && loopback && url.protocol === 'http:'))) fail('Catalog endpoint requires HTTPS (loopback HTTP needs explicit development opt-in)')
  url.pathname = url.pathname.replace(/\/$/, '')
  return url
}
function releaseUrl(base: URL, digest: string): URL {
  if (!DIGEST.test(digest)) fail('Invalid catalog release digest')
  return new URL(`${base.pathname.replace(/\/$/, '')}/releases/${digest}`, base.origin)
}

async function readJson(url: URL, maximum: number, options: AppCatalogOptions): Promise<unknown> {
  const controller = new AbortController()
  const cancel = () => controller.abort(options.signal?.reason)
  if (options.signal?.aborted) cancel()
  else options.signal?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => controller.abort(new AppContractError('DEADLINE_EXCEEDED', 'Catalog request timed out')), APP_CATALOG_LIMITS.timeoutMs)
  try {
    const response = await fetch(url, { redirect: 'error', credentials: 'omit', cache: 'no-store', signal: controller.signal, headers: { Accept: 'application/json' } })
    if (response.redirected || (response.url && new URL(response.url).href !== url.href)) fail('Catalog redirects are not allowed')
    if (!response.ok) {
      await response.body?.cancel()
      throw new AppContractError(response.status === 404 ? 'NOT_FOUND' : 'CAPABILITY_UNAVAILABLE', `Catalog request failed (HTTP ${response.status})`)
    }
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) fail('Catalog response must be JSON')
    const declared = response.headers.get('content-length')
    if (declared !== null && (!/^\d+$/.test(declared) || !Number.isSafeInteger(Number(declared)) || Number(declared) > maximum)) throw new AppContractError('LIMIT_EXCEEDED', 'Catalog response exceeds byte limit')
    if (!response.body) fail('Catalog response has no body')
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let bytes = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.byteLength
        if (bytes > maximum) throw new AppContractError('LIMIT_EXCEEDED', 'Catalog response exceeds streamed byte limit')
        chunks.push(value)
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, bytes))
    return parseAppJson(text)
  } catch (error) {
    controller.abort()
    if (error instanceof AppContractError) throw error
    if (options.signal?.aborted) throw new AppContractError('CANCELLED', 'Catalog request cancelled')
    if (controller.signal.reason instanceof AppContractError) throw controller.signal.reason
    throw new AppContractError('CAPABILITY_UNAVAILABLE', 'Catalog download failed; redirects, invalid encoding and unavailable endpoints are rejected')
  } finally { clearTimeout(timer); options.signal?.removeEventListener('abort', cancel) }
}

/** Discovery is untrusted display data, not signature verification or consent. */
export async function fetchAppCatalog(options: AppCatalogOptions): Promise<AppCatalog> {
  const base = endpoint(options)
  const catalog = record(await readJson(base, APP_CATALOG_LIMITS.summariesBytes, options), ['schemaVersion', 'releases'])
  if (catalog.schemaVersion !== 1 || !Array.isArray(catalog.releases) || catalog.releases.length > APP_CATALOG_LIMITS.releases) fail('Invalid catalog schema or release count')
  const seen = new Set<string>()
  const releases = (catalog.releases as unknown[]).map(value => {
    const item = record(value, ['appId', 'version', 'apiVersion', 'publisherId', 'digest', 'manifest', 'releaseUrl'])
    if (typeof item.digest !== 'string' || !DIGEST.test(item.digest) || seen.has(item.digest)) fail('Invalid or duplicate catalog digest')
    seen.add(item.digest)
    if (typeof item.publisherId !== 'string' || !ID.test(item.publisherId)) fail('Invalid catalog publisher ID')
    const manifest = parseAppManifest(item.manifest)
    if (item.appId !== manifest.id || item.version !== manifest.version || item.apiVersion !== manifest.apiVersion) fail('Catalog summary identity does not match its manifest')
    if (typeof item.releaseUrl !== 'string') fail('Missing release URL')
    let target: URL
    try { target = new URL(item.releaseUrl as string, base) } catch { return fail('Invalid release URL') }
    if (target.href !== releaseUrl(base, item.digest).href) fail('Release URL must be the same-origin digest route')
    return { ...item, manifest, releaseUrl: target.href } as AppCatalogSummary
  })
  return { schemaVersion: 1, releases }
}

/** Returns untrusted signed bytes. ALWAYS stageCatalog/verify with host trust
 * roots before showing a verified permission review or installing. No keys are
 * accepted from the catalog, and no installation is performed here. */
export async function fetchAppCatalogRelease(options: AppCatalogOptions, digest: string): Promise<AppCatalogReleaseEnvelope> {
  const url = releaseUrl(endpoint(options), digest)
  const envelope = record(await readJson(url, APP_CATALOG_LIMITS.releaseBytes, options), ['schemaVersion', 'keyId', 'signature', 'payload'])
  if (envelope.schemaVersion !== 1 || typeof envelope.keyId !== 'string' || !ID.test(envelope.keyId)) fail('Invalid signed release envelope')
  const signature = decodeAppBase64(envelope.signature, 64)
  if (signature.length !== 64) fail('Invalid release signature length')
  const payload = record(envelope.payload, ['appId', 'version', 'apiVersion', 'publisherId', 'digest', 'files'])
  if (typeof payload.publisherId !== 'string' || !ID.test(payload.publisherId) || payload.digest !== digest) fail('Catalog release identity mismatch')
  const snapshot = validateAppBundleFiles(payload.files)
  if (snapshot.digest !== digest || payload.appId !== snapshot.manifest.id || payload.version !== snapshot.manifest.version || payload.apiVersion !== snapshot.manifest.apiVersion) fail('Catalog release does not match requested content')
  return {
    schemaVersion: 1, keyId: envelope.keyId, signature: signature.toString('base64'),
    payload: {
      appId: snapshot.manifest.id, version: snapshot.manifest.version, apiVersion: snapshot.manifest.apiVersion,
      publisherId: payload.publisherId, digest, files: snapshot.files,
    },
  }
}

/** Structural validation only. Host trust roots must authenticate every entry
 * before application; fetching never changes installations or starts a job. */
export async function fetchAppCatalogRevocations(options: AppCatalogOptions): Promise<{ schemaVersion: 1; revocations: unknown[] }> {
  const base = endpoint(options)
  const url = new URL(`${base.pathname.replace(/\/$/, '')}/revocations`, base.origin)
  const body = record(await readJson(url, APP_CATALOG_LIMITS.revocationsBytes, options), ['schemaVersion', 'revocations'])
  if (body.schemaVersion !== 1 || !Array.isArray(body.revocations) || body.revocations.length > APP_CATALOG_LIMITS.revocations) fail('Invalid catalog revocation schema or count')
  return { schemaVersion: 1, revocations: body.revocations.map(parseAppRevocation) }
}
