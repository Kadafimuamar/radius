import { createPublicKey, verify } from 'node:crypto'
import { AppContractError, type AppTrustKeys } from '../../../shared/apps/contract'
import { canonicalAppJson, parseAppJson } from '../../../shared/apps/manifest'
import { decodeAppBase64 } from './release-verification'

export interface AppReleaseRevocation {
  publisherId: string
  appId: string
  digest: string
  revokedAt: string
  reason: string
}
export interface AppRevocationEnvelope {
  schemaVersion: 1
  keyId: string
  signature: string
  payload: AppReleaseRevocation
}
function valid(ok: unknown): asserts ok { if (!ok) throw new AppContractError('INVALID_ARGUMENT', 'Invalid app release revocation') }
function object(value: unknown, keys: string[]): Record<string, unknown> {
  valid(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)))
  return value as Record<string, unknown>
}
/** Domain-separated from release signatures. Server parsing is not trust. */
export function appRevocationSigningMessage(payload: AppReleaseRevocation): Buffer {
  return Buffer.from(`radius.apps/revocation/1\n${canonicalAppJson(payload)}`, 'utf8')
}
export function parseAppRevocation(value: unknown): AppRevocationEnvelope {
  const serialized = canonicalAppJson(value)
  valid(Buffer.byteLength(serialized) <= 16 * 1024)
  const envelope = object(parseAppJson(serialized), ['schemaVersion', 'keyId', 'signature', 'payload'])
  const identity = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)
  valid(envelope.schemaVersion === 1 && identity(envelope.keyId) && typeof envelope.signature === 'string' && decodeAppBase64(envelope.signature, 64).length === 64)
  const payload = object(envelope.payload, ['publisherId', 'appId', 'digest', 'revokedAt', 'reason'])
  valid(identity(payload.publisherId) && typeof payload.appId === 'string' && /^[a-z][a-z0-9.-]{0,127}$/.test(payload.appId))
  valid(typeof payload.digest === 'string' && /^[a-f0-9]{64}$/.test(payload.digest))
  valid(typeof payload.revokedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(payload.revokedAt) && Number.isFinite(Date.parse(payload.revokedAt)) && new Date(payload.revokedAt).toISOString() === payload.revokedAt)
  valid(typeof payload.reason === 'string' && payload.reason.length > 0 && payload.reason.length <= 1000 && !/\p{Cc}/u.test(payload.reason))
  return { schemaVersion: 1, keyId: envelope.keyId, signature: envelope.signature, payload: { publisherId: payload.publisherId, appId: payload.appId, digest: payload.digest, revokedAt: payload.revokedAt, reason: payload.reason } }
}
export function verifyAppRevocation(value: unknown, keys: AppTrustKeys): AppReleaseRevocation {
  const envelope = parseAppRevocation(value)
  const key = Object.hasOwn(keys, envelope.keyId) ? keys[envelope.keyId] : undefined
  if (!key || key.publisherId !== envelope.payload.publisherId) throw new AppContractError('PERMISSION_DENIED', 'Revocation signer is not trusted for this publisher')
  try {
    const publicKey = createPublicKey(key.publicKeyPem)
    if (publicKey.asymmetricKeyType !== 'ed25519' || !verify(null, appRevocationSigningMessage(envelope.payload), publicKey, decodeAppBase64(envelope.signature, 64))) throw new Error('Invalid signature')
  } catch { throw new AppContractError('PERMISSION_DENIED', 'Revocation signature verification failed') }
  return envelope.payload
}
