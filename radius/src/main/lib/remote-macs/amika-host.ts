/**
 * Makes this Mac reachable from the person's other Macs, through Amika.
 *
 * Runs Amika's host daemon (bundled with the app) as the person signed in to
 * Radius, then makes sure the one bare-metal rig that stands for this Mac
 * exists. Everything the daemon writes stays under Radius's own folder, apart
 * from any amika-hostd the person installed themselves.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export type AmikaHostResult = 'ready' | 'no_token' | 'unsupported' | 'failed'

export interface AmikaHostCommandResult {
  code: number
  output: string
}

export interface AmikaHostDeps {
  /** The signed-in person's Amika token, or null when Radius holds none. */
  token: () => string | null
  /** Runs the host daemon's command line; `stdin` is written and closed. */
  run: (args: string[], options: { env: Record<string, string>; stdin?: string }) => Promise<AmikaHostCommandResult>
  fetch: typeof fetch
  /** `<radiusHome>/amika/host`: the daemon's settings, state and amikad. */
  home: string
  /** This Mac's name in Amika: lowercase letters, digits, hyphens and dots. */
  hostname: string
  /** The bundled amikad and its version, placed where the daemon looks first. */
  amikad: { path: string; version: string } | null
  apiBaseUrl?: string
  /** Hashed Radius account. Recovery is restricted to this account's enrollment. */
  account: string
  /** `process.platform`, for tests. */
  platform?: NodeJS.Platform
  log?: (message: string) => void
}

export const AMIKA_API_BASE_URL = 'https://app.amika.dev/api/v0beta1'

/** A Mac's name as Amika accepts it. */
export function amikaHostname(computerName: string): string {
  const name = computerName
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\.local$/u, '')
    .replace(/[^a-z0-9.-]+/gu, '-')
    .replace(/^[-.]+|[-.]+$/gu, '')
    .slice(0, 48)
  return name || 'mac'
}

/** The daemon's environment: its own folders, and secrets kept in files only it can read. */
export function amikaHostEnvironment(home: string): Record<string, string> {
  return {
    AMIKA_HOSTD_HOME: join(home, 'data'),
    AMIKA_HOSTD_SECRET_STORE: 'file',
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_STATE_HOME: join(home, 'state'),
  }
}

function placeAmikad(deps: AmikaHostDeps): void {
  if (!deps.amikad || !existsSync(deps.amikad.path)) return
  const target = join(deps.home, 'data', 'amikad', deps.amikad.version, 'amikad')
  if (existsSync(target)) return
  mkdirSync(dirname(target), { mode: 0o700, recursive: true })
  const temporary = `${target}.${process.pid}.tmp`
  cpSync(deps.amikad.path, temporary)
  chmodSync(temporary, 0o755)
  renameSync(temporary, target)
}

interface AmikaRecord { id: string; hostname?: string; name?: string; host_id?: string; provider?: string }

