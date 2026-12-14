import { app } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  amikaBinary,
  amikaTokenDirectory,
  clearRadiusAmikaToken,
  addRemoteMachine,
  listRemoteMachines,
  radiusAmikaToken,
  radiusAmikaTokenExpiry,
  radiusAmikaTokenOwner,
  saveRadiusAmikaToken,
} from '@sandbox-technologies/radius-cli/machines'

import { amikaControlPlaneUrl, createCloudAgentsClient } from '@main/lib/cloud-agents/client'
import { createAmikaAccess, type AmikaAccess } from '@main/lib/remote-macs/amika-access'
import { ensureAmikaClientKey } from '@main/lib/remote-macs/amika-client-key'
import { AMIKA_API_BASE_URL, amikaHostOwner, amikaHostname, ensureAmikaHost, setAmikaHostOwner, stopAmikaHost } from '@main/lib/remote-macs/amika-host'
import { syncAmikaLoginAgent } from '@main/lib/remote-macs/amika-login'
import { installBundledAmikaTools, type AmikaTools } from '@main/lib/remote-macs/amika-tools'
import { getWorkOSAuthAccessToken, getWorkOSAuthSession, isWorkOSAuthConfigured } from '@main/lib/workos-auth'

let access: AmikaAccess | null = null
let tools: AmikaTools | null = null
let upkeep: ReturnType<typeof setInterval> | null = null
let quickCheck: ReturnType<typeof setInterval> | null = null
let upkeepRunning = false
let quickCheckRunning = false
/** This Mac's name on Amika, once the full check has looked it up. */
let knownName: string | null = null
let keyRegistered = false

const AMIKA_UPKEEP_INTERVAL_MS = 5 * 60_000

// Poll only for discovery. Amika pushes SSH keys to running rigs itself.
const AMIKA_QUICK_CHECK_INTERVAL_MS = 2_000

/**
 * Whether this Mac lets the person's other Macs reach it. On for everyone
 * signed in to Radius; `RADIUS_AMIKA_HOST=0` keeps a Mac unreachable.
 */
function hostsThisMac(): boolean {
  return process.env.RADIUS_AMIKA_HOST !== '0'
}

/**
 * A label for the account signed in to Radius, or null when nobody is. A hash,
 * so the account's ID is not written beside the token.
 */
async function signedInAccount(): Promise<string | null> {
  try {
    const session = await getWorkOSAuthSession()
    const id = session.authenticated ? session.user?.id : null
    return id ? createHash('sha256').update(`radius-amika-owner:v1:${id}`).digest('hex').slice(0, 32) : null
  } catch {
    return null
  }
}

function hostHome(): string {
  return join(amikaTokenDirectory(), 'host')
}

/**
 * The Radius binary to run Node with. On macOS that is the background helper:
 * the main binary would show the daemon in the Dock as an app that never opens.
 */
function nodeExecutable(): string {
  const helper = (process as NodeJS.Process & { helperExecPath?: string }).helperExecPath
  return process.platform === 'darwin' && helper && existsSync(helper) ? helper : process.execPath
}

function runHostd(args: string[], env: Record<string, string>, stdin?: string): Promise<{ code: number; output: string }> {
  // Amika's daemon is plain JavaScript: Radius runs it on its own Node, so none needs installing.
  const entry = tools?.hostdEntry
  if (!entry) return Promise.resolve({ code: 127, output: 'the bundled host daemon is missing' })
  return runWithToken(nodeExecutable(), [entry, ...args], { ...env, ELECTRON_RUN_AS_NODE: '1' }, stdin)
}

/**
 * Host work (setting up, starting, stopping) runs one piece at a time, in the
 * order asked: a sign-out never overtakes a start that was already under way.
 */
let hostWork: Promise<void> = Promise.resolve()
function serially(work: () => Promise<void>): Promise<void> {
  const next = hostWork.then(work, work)
  hostWork = next.catch(() => {})
  return next
}

/** Bumped on every sign-in change: upkeep started before it gives up instead of starting a host. */
let accountEpoch = 0

/** Makes this Mac unreachable again: for sign-out, and before another account takes it over. */
function stopHosting(): Promise<void> {
  return serially(stopHostingNow)
}

function updateLoginAgent(account: string | null): void {
  // Development and isolated test profiles must not register a system login item.
  if (process.platform !== 'darwin' || !app.isPackaged || process.env.RADIUS_HOME?.trim()) return
  try {
    syncAmikaLoginAgent(join(homedir(), 'Library', 'LaunchAgents'), account && tools?.hostdEntry
      ? { home: hostHome(), account, executable: nodeExecutable(), entry: tools.hostdEntry }
      : null)
  } catch {
    console.warn('[amika-access] could not update the macOS login item')
  }
}

async function stopHostingNow(): Promise<void> {
  updateLoginAgent(null)
  try {
    await stopAmikaHost({ home: hostHome(), run: (args, options) => runHostd(args, options.env, options.stdin) })
  } catch (error) {
    console.warn('[amika-access] could not stop hosting:', error instanceof Error ? error.message : String(error))
  }
}

