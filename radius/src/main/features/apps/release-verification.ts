import { createHash, createPublicKey, verify } from 'node:crypto'
import {
  APP_API_VERSION, APP_LIMITS, AppContractError,
  type AppBundle, type AppManifest, type AppTrustKeys,
} from '../../../shared/apps/contract'
import { APP_MANIFEST_LIMITS, canonicalAppJson, parseAppJson, parseAppManifest, validateAppBundlePath } from '../../../shared/apps/manifest'

const own = (v: object, k: string): boolean => Object.hasOwn(v, k)
function reject(message: string): never { throw new AppContractError('INVALID_ARGUMENT', message) }
function check(ok: unknown, message: string): asserts ok { if (!ok) reject(message) }
function record(value: unknown, fields?: readonly string[]): Record<string, unknown> {
  check(value !== null && typeof value === 'object' && !Array.isArray(value), 'Expected release object')
  const result = value as Record<string, unknown>
  if (fields) check(Object.keys(result).length === fields.length && fields.every(k => own(result, k)), 'Invalid release fields')
  return result
}
export function decodeAppBase64(value: unknown, maximum: number): Buffer {
  check(typeof value === 'string', 'Expected base64 file')
  if (value.length > Math.ceil(maximum / 3) * 4) throw new AppContractError('LIMIT_EXCEEDED', 'Encoded file exceeds limit')
  check(value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value), 'Invalid base64 encoding')
  const bytes = Buffer.from(value, 'base64')
  check(bytes.toString('base64') === value, 'Noncanonical base64 encoding')
  if (bytes.length > maximum) throw new AppContractError('LIMIT_EXCEEDED', 'Expanded file exceeds limit')
  return bytes
}
export function decodeAppText(bytes: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) } catch { return reject('App text must be valid UTF-8') }
}
export function appBundleDigest(files: Record<string, string>): string {
  return createHash('sha256').update(canonicalAppJson(files), 'utf8').digest('hex')
}

/** Full canonical base64 file map is the digest input, including the original
 * radius-app.json bytes. Directory metadata is not executable release content.
 * ASCII paths and canonical base64 ensure the same snapshot on every platform. */
export function validateAppBundleFiles(value: unknown): { files: Record<string, string>; manifest: AppManifest; digest: string } {
  const files = record(parseAppJson(canonicalAppJson(value))) as Record<string, string>
  const names = Object.keys(files)
  check(names.length > 0 && names.length <= APP_LIMITS.bundleFiles, 'Invalid bundle file count')
  const paths = new Map<string, string>()
  const directories = new Set<string>()
  let expanded = 0
  const decoded = new Map<string, Buffer>()
  for (const name of names) {
    validateAppBundlePath(name)
    const segments = name.split('/')
    for (let i = 1; i <= segments.length; i++) {
      const path = segments.slice(0, i).join('/')
      const folded = path.toLowerCase()
      check(!paths.has(folded) || paths.get(folded) === path, 'Case-colliding bundle paths')
      paths.set(folded, path)
      if (i < segments.length) directories.add(path)
    }
    const bytes = decodeAppBase64(files[name], APP_LIMITS.bundleFileBytes)
    expanded += bytes.length
    if (expanded > APP_LIMITS.bundleBytes) throw new AppContractError('LIMIT_EXCEEDED', 'Expanded bundle exceeds limit')
    decoded.set(name, bytes)
  }
  for (const name of names) check(!directories.has(name), 'File/directory path collision')
  check(own(files, 'radius-app.json'), 'Missing radius-app.json')
  const rawManifest = decoded.get('radius-app.json')
  check(rawManifest, 'Missing radius-app.json')
  if (rawManifest.length > APP_MANIFEST_LIMITS.bytes) throw new AppContractError('LIMIT_EXCEEDED', 'Manifest exceeds limit')
  const manifest = parseAppManifest(parseAppJson(decodeAppText(rawManifest)))
  const textEntries = [manifest.worker?.entry, ...Object.values(manifest.provides.views).map(v => v.entry), ...Object.values(manifest.provides.actions).flatMap(a => a.implementation.kind === 'agent' ? [a.implementation.prompt] : [])].filter((p): p is string => p !== undefined)
  for (const path of textEntries) {
    const bytes = decoded.get(path)
    check(bytes, `Missing bundle entry: ${path}`)
    const text = decodeAppText(bytes)
    check(text.trim().length > 0 && !text.includes('\0'), 'Empty/binary app entry')
  }
  if (manifest.icon) check(own(files, manifest.icon), 'Missing bundle icon')
  return { files, manifest, digest: appBundleDigest(files) }
}