async function api<T>(deps: Pick<AmikaHostDeps, 'apiBaseUrl' | 'fetch'>, token: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const response = await deps.fetch(`${deps.apiBaseUrl ?? AMIKA_API_BASE_URL}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(`Amika ${init.method ?? 'GET'} ${path} returned HTTP ${response.status}`)
  const text = await response.text()
  return (text ? JSON.parse(text) : null) as T
}

function records(value: unknown): AmikaRecord[] {
  const list = Array.isArray(value) ? value : (value as { items?: unknown; data?: unknown } | null)?.items ?? (value as { data?: unknown } | null)?.data
  return Array.isArray(list) ? list.filter((entry): entry is AmikaRecord => typeof entry?.id === 'string') : []
}

export function hasTunnelEnrollment(home: string): boolean {
  const config = join(home, 'config', 'amika-hostd')
  return ['config.toml', 'tunnel-enrolment.json', 'attachment-credential'].every((file) => existsSync(join(config, file)))
}

/**
 * Starts the daemon if it is not running and creates this Mac's rig if it has
 * none. Safe to call on every launch: a Mac that is already reachable is left
 * alone.
 */
export async function ensureAmikaHost(deps: AmikaHostDeps): Promise<AmikaHostResult> {
  if ((deps.platform ?? process.platform) !== 'darwin') return 'unsupported'
  const token = deps.token()
  const owner = amikaHostOwner(deps.home)
  if (owner && owner !== deps.account) return 'failed'
  const enrolled = owner === deps.account && hasTunnelEnrollment(deps.home)
  if (!token && !enrolled) return 'no_token'
  const log = deps.log ?? (() => {})
  const env = amikaHostEnvironment(deps.home)
  // The token never appears in a command line or in a log: only in the child's environment.
  const redact = (text: string) => (token ? text.replaceAll(token, '[token]') : text)
    .replaceAll(deps.home, '[host]')
    .replace(/amk_[\w.-]+|Bearer\s+\S+|[\w+/=-]{32,}/giu, '[redacted]')
    .replace(/((?:secret[_ -]?key|api[_ -]?key|attachment[_ -]?credential|token)\s*[:=]\s*)[^\r\n]+/giu, '$1[redacted]')
    .trim().slice(-600)
  const failure = (command: string, result: AmikaHostCommandResult): AmikaHostResult => {
    log(`${command} failed (exit ${result.code}): ${redact(result.output)}`)
    return 'failed'
  }
  try {
    for (const folder of ['config', 'state', 'data']) mkdirSync(join(deps.home, folder), { mode: 0o700, recursive: true })
    placeAmikad(deps)

    const config = join(deps.home, 'config', 'amika-hostd')
    // Earlier versions piped a short-lived token into setup, which saved it.
    // A stale key takes precedence over the stored tunnel credential in hostd.
    rmSync(join(config, 'api-key'), { force: true })
    const status = await deps.run(['status'], { env })
    if (status.code !== 0 && status.code !== 3) return failure('status', status)
    if (status.code === 3) {
      if (!existsSync(join(config, 'config.toml'))) {
        if (!token) return 'no_token'
        const setup = await deps.run(
          ['setup', '--non-interactive', '--hostname', deps.hostname, '--enable', 'bare_metal', '--disable', 'smol'],
          { env: { ...env, AMIKA_HOSTD_API_KEY: token } },
        )
        if (setup.code !== 0) return failure('setup', setup)
      }
      // Keep live rigs intact through upgrades. The next natural start uses the new daemon.
      let up = enrolled ? await deps.run(['up'], { env }) : null
      if (up?.code !== 0 && token && deps.token() === token) {
        up = await deps.run(['up'], { env: { ...env, AMIKA_HOSTD_API_KEY: token } })
      }
      if (!up) return 'no_token'
      if (up.code !== 0) return failure('up', up)
    }
    if (!token || deps.token() !== token) return 'ready'

    const host = records(await api(deps, token, '/hosts')).find((entry) => entry.hostname === deps.hostname)
    if (!host) {
      log('started, but Amika does not list this Mac yet')
      return 'failed'
    }
    const rigs = records(await api(deps, token, '/rigs'))
    const rig = rigs.find((entry) => entry.host_id === host.id || entry.name === deps.hostname)
    if (!rig) {
      // `amika rig create` sends fields an end-user may not set, so ask Amika directly.
      await api(deps, token, '/rigs', { method: 'POST', body: { name: deps.hostname, host_id: host.id, runtime: 'bare_metal' } })
    }
    return 'ready'
  } catch (error) {
    log(redact(error instanceof Error ? error.message : String(error)))
    return 'failed'
  }
}

/**
 * Stops this Mac being reachable and forgets whose it was: the daemon is
 * stopped and its registration removed, so the next person to sign in sets it
 * up as theirs. Used on sign-out and when a different account signs in. The
 * installed amikad is kept.
 */
export async function stopAmikaHost(deps: Pick<AmikaHostDeps, 'home' | 'run'>): Promise<void> {
  if (!existsSync(deps.home)) return
  try {
    await deps.run(['down'], { env: amikaHostEnvironment(deps.home) })
  } finally {
    for (const folder of ['config', 'state']) rmSync(join(deps.home, folder), { force: true, recursive: true })
    rmSync(join(deps.home, 'owner'), { force: true })
  }
}

/** The account this Mac's daemon was set up for, or null. */
export function amikaHostOwner(home: string): string | null {
  try {
    return readFileSync(join(home, 'owner'), 'utf8').trim() || null
  } catch {
    return null
  }
}

export function setAmikaHostOwner(home: string, owner: string): void {
  mkdirSync(home, { mode: 0o700, recursive: true })
  writeFileSync(join(home, 'owner'), `${owner}\n`, { mode: 0o600 })
}