function bundledAmikaRoot(): string {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  return app.isPackaged && resourcesPath ? join(resourcesPath, 'amika') : resolve(app.getAppPath(), 'resources', 'amika')
}

function heldToken(): string | null {
  const held = radiusAmikaToken()
  if (held.state !== 'ready') return null
  try {
    return readFileSync(held.path, 'utf8').trim() || null
  } catch {
    return null
  }
}

function runWithToken(program: string, args: string[], env: Record<string, string>, stdin?: string): Promise<{ code: number; output: string }> {
  return new Promise((done) => {
    // Personal Amika credentials must never override the Radius account or enrollment.
    const inherited = { ...process.env }
    delete inherited.AMIKA_API_KEY
    delete inherited.AMIKA_HOSTD_API_KEY
    const child = spawn(program, args, { env: { ...inherited, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
    let output = ''
    const collect = (chunk: Buffer) => { output = (output + chunk.toString('utf8')).slice(-8_192) }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.stdin.on('error', () => {})
    child.stdin.end(stdin ?? '')
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000)
    child.on('error', (error) => { clearTimeout(timer); done({ code: 127, output: error.message }) })
    child.on('close', (code) => { clearTimeout(timer); done({ code: code ?? 1, output }) })
  })
}

function computerName(): Promise<string> {
  return new Promise((done) => {
    execFile('/usr/sbin/scutil', ['--get', 'LocalHostName'], { timeout: 5_000 }, (error, stdout) => {
      done(!error && stdout.trim() ? stdout.trim() : hostname())
    })
  })
}

/**
 * Adds the person's other Macs here, so they show up without being added by
 * hand. A Mac that cannot be reached yet is tried again on the next check.
 */
/**
 * Amika Macs this app already reaches another way (ssh config), so it stops
 * asking. Forgotten whenever the machine list changes: removing the ssh entry
 * lets the Amika route be added on the next check.
 */
const reachedAnotherWay = new Set<string>()
let reachedAnotherWayFor = ''

async function addOtherMacs(token: string, thisMac: string, warn: (what: string) => void): Promise<void> {
  const epoch = accountEpoch
  const response = await fetch(`${AMIKA_API_BASE_URL}/rigs`, {
    headers: { authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) return
  const listed = await response.json() as unknown
  const rigs = (Array.isArray(listed) ? listed : []) as Array<{ name?: unknown; provider?: unknown; status?: unknown }>
  const known = new Set(listRemoteMachines().map((machine) => machine.target))
  const knownKey = [...known].sort().join('\n')
  if (knownKey !== reachedAnotherWayFor) {
    reachedAnotherWay.clear()
    reachedAnotherWayFor = knownKey
  }
  for (const rig of rigs) {
    // Only Macs: a rig on one of the person's own machines, running now.
    if (typeof rig.name !== 'string' || rig.provider !== 'amika-hostd' || rig.status !== 'running') continue
    const target = `amika:${rig.name}`
    if (rig.name === thisMac || known.has(target) || reachedAnotherWay.has(target)) continue
    if (epoch !== accountEpoch) return
    const added = await addRemoteMachine({ target })
    // Already one of this Mac's machines through ssh: that route stays, and it is not tried again.
    if (!added.ok && added.kind === 'already_added') reachedAnotherWay.add(target)
    else if (!added.ok) warn(`could not add ${rig.name} yet: ${added.message}`)
  }
}

// Tunnel recovery depends on the signed-in owner, independently of token renewal.
async function keepAmikaWorking(): Promise<void> {
  if (upkeepRunning) return
  upkeepRunning = true
  const epoch = accountEpoch
  try {
    const account = await signedInAccount()
    const name = amikaHostname(await computerName())
    if (!account || epoch !== accountEpoch) return
    knownName = name
    const warn = (what: string) => console.warn(`[amika-access] ${what}`)
    const token = radiusAmikaTokenOwner() === account ? heldToken() : null
    if (token && !keyRegistered) {
      const registered = await ensureAmikaClientKey({
        name,
        amika: (args) => runWithToken(amikaBinary(), args, { AMIKA_API_KEY: token }),
      })
      if (epoch !== accountEpoch) return
      keyRegistered = registered
      if (token && !keyRegistered) warn("could not register this Mac's key with Amika")
    }
    await serially(async () => {
      if (epoch !== accountEpoch) return
      const owner = amikaHostOwner(hostHome())
      if (existsSync(hostHome()) && (!hostsThisMac() || owner !== account)) await stopHostingNow()
      if (!hostsThisMac() || !tools?.hostdEntry || epoch !== accountEpoch) return
      if (owner !== account) {
        if (!token || heldToken() !== token || amikaHostOwner(hostHome())) return
        // Label even a partial setup, so it cannot be resumed by another account.
        setAmikaHostOwner(hostHome(), account)
      }
      const result = await ensureAmikaHost({
        account,
        token: () => (epoch === accountEpoch ? token : null),
        home: hostHome(),
        hostname: name,
        amikad: tools.amikad ? { path: tools.amikad, version: tools.versions.amikad } : null,
        fetch,
        log: (message) => warn(`host: ${message}`),
        run: (args, options) => runHostd(args, options.env, options.stdin),
      })
      if (epoch !== accountEpoch) return
      if (result === 'ready') updateLoginAgent(account)
      if (result === 'failed') warn('this Mac could not be made reachable')
    })
    if (!token || epoch !== accountEpoch) return
    await addOtherMacs(token, name, warn)
  } catch (error) {
    console.warn('[amika-access] upkeep failed:', error instanceof Error ? error.message : String(error))
  } finally {
    upkeepRunning = false
  }
}

async function checkQuickly(): Promise<void> {
  if (upkeepRunning || quickCheckRunning || !knownName) return
  const token = heldToken()
  if (!token) return
  quickCheckRunning = true
  try {
    await addOtherMacs(token, knownName, (what) => console.warn(`[amika-access] ${what}`))
  } catch (error) {
    console.warn('[amika-access] Mac discovery failed:', error instanceof Error ? error.message : String(error))
  } finally {
    quickCheckRunning = false
  }
}

/**
 * Starts keeping this Mac signed in to Amika as the person signed in to
 * Radius, when the control plane is configured. Runs in the background and
 * never opens a sign-in window: a Mac that is signed out simply has no token.
 */
export function startAmikaAccess(): void {
  if (access) return
  // Hosted services stay off in a build without hosted sign-in (local-first / zero-env builds).
  const baseUrl = amikaControlPlaneUrl(process.env, { signInConfigured: isWorkOSAuthConfigured() })
  if (!baseUrl && (!isWorkOSAuthConfigured() || !app.isPackaged)) return
  if (!baseUrl || !hostsThisMac()) updateLoginAgent(null)
  if (!baseUrl && !existsSync(hostHome())) return
  try {
    // Before anything needs them: the Radius CLI in a terminal uses this copy of Amika's CLI too.
    tools = installBundledAmikaTools({ bundledRoot: bundledAmikaRoot(), radiusHome: dirname(amikaTokenDirectory()) })
  } catch (error) {
    console.warn('[amika-access] could not install the bundled Amika tools:', error instanceof Error ? error.message : String(error))
  }
  if (!baseUrl) {
    if (tools?.hostdEntry) void stopHosting()
    return
  }
  const client = createCloudAgentsClient({ baseUrl, getWorkOSAccessToken: getWorkOSAuthAccessToken })
  access = createAmikaAccess({
    mint: (signal) => client.mintAmikaPrincipalToken(signal),
    // Everyone signed in gets one: it is what lets their Macs find and reach each other.
    wanted: () => true,
    expiry: radiusAmikaTokenExpiry,
    account: signedInAccount,
    owner: radiusAmikaTokenOwner,
    save: saveRadiusAmikaToken,
    clear: clearRadiusAmikaToken,
    onError: (error) => {
      console.warn('[amika-access] could not renew access to other Macs:', error instanceof Error ? error.message : String(error))
    },
  })
  access.start()
  const tick = () => {
    const epoch = accountEpoch
    void access?.refresh().then((outcome) => {
      if (epoch === accountEpoch) void afterRefresh(outcome)
    })
  }
  tick()
  upkeep = setInterval(tick, AMIKA_UPKEEP_INTERVAL_MS)
  upkeep.unref?.()
  quickCheck = setInterval(() => { void checkQuickly() }, AMIKA_QUICK_CHECK_INTERVAL_MS)
  quickCheck.unref?.()
}

async function afterRefresh(outcome: string): Promise<void> {
  // Signed out: this Mac stops being reachable as the last account's.
  if (outcome === 'signed_out') await stopHosting()
  else await keepAmikaWorking()
}

/**
 * Someone signed in, signed out, or switched account. The last account's
 * token is dropped at once and the Mac is handed to whoever is signed in now.
 */
export function amikaAccountChanged(): void {
  accountEpoch += 1
  // Another account's Macs are judged afresh.
  reachedAnotherWay.clear()
  if (!access) return
  keyRegistered = false
  knownName = null
  const epoch = accountEpoch
  void access.accountChanged().then(async (outcome) => {
    if (epoch !== accountEpoch) return
    const account = await signedInAccount()
    if (epoch !== accountEpoch) return
    if (outcome !== 'signed_out' && amikaHostOwner(hostHome()) !== account) await stopHosting()
    if (epoch === accountEpoch) await afterRefresh(outcome)
  })
}

export function stopAmikaAccess(): void {
  if (upkeep) clearInterval(upkeep)
  upkeep = null
  if (quickCheck) clearInterval(quickCheck)
  quickCheck = null
  access?.stop()
  access = null
}
