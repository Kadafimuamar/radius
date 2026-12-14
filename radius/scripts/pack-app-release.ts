import { constants, realpathSync, type BigIntStats } from 'node:fs'
import fs from 'node:fs/promises'
import { createPrivateKey, createPublicKey, randomUUID, sign, type KeyObject } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { AppBundleStore } from '../src/main/features/apps/bundle-store.ts'
import { verifyAppCatalogRelease } from '../src/main/features/apps/release-verification.ts'
import { AppContractError } from '../src/shared/apps/contract.ts'
import { canonicalAppJson } from '../src/shared/apps/manifest.ts'

export interface PackAppReleaseOptions {
  bundleDir: string
  publisherId: string
  keyId: string
  /** Explicit, owner-private, unencrypted Ed25519 PEM file outside the bundle. */
  privateKeyFile: string
  /** New file in an existing directory. Existing files are never replaced. */
  outFile: string
}

const optionNames = ['bundleDir', 'publisherId', 'keyId', 'privateKeyFile', 'outFile'] as const
function invalid(message: string): never { throw new AppContractError('INVALID_ARGUMENT', message) }
const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException)?.code
const inside = (parent: string, path: string): boolean => {
  const part = relative(parent, path)
  return part === '' || (part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part))
}
const same = (a: BigIntStats, b: BigIntStats): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.uid === b.uid &&
  a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

function validateOptions(options: PackAppReleaseOptions): PackAppReleaseOptions {
  if (!options || typeof options !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(options))) invalid('Expected explicit release packing options')
  const keys = Reflect.ownKeys(options)
  if (keys.length !== optionNames.length || keys.some(key => typeof key !== 'string' || !optionNames.includes(key as typeof optionNames[number]))) invalid('Missing or unknown release packing option')
  const copy = {} as PackAppReleaseOptions
  for (const name of optionNames) {
    const property = Object.getOwnPropertyDescriptor(options, name)
    if (!property || !Object.hasOwn(property, 'value') || typeof property.value !== 'string' || !property.value.trim() || property.value.includes('\0')) invalid(`Missing or invalid ${name}`)
    copy[name] = property.value
  }
  for (const name of ['publisherId', 'keyId'] as const) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(copy[name])) invalid(`Invalid ${name}`)
  }
  return copy
}

async function absent(path: string): Promise<void> {
  try { await fs.lstat(path) } catch (error) { if (codeOf(error) === 'ENOENT') return; throw error }
  invalid('Output already exists; files, directories and symlinks are never replaced')
}

function checkKeyFile(info: BigIntStats): void {
  if (!info.isFile() || info.nlink !== 1n || (info.mode & 0o077n) !== 0n ||
    (typeof process.geteuid === 'function' && info.uid !== BigInt(process.geteuid()))) {
    invalid('Private key must be an owner-private regular file without symlinks or hard links')
  }
  if (info.size <= 0n || info.size > 8192n) invalid('Private key PEM exceeds its allowed size')
}

/** Descriptor-bound bounded read. No string/export/log of private key material;
 * the temporary PEM buffer is wiped after native KeyObject parsing. */
async function readSigningKey(path: string, expected: BigIntStats): Promise<KeyObject> {
  let buffer: Buffer | undefined
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined
  try {
    handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const opened = await handle.stat({ bigint: true }); checkKeyFile(opened)
    if (!same(expected, opened)) invalid('Private key changed before reading')
    buffer = Buffer.alloc(Number(expected.size) + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length !== Number(expected.size) || !same(expected, await handle.stat({ bigint: true })) || !same(expected, await fs.lstat(path, { bigint: true }))) invalid('Private key changed while reading')
    let key: KeyObject
    try { key = createPrivateKey({ key: buffer.subarray(0, length), format: 'pem' }) } catch { return invalid('Expected an unencrypted Ed25519 private key PEM') }
    if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') invalid('Expected an Ed25519 private key')
    return key
  } catch (error) {
    if (error instanceof AppContractError) throw error
    // Crypto/fs errors must not carry key bytes, native diagnostics or a cause
    // object to a CLI logger or an API caller.
    return invalid('Private key could not be read safely')
  } finally {
    buffer?.fill(0)
    await handle?.close()
  }
}

/**
 * Offline authoring only: no execution, installation, network or trust changes.
 * The publisher/key IDs are operator assertions; consumers still provide their
 * own trusted key-to-publisher mapping to verifyAppCatalogRelease.
 */
