import { constants, type BigIntStats } from 'node:fs'
import fs, { type FileHandle } from 'node:fs/promises'
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { APP_JSON_LIMITS, canonicalAppJson, parseAppJson, validateAppBundlePath } from '../../../shared/apps/manifest'
import { APP_LIMITS, AppContractError, type AppBundle, type AppProvenance, type AppTrustKeys } from '../../../shared/apps/contract'
import { decodeAppText, freezeAppBundle, validateAppBundleFiles, verifyAppCatalogRelease } from './release-verification'

const noFollow = constants.O_NOFOLLOW
const fail = (message: string): never => { throw new AppContractError('INVALID_ARGUMENT', message) }
function check(ok: unknown, message: string): asserts ok { if (!ok) fail(message) }
function same(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}
function stamp(s: BigIntStats): string { return [s.dev, s.ino, s.mode, s.nlink, s.size, s.mtimeNs, s.ctimeNs].join(':') }
function regular(s: BigIntStats): void { check(s.isFile() && s.nlink === 1n, 'Bundle/store entry must be a regular file without hard links') }
function fsCode(error: unknown): string | undefined { return (error as NodeJS.ErrnoException)?.code }

async function realLocation(path: string): Promise<string> {
  try { return await fs.realpath(path) } catch (e) {
    if (fsCode(e) !== 'ENOENT' || dirname(path) === path) throw e
    // Resolve existing ancestors even before creating the store, e.g. macOS
    // /var -> /private/var. Otherwise a not-yet-created store can appear outside
    // its own authoring directory merely because of an ancestor alias.
    return join(await realLocation(dirname(path)), basename(path))
  }
}

/** Reads a bounded descriptor, checks its identity before/after reading, and
 * compares the pathname again. O_NONBLOCK prevents a raced-in FIFO from hanging
 * open; O_NOFOLLOW refuses a raced-in symlink. Never reopen bytes for execution. */
async function readStable(path: string, maximum: number): Promise<{ bytes: Buffer; metadata: string }> {
  const before = await fs.lstat(path, { bigint: true })
  regular(before)
  if (before.size > BigInt(maximum)) throw new AppContractError('LIMIT_EXCEEDED', 'File exceeds byte limit')
  const handle = await fs.open(path, constants.O_RDONLY | noFollow | constants.O_NONBLOCK)
  try {
    const opened = await handle.stat({ bigint: true }); regular(opened)
    check(same(before, opened), 'File changed while opening')
    const buffer = Buffer.alloc(Number(before.size) + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    check(length === Number(before.size), 'File changed while reading')
    const after = await handle.stat({ bigint: true }); regular(after)
    check(same(before, after) && same(before, await fs.lstat(path, { bigint: true })), 'File changed during snapshot')
    return { bytes: buffer.subarray(0, length), metadata: stamp(before) }
  } finally { await handle.close() }
}

type Scan = { files: Record<string, string>; metadata: Record<string, string> }
async function directoryNames(path: string): Promise<string[]> {
  const directory = await fs.opendir(path, { bufferSize: 32 })
  const names: string[] = []
  try {
    while (true) {
      const entry = await directory.read()
      if (!entry) return names.sort()
      names.push(entry.name)
      if (names.length > APP_LIMITS.bundleFiles * 2) throw new AppContractError('LIMIT_EXCEEDED', 'Too many directory entries')
    }
  } finally { await directory.close() }
}
async function scanDirectory(root: string): Promise<Scan> {
  const files: Record<string, string> = {}
  const metadata: Record<string, string> = {}
  const folded = new Set<string>()
  let entries = 0
  let expanded = 0
  const walk = async (path: string, prefix: string): Promise<void> => {
    const before = await fs.lstat(path, { bigint: true })
    check(before.isDirectory() && !before.isSymbolicLink(), 'Expected real bundle directory')
    const handle = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | noFollow)
    try {
      check(same(before, await handle.stat({ bigint: true })), 'Directory changed while opening')
      const children = await directoryNames(path)
      for (const name of children) {
        const local = prefix ? `${prefix}/${name}` : name
        validateAppBundlePath(local)
        if (++entries > APP_LIMITS.bundleFiles * 2) throw new AppContractError('LIMIT_EXCEEDED', 'Too many bundle entries')
        check(!folded.has(local.toLowerCase()), 'Case-colliding bundle paths'); folded.add(local.toLowerCase())
        const full = join(path, name)
        const info = await fs.lstat(full, { bigint: true })
        if (info.isDirectory()) await walk(full, local)
        else {
          regular(info)
          if (Object.keys(files).length >= APP_LIMITS.bundleFiles) throw new AppContractError('LIMIT_EXCEEDED', 'Too many bundle files')
          const read = await readStable(full, APP_LIMITS.bundleFileBytes)
          check(read.metadata === stamp(info), 'Entry changed before reading')
          expanded += read.bytes.length
          if (expanded > APP_LIMITS.bundleBytes) throw new AppContractError('LIMIT_EXCEEDED', 'Bundle exceeds expanded byte limit')
          files[local] = read.bytes.toString('base64'); metadata[local] = read.metadata
        }
      }
      // Held directory descriptors detect rename/ABA swaps as well as changes
      // to membership. The second complete scan also compares every file inode,
      // ctime and byte sequence, not just a preflight realpath check.
      check(same(before, await handle.stat({ bigint: true })) && same(before, await fs.lstat(path, { bigint: true })), 'Directory changed during snapshot')
      metadata[prefix ? `${prefix}/` : '/'] = stamp(before)
    } finally { await handle.close() }
  }
  await walk(root, '')
  return { files, metadata }
}