export function freezeAppBundle(bundle: AppBundle): AppBundle {
  const freeze = (value: unknown): void => {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      for (const child of Object.values(value)) freeze(child)
      Object.freeze(value)
    }
  }
  freeze(bundle)
  return bundle
}

/** Catalog envelope v1 (no URLs, embedded keys, executable hooks or unsigned
 * auxiliary fields):
 * {schemaVersion:1,keyId,signature:base64(64 bytes),payload:{appId,version,
 *   apiVersion:'radius.apps/1',publisherId,digest:lowercase SHA256 hex,files}}
 * Ed25519 signs UTF-8 canonicalAppJson(payload). Host-supplied keys alone map
 * keyId to {publisherId,publicKeyPem}; the key must be Ed25519 and match the
 * payload publisher. Claimed appId/version/API must match the packaged manifest.
 * This verifies provenance, never installation permission or current revocation. */
export function verifyAppCatalogRelease(envelope: unknown, keys: AppTrustKeys): AppBundle {
  const e = record(parseAppJson(canonicalAppJson(envelope)), ['schemaVersion', 'keyId', 'payload', 'signature'])
  check(e.schemaVersion === 1, 'Unsupported catalog envelope')
  check(typeof e.keyId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(e.keyId), 'Invalid signing key ID')
  const p = record(e.payload, ['appId', 'version', 'apiVersion', 'publisherId', 'digest', 'files'])
  check(typeof p.publisherId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(p.publisherId), 'Invalid publisher ID')
  check(typeof p.digest === 'string' && /^[a-f0-9]{64}$/.test(p.digest), 'Invalid release digest')
  if (!own(keys, e.keyId)) throw new AppContractError('PERMISSION_DENIED', 'Untrusted catalog signing key')
  const trusted = keys[e.keyId]
  if (!trusted || trusted.publisherId !== p.publisherId) throw new AppContractError('PERMISSION_DENIED', 'Signing key is not trusted for publisher')
  const signature = decodeAppBase64(e.signature, 64)
  check(signature.length === 64, 'Invalid Ed25519 signature length')
  let authenticated = false
  try {
    check(typeof trusted.publicKeyPem === 'string' && trusted.publicKeyPem.length <= 8192 && trusted.publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----'), 'Expected host public key PEM')
    const key = createPublicKey(trusted.publicKeyPem)
    check(key.asymmetricKeyType === 'ed25519', 'Expected Ed25519 public key')
    authenticated = verify(null, Buffer.from(canonicalAppJson(p), 'utf8'), key, signature)
  } catch { throw new AppContractError('PERMISSION_DENIED', 'Invalid catalog signing key/signature') }
  if (!authenticated) throw new AppContractError('PERMISSION_DENIED', 'Invalid catalog signature')
  const snapshot = validateAppBundleFiles(p.files)
  check(snapshot.digest === p.digest, 'Catalog bundle digest mismatch')
  check(p.appId === snapshot.manifest.id && p.version === snapshot.manifest.version, 'Catalog identity/version mismatch')
  if (p.apiVersion !== APP_API_VERSION || p.apiVersion !== snapshot.manifest.apiVersion) throw new AppContractError('INCOMPATIBLE_API', 'Catalog API mismatch')
  return freezeAppBundle({ ...snapshot, source: { kind: 'catalog', publisherId: p.publisherId, keyId: e.keyId } })
}