export async function packAppRelease(rawOptions: PackAppReleaseOptions): Promise<{ digest: string; outFile: string }> {
  const options = validateOptions(rawOptions)
  if (!constants.O_NOFOLLOW || !constants.O_DIRECTORY) throw new AppContractError('CAPABILITY_UNAVAILABLE', 'Safe no-follow filesystem access is unavailable')
  const requestedBundle = resolve(options.bundleDir)
  const sourceInfo = await fs.lstat(requestedBundle, { bigint: true })
  if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) invalid('Bundle must be a real directory')
  const source = await fs.realpath(requestedBundle)
  if (!same(sourceInfo, await fs.lstat(source, { bigint: true }))) invalid('Bundle directory identity changed')
  const requestedOutput = resolve(options.outFile)
  const parent = await fs.realpath(dirname(requestedOutput))
  const outFile = join(parent, basename(requestedOutput))
  if (inside(source, outFile) || inside(outFile, source)) invalid('Bundle source and output must not overlap')
  await absent(outFile)

  // Check placement/identity before staging: the selected key must never enter
  // the temporary snapshot or the release, including via a source hard link.
  const requestedKey = resolve(options.privateKeyFile)
  const keyInfo = await fs.lstat(requestedKey, { bigint: true }); checkKeyFile(keyInfo)
  const keyPath = await fs.realpath(requestedKey)
  if (inside(source, keyPath)) invalid('Private key must be outside the bundle source')
  if (!same(keyInfo, await fs.lstat(keyPath, { bigint: true }))) invalid('Private key identity changed')

  const directory = await fs.open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const identity = await directory.stat({ bigint: true })
    const checkParent = async () => {
      const current = await fs.lstat(parent, { bigint: true })
      if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino || current.mode !== identity.mode || current.uid !== identity.uid) invalid('Output directory identity changed')
    }
    await checkParent()
    const temporaryStore = await fs.mkdtemp(join(tmpdir(), 'radius-app-release-'))
    let digest: string
    let contents: string
    try {
      const bundle = await new AppBundleStore(join(temporaryStore, 'snapshot')).stageLocal(requestedBundle)
      // All release identity comes from the validated immutable snapshot, never
      // independent command-line version/app ID/digest overrides.
      const payload = {
        appId: bundle.manifest.id, version: bundle.manifest.version, apiVersion: bundle.manifest.apiVersion,
        publisherId: options.publisherId, digest: bundle.digest, files: bundle.files,
      }
      const key = await readSigningKey(keyPath, keyInfo)
      const envelope = {
        schemaVersion: 1, keyId: options.keyId, payload,
        signature: sign(null, Buffer.from(canonicalAppJson(payload), 'utf8'), key).toString('base64'),
      }
      const publicKeyPem = createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString()
      const verified = verifyAppCatalogRelease(envelope, { [options.keyId]: { publisherId: options.publisherId, publicKeyPem } })
      if (verified.digest !== bundle.digest || verified.manifest.id !== bundle.manifest.id || verified.manifest.version !== bundle.manifest.version) invalid('Release identity mismatch')
      digest = verified.digest
      contents = canonicalAppJson(envelope) + '\n'
    } finally {
      // Clean the ephemeral snapshot before publishing a successful output.
      await fs.rm(temporaryStore, { recursive: true, force: true })
    }

    await checkParent()
    await absent(outFile)
    const temporaryOutput = join(parent, `.pack-app-release-${randomUUID()}.tmp`)
    const output = await fs.open(temporaryOutput, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      await output.writeFile(contents, 'utf8'); await output.sync(); await output.close()
      await checkParent()
      // link() is atomic and exclusive, unlike rename(): an output raced in
      // after preflight (including a dangling symlink) can never be overwritten.
      try { await fs.link(temporaryOutput, outFile) } catch (error) {
        if (codeOf(error) === 'EEXIST') invalid('Output already exists; refusing to overwrite it')
        throw error
      }
    } finally {
      await output.close().catch(() => undefined)
      await fs.unlink(temporaryOutput)
    }
    await checkParent()
    await directory.sync()
    return { digest, outFile }
  } finally { await directory.close() }
}

function commandOptions(args: string[]): PackAppReleaseOptions {
  try {
    const { values, tokens } = parseArgs({ args, strict: true, allowPositionals: false, tokens: true, options: {
      bundle: { type: 'string' }, publisher: { type: 'string' }, 'key-id': { type: 'string' },
      'private-key': { type: 'string' }, out: { type: 'string' },
    } })
    const seen = new Set<string>()
    for (const token of tokens) {
      if (token.kind !== 'option' || seen.has(token.name)) invalid('Duplicate or invalid flag')
      seen.add(token.name)
    }
    if (seen.size !== 5 || !values.bundle || !values.publisher || !values['key-id'] || !values['private-key'] || !values.out) invalid('Missing required flag')
    return validateOptions({ bundleDir: values.bundle, publisherId: values.publisher, keyId: values['key-id'], privateKeyFile: values['private-key'], outFile: values.out })
  } catch {
    return invalid('Provide --bundle DIR --publisher ID --key-id ID --private-key FILE --out FILE exactly once; no other flags are accepted')
  }
}

function invokedDirectly(): boolean {
  try { return Boolean(process.argv[1]) && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
}
if (invokedDirectly()) {
  try { console.log(canonicalAppJson(await packAppRelease(commandOptions(process.argv.slice(2))))) } catch (error) {
    // No native exception stack/cause, command values, key path or PEM on stderr.
    console.error(`[pack-app-release] ${error instanceof AppContractError ? error.code : 'FAILED'}: ${error instanceof AppContractError ? error.message : 'Could not pack the release safely'}`)
    process.exitCode = 1
  }
}