type Storage = { directory: string; key: Buffer; identity: BigIntStats }
type StoreDirectory = Omit<Storage, 'key'>
type StoredPayload = { format: 1; digest: string; source: AppProvenance; files: Record<string, string> }
/** Per-profile aggregate *encoded on-disk* ceilings, independent of per-bundle
 * expanded limits. Count snapshots, catalog pins, .seal-key and orphan temps.
 * Only the single bounded admission-owner record (<= 1 KiB) is excluded.
 * No automatic GC: a staged digest may still have an outstanding user review.
 * See snapshot-retention.md before adding deletion or raising these ceilings. */
export const APP_BUNDLE_STORE_LIMITS = Object.freeze({ bytes: APP_LIMITS.storeBytes, entries: 512 })
export type AppBundleStoreLimits = { bytes: number; entries: number }
export interface AppBundleStoreOptions {
  /** Trusted host/test seam; callers can only lower the host ceilings. */
  limits?: Partial<AppBundleStoreLimits>
  /** Only the runtime holding the profile/ledger singleton may recover a dead
   * process's admission owner. Standalone stores fail closed on stale owners. */
  assertRuntimeOwner?: () => void
}
const ownerName = '.quota-owner'
const recordName = /^(?:\.seal-key|[a-f0-9]{64}\.json|release-[a-f0-9]{64}\.json|\.pending-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/
const quotaExceeded = (): never => { throw new AppContractError('LIMIT_EXCEEDED', 'App bundle snapshot quota reached; retained reviews/releases were not deleted') }
function alive(pid: number): boolean { try { process.kill(pid, 0); return true } catch (e) { return fsCode(e) !== 'ESRCH' } }
// Serialize readers/publication in this host process, including separate store
// objects using the same root. Readers must not observe the publisher's brief
// two-link window. Cross-process interference still fails closed, never replaces.
const storeQueues = new Map<string, Promise<void>>()

/** Host-owned private, content-addressed store. A release is one immutable JSON
 * snapshot, not paths back into the authoring directory. get() revalidates hash,
 * manifest and entries. Provenance is sealed with a private host-store HMAC key:
 * editing source metadata cannot upgrade local bytes to catalog trust. This key
 * is NOT a publisher key and must never be supplied by an envelope/app. The root
 * (including .seal-key) is host-private; an attacker controlling the host account
 * or replacing the entire trusted store is outside this boundary. No execution,
 * downloads, package managers, provider calls, or signature-based permission grants.
 */
export class AppBundleStore {
  readonly root: string
  private readonly limits: Readonly<AppBundleStoreLimits>
  private readonly assertRuntimeOwner?: () => void
  constructor(root: string, options: AppBundleStoreOptions = {}) {
    this.root = resolve(root)
    const limits = { ...APP_BUNDLE_STORE_LIMITS, ...options.limits }
    for (const name of ['bytes', 'entries'] as const) check(Number.isSafeInteger(limits[name]) && limits[name] > 0 && limits[name] <= APP_BUNDLE_STORE_LIMITS[name], 'Invalid host bundle store quota')
    this.limits = Object.freeze(limits)
    this.assertRuntimeOwner = options.assertRuntimeOwner
  }

  private async withStorage<T>(create: boolean, operation: (storage: Storage) => Promise<T>): Promise<T> {
    const location = await realLocation(this.root)
    const previous = storeQueues.get(location) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const queued = previous.then(() => gate)
    storeQueues.set(location, queued)
    await previous
    try {
      const directory = await this.directory(create)
      // Reads allocate no snapshot bytes. The process queue protects the local
      // publication link window; readStable fails closed on cross-process races.
      if (!create) return await operation(await this.storage(directory, false))
      const owner = await this.acquireOwner(directory)
      try { return await operation(await this.storage(directory, create)) } finally { await this.releaseOwner(directory, owner) }
    } finally {
      release()
      if (storeQueues.get(location) === queued) storeQueues.delete(location)
    }
  }

  private async directory(create: boolean): Promise<StoreDirectory> {
    if (!noFollow || !constants.O_DIRECTORY) throw new AppContractError('CAPABILITY_UNAVAILABLE', 'Platform lacks no-follow filesystem support')
    if (create) await fs.mkdir(this.root, { recursive: true, mode: 0o700 })
    let original: BigIntStats
    try { original = await fs.lstat(this.root, { bigint: true }) } catch (e) { if (fsCode(e) === 'ENOENT') throw new AppContractError('NOT_FOUND', 'Bundle store not found'); throw e }
    check(original.isDirectory() && !original.isSymbolicLink(), 'Store root must not be a symlink')
    check((original.mode & 0o077n) === 0n && (typeof process.geteuid !== 'function' || original.uid === BigInt(process.geteuid())), 'Store root must be host-owned and private')
    const directory = await fs.realpath(this.root)
    const resolved = await fs.lstat(directory, { bigint: true })
    check(resolved.isDirectory() && original.dev === resolved.dev && original.ino === resolved.ino && original.mode === resolved.mode && original.uid === resolved.uid, 'Store root changed')
    return { directory, identity: resolved }
  }

  private async acquireOwner(storage: StoreDirectory): Promise<FileHandle> {
    const path = join(storage.directory, ownerName)
    try {
      const previous = await readStable(path, 1024)
      const info = await fs.lstat(path, { bigint: true })
      check((info.mode & 0o077n) === 0n && info.uid === storage.identity.uid, 'Admission owner must be host-private')
      const value = parseAppJson(decodeAppText(previous.bytes))
      check(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 2 && typeof value.pid === 'number' && Number.isSafeInteger(value.pid) && value.pid > 0 && value.pid <= 2_147_483_647 && typeof value.id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.id), 'Invalid admission owner; repair requires exclusive host ownership')
      if (!this.assertRuntimeOwner || alive(value.pid)) throw new AppContractError('RUNTIME_IN_USE', 'Bundle store admission owner is present; no snapshot bytes were admitted')
      const checked = await readStable(path, 1024)
      check(previous.metadata === checked.metadata && previous.bytes.equals(checked.bytes) && !alive(value.pid) && checked.metadata === stamp(await fs.lstat(path, { bigint: true })), 'Admission owner changed during recovery')
      await this.assertRoot(storage)
      this.assertRuntimeOwner()
      // Same ownership model as DurableAppState: the profile singleton is the
      // authority for dead-owner recovery, not a portable compare/unlink lock.
      await fs.unlink(path)
    } catch (e) { if (fsCode(e) !== 'ENOENT') throw e }
    let owner: FileHandle
    try { owner = await fs.open(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600) } catch (e) {
      if (fsCode(e) === 'EEXIST') throw new AppContractError('RUNTIME_IN_USE', 'Bundle store is busy in another process')
      throw e
    }
    try {
      await owner.writeFile(canonicalAppJson({ pid: process.pid, id: randomUUID() })); await owner.sync()
      await this.syncDirectory(storage.directory)
      await this.assertRoot(storage)
      return owner
    } catch (e) { await this.releaseOwner(storage, owner); throw e }
  }

  private async releaseOwner(storage: StoreDirectory, owner: FileHandle): Promise<void> {
    try {
      await this.assertRoot(storage)
      const current = await fs.lstat(join(storage.directory, ownerName), { bigint: true })
      const held = await owner.stat({ bigint: true })
      check(current.isFile() && current.nlink === 1n && current.dev === held.dev && current.ino === held.ino, 'Admission owner changed; refusing cleanup')
      await fs.unlink(join(storage.directory, ownerName))
      await this.syncDirectory(storage.directory)
    } finally { await owner.close() }
  }

  /** Reconstruct from disk on every admission, never a restart-resettable
   * counter. Bounded streaming enumeration does not follow or delete foreign
   * entries. Crash leftovers consume quota; ambiguous hard links fail closed. */
  private async inventory(storage: StoreDirectory): Promise<{ bytes: number; entries: Map<string, BigIntStats> }> {
    await this.assertRoot(storage)
    const directory = await fs.opendir(storage.directory, { bufferSize: 32 })
    const entries = new Map<string, BigIntStats>()
    let bytes = 0
    try {
      while (true) {
        const entry = await directory.read()
        if (!entry) break
        if (entry.name === ownerName) continue
        check(recordName.test(entry.name), 'Foreign entry in bundle store; refusing admission')
        const info = await fs.lstat(join(storage.directory, entry.name), { bigint: true })
        regular(info)
        check(info.uid === storage.identity.uid && (info.mode & 0o077n) === 0n, 'Bundle store records must be host-private')
        if (info.size > BigInt(this.limits.bytes - bytes) || entries.size >= this.limits.entries) quotaExceeded()
        bytes += Number(info.size); entries.set(entry.name, info)
      }
    } finally { await directory.close() }
    await this.assertRoot(storage)
    return { bytes, entries }
  }
  private reserve(usage: { bytes: number; entries: Map<string, BigIntStats> }, records: { bytes: Buffer }[]): void {
    if (usage.entries.size + records.length > this.limits.entries || records.reduce((sum, record) => sum + record.bytes.length, usage.bytes) > this.limits.bytes) quotaExceeded()
  }
  private async storage(storage: StoreDirectory, create: boolean): Promise<Storage> {
    const { directory, identity } = storage
    const keyPath = join(directory, '.seal-key')
    if (create) {
      const usage = await this.inventory(storage)
      if (!usage.entries.has('.seal-key')) {
        check(usage.entries.size === 0, 'Store integrity key is missing; refusing to replace it')
        const bytes = randomBytes(32)
        this.reserve(usage, [{ bytes }])
        await this.publish(directory, '.seal-key', bytes)
      }
    }
    let key: Buffer
    try { key = (await readStable(keyPath, 32)).bytes } catch (e) { if (fsCode(e) === 'ENOENT') throw new AppContractError('PERMISSION_DENIED', 'Store integrity key is missing'); throw e }
    check(key.length === 32, 'Invalid store integrity key')
    const keyStat = await fs.lstat(keyPath, { bigint: true })
    check((keyStat.mode & 0o077n) === 0n && keyStat.uid === identity.uid, 'Store integrity key must be host-private')
    await this.assertRoot(storage)
    return { directory, key, identity }
  }

  /** Exclusive atomic publication. A same-directory temporary file is fully
   * synced and read-only before an exclusive link; final paths never overwrite.
   * The temporary link is removed before returning (stored nlink must be one). */
  private async publish(directory: string, name: string, bytes: Buffer): Promise<boolean> {
    const temp = join(directory, `.pending-${randomUUID()}`)
    const handle = await fs.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600)
    let identity: BigIntStats | undefined
    let published = false
    try {
      identity = await handle.stat({ bigint: true })
      await handle.writeFile(bytes); await handle.chmod(0o400); await handle.sync(); await handle.close()
      try { await fs.link(temp, join(directory, name)); published = true } catch (e) { if (fsCode(e) !== 'EEXIST') throw e }
    } finally {
      await handle.close().catch(() => undefined)
      if (identity) {
        const current = await fs.lstat(temp, { bigint: true })
        check(current.isFile() && current.dev === identity.dev && current.ino === identity.ino, 'Publication temporary changed; refusing cleanup')
        await fs.unlink(temp)
      }
    }
    await this.syncDirectory(directory)
    return published
  }
  private async syncDirectory(directory: string): Promise<void> {
    const dir = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | noFollow)
    try { await dir.sync() } finally { await dir.close() }
  }
  private seal(payload: unknown, key: Buffer): Buffer {
    const mac = createHmac('sha256', key).update(canonicalAppJson(payload)).digest('hex')
    return Buffer.from(canonicalAppJson({ payload, mac }), 'utf8')
  }
  private async unseal(path: string, key: Buffer): Promise<unknown> {
    const text = decodeAppText((await readStable(path, APP_JSON_LIMITS.bytes)).bytes)
    const value = parseAppJson(text)
    check(value !== null && typeof value === 'object' && !Array.isArray(value), 'Invalid sealed store record')
    check(Object.keys(value).length === 2 && Object.hasOwn(value, 'payload') && Object.hasOwn(value, 'mac'), 'Invalid sealed record fields')
    check(typeof value.mac === 'string' && /^[a-f0-9]{64}$/.test(value.mac), 'Invalid store integrity seal')
    const expected = createHmac('sha256', key).update(canonicalAppJson(value.payload)).digest()
    if (!timingSafeEqual(expected, Buffer.from(value.mac, 'hex'))) throw new AppContractError('PERMISSION_DENIED', 'Stored bundle integrity/provenance mismatch')
    return value.payload
  }
  private async assertRoot(storage: StoreDirectory): Promise<void> {
    const current = await fs.lstat(this.root, { bigint: true })
    check(current.isDirectory() && current.ino === storage.identity.ino && current.dev === storage.identity.dev && current.uid === storage.identity.uid && (current.mode & 0o077n) === 0n, 'Store root changed during operation')
  }
  private async persist(bundle: AppBundle): Promise<AppBundle> {
    return this.withStorage(true, async storage => {
      const usage = await this.inventory(storage)
      const payload: StoredPayload = { format: 1, digest: bundle.digest, source: bundle.source, files: bundle.files }
      const snapshotName = `${bundle.digest}.json`
      const existing = usage.entries.has(snapshotName) ? await this.load(bundle.digest, storage) : undefined
      if (existing && canonicalAppJson(existing.source) !== canonicalAppJson(bundle.source)) throw new AppContractError('PERMISSION_DENIED', 'Digest already has different immutable provenance')
      const records: { name: string; bytes: Buffer }[] = []
      if (bundle.source.kind === 'catalog') {
        // The first authenticated publisher/app/version tuple pins its digest.
        // Key rotation cannot silently replace an already-staged catalog release.
        const identity = { publisherId: bundle.source.publisherId, appId: bundle.manifest.id, version: bundle.manifest.version }
        const name = `release-${createHash('sha256').update(canonicalAppJson(identity)).digest('hex')}.json`
        const pin = { ...identity, digest: bundle.digest }
        if (usage.entries.has(name)) {
          const stored = await this.unseal(join(storage.directory, name), storage.key)
          if (canonicalAppJson(stored) !== canonicalAppJson(pin)) throw new AppContractError('STALE_RELEASE', 'Catalog version is already pinned to different bytes')
        } else records.push({ name, bytes: this.seal(pin, storage.key) })
      }
      if (!existing) records.push({ name: snapshotName, bytes: this.seal(payload, storage.key) })
      // Reserve the *whole* catalog pin + snapshot before either is written.
      // Publication's temporary link uses the same bytes/inode as its final
      // name; no duplicate copy is made. Dedup never writes another temp.
      this.reserve(usage, records)
      for (const record of records) {
        await this.assertRoot(storage)
        check(await this.publish(storage.directory, record.name, record.bytes), 'Store changed during exclusive admission')
      }
      await this.assertRoot(storage)
      return existing ?? this.load(bundle.digest, storage)
    })
  }

  /** Startup/admission fails closed on an over-budget pre-existing working set.
   * Does not evict anything or reset accounting. get() remains a bounded read
   * for diagnostics, including when a host has lowered its admission limits. */
  async checkQuota(): Promise<void> {
    await this.withStorage(true, async storage => { await this.inventory(storage) })
  }

  async stageLocal(directory: string): Promise<AppBundle> {
    if (!noFollow || !constants.O_DIRECTORY) throw new AppContractError('CAPABILITY_UNAVAILABLE', 'Platform lacks no-follow filesystem support')
    const requested = resolve(directory)
    const initial = await fs.lstat(requested, { bigint: true })
    check(initial.isDirectory() && !initial.isSymbolicLink(), 'Local bundle root must be a real directory')
    const root = await fs.realpath(requested)
    check(same(initial, await fs.lstat(root, { bigint: true })), 'Local bundle root changed')
    const actualStore = await realLocation(this.root)
    const within = relative(root, actualStore)
    check(within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within), 'Store cannot be inside its authoring bundle')
    const first = await scanDirectory(root)
    const second = await scanDirectory(root)
    check(same(initial, await fs.lstat(requested, { bigint: true })) && canonicalAppJson(first.metadata) === canonicalAppJson(second.metadata) && canonicalAppJson(first.files) === canonicalAppJson(second.files), 'Mutable bundle changed during snapshot')
    const snapshot = validateAppBundleFiles(first.files)
    return this.persist(freezeAppBundle({ ...snapshot, source: { kind: 'local' } }))
  }
  async stageCatalog(envelope: unknown, keys: AppTrustKeys): Promise<AppBundle> {
    return this.persist(verifyAppCatalogRelease(envelope, keys))
  }
  async get(digest: string): Promise<AppBundle> {
    check(typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest), 'Invalid bundle digest')
    return this.withStorage(false, storage => this.load(digest, storage))
  }
  private async load(digest: string, storage: Storage): Promise<AppBundle> {
    let value: unknown
    try { value = await this.unseal(join(storage.directory, `${digest}.json`), storage.key) } catch (e) { if (fsCode(e) === 'ENOENT') throw new AppContractError('NOT_FOUND', 'Bundle not found'); throw e }
    check(value !== null && typeof value === 'object' && !Array.isArray(value), 'Invalid stored bundle')
    const p = value as StoredPayload
    check(Object.keys(p).length === 4 && ['format', 'digest', 'source', 'files'].every(k => Object.hasOwn(p, k)) && p.format === 1 && p.digest === digest, 'Stored bundle identity mismatch')
    check(p.source !== null && typeof p.source === 'object', 'Invalid stored provenance')
    if (p.source.kind === 'local') check(Object.keys(p.source).length === 1, 'Invalid local provenance')
    else check(p.source.kind === 'catalog' && Object.keys(p.source).length === 3 && typeof p.source.publisherId === 'string' && typeof p.source.keyId === 'string', 'Invalid catalog provenance')
    const snapshot = validateAppBundleFiles(p.files)
    check(snapshot.digest === digest, 'Stored bundle content digest mismatch')
    await this.assertRoot(storage)
    return freezeAppBundle({ ...snapshot, source: p.source })
  }
}
