import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { RadiusCliError } from './client.js'
import type { RadiusAutomationCommand } from './protocol.js'
import type { AppsDevOptions } from './apps-dev.js'

export type ParsedApps = {
  command: RadiusAutomationCommand
  dev?: AppsDevOptions
  instance?: string
  json: boolean
  jsonl: boolean
  launch: boolean
  printCliVersion: false
  timeoutMs: number
}

export const APPS_USAGE = `radius apps <command> [arguments] [options]

  list
  catalog
  manage
  describe INSTALLATION
  install PATH [--expected-digest DIGEST] [--grant REQUIREMENT_IDS] [--allow-agent-invocation true|false]
  install-catalog DIGEST [--grant REQUIREMENT_IDS] [--allow-agent-invocation true|false]
  enable|disable|remove INSTALLATION
  update INSTALLATION PATH
  dev PATH --profile PROFILE_ID [--once [--expected-digest DIGEST]]
      [--view VIEW] [--app-instance INSTANCE] [--no-open]
  grants INSTALLATION --grant REQUIREMENT_IDS [--allow-agent-invocation true|false]
  invoke INSTALLATION ACTION [--input JSON] [--app-instance INSTANCE]
      [--context HANDLE] [--idempotency-key KEY]
  run RUN_ID
  open INSTALLATION [VIEW] [--app-instance INSTANCE]
  call OPERATION --input JSON

Common: --json, --jsonl, --instance RADIUS_INSTANCE, --profile PROFILE_ID, --timeout-ms N, --launch
--input must be a JSON object. --grant is a comma-separated list of manifest
requirement IDs, NOT capability names; --grant '' revokes all grants.
--instance selects the Radius process; --app-instance selects app state.
--profile explicitly selects a host profile; otherwise the fixed startup profile is used.
invoke returns admission, not completion; run reads a receipt. open defaults to main.
Authentication and authorization belong to the host; there is no --role option.`

export const APPS_DEV_USAGE = `radius apps dev PATH --profile PROFILE_ID [options]

PATH is a local bundle directory, its radius-app.json, or an app directory whose
bundle/ child contains radius-app.json. No archives, URLs, or symlink bundle roots.
Use an explicitly chosen development profile on an already-running Radius host.
Poll host-validated content every second; review and approve each changed digest.
No grants, agent invocations, schedule enables, build hooks, or host launches.
Updates retain only unchanged grants, disable trigger bindings, and revoke old views.
Local versions are not rewritten; immutable content digests identify each reload.

  --once                     Review/install/update/inspect/open once, then exit
  --expected-digest DIGEST    Approve exactly these reviewed bytes (requires --once)
  --no-open                  Inspect without opening a view
  --view VIEW                View to open (default: main, if declared)
  --app-instance INSTANCE    Existing private app state; never created implicitly
  --profile PROFILE_ID      Required; never inferred from the startup/everyday profile
  --instance RADIUS_INSTANCE Select an already-running host
  --jsonl                    Stream review, inspection, reload and run metadata
  --json                     Same records, pretty-printed (requires --once)
  --timeout-ms N             Per-request timeout, not a run deadline

Interactive approval is required unless --once --expected-digest matches review.
Noninteractive callers can review with apps call apps.review --input '{"path":"/absolute/app"}'
using the same --profile. No --yes or automatic approval across changes.
Watch reports run status/error codes and host apps.describe availability metadata;
inspect full receipts with apps run RUN_ID --profile PROFILE_ID. It never runs actions.
Missing generation/inspection support is reported by the host, never emulated.
The same failed/declined digest is not retried until restart, even after RUN_CONFLICT
settles. Different bytes need new approval; there is no hidden action autorun.
Review polling stages immutable snapshots, including unapproved bytes; there is no
dev snapshot garbage collection. The host exposes a 64 MiB store budget, not an
aggregate review-snapshot quota. Native views have a 64-partition lifetime ceiling;
closing views does not recycle it. --no-open avoids view allocation, not disk growth.
This is a bounded developer loop, not production-ready hot reload; no cap bypass.
Ctrl-C/SIGTERM stops watching, leaving installed state and views intact. A request
already sent may still finish in the host; inspect before retrying after interruption.`

function invalid(message: string): never {
  throw new RadiusCliError('INVALID_REQUEST', message)
}

/** Parse data only. Never merge untrusted JSON into command/transport options. */
export function parseAppInput(source: string): Record<string, unknown> {
  if (Buffer.byteLength(source, 'utf8') > 128 * 1024) invalid('--input exceeds 128 KiB')
  const validText = (value: string) => {
    for (const character of value) {
      const code = character.codePointAt(0)!
      if (code >= 0xd800 && code <= 0xdfff) invalid('--input contains an unpaired Unicode surrogate')
    }
  }
  let value: unknown
  try {
    value = JSON.parse(source, (key, entry: unknown) => {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) {
        invalid('--input contains an unsafe property name')
      }
      if (typeof entry === 'number' && !Number.isFinite(entry)) invalid('--input numbers must be finite')
      validText(key)
      if (typeof entry === 'string') validText(entry)
      return entry
    })
  } catch {
    invalid('--input must be a JSON object with finite numbers, valid Unicode and safe property names')
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid('--input must be a JSON object')
  // JSON.parse accepts duplicate keys. Scan the already-valid JSON tokens to
  // reject ambiguous objects before serializing away that evidence. Strings
  // are consumed whole, so braces/colons inside app data are never syntax.
  const objects: Set<string>[] = []
  for (const token of source.matchAll(/"(?:\\.|[^"\\])*"|[{}]/g)) {
    if (token[0] === '{') { objects.push(new Set()); continue }
    if (token[0] === '}') { objects.pop(); continue }
    let after = token.index + token[0].length
    while (/\s/.test(source[after] ?? '') && after < source.length) after++
    if (source[after] !== ':') continue
    const key = JSON.parse(token[0]) as string
    const current = objects.at(-1)!
    if (current.has(key)) invalid('--input contains duplicate object keys')
    current.add(key)
  }
  const pending: { value: object; depth: number }[] = [{ value, depth: 0 }]
  while (pending.length) {
    const current = pending.pop()!
    if (current.depth > 32) invalid('--input nesting exceeds 32 levels')
    for (const entry of Object.values(current.value)) {
      if (entry !== null && typeof entry === 'object') pending.push({ value: entry, depth: current.depth + 1 })
    }
  }
  return value as Record<string, unknown>
}

const commonFlags = ['--json', '--jsonl', '--instance', '--profile', '--timeout-ms', '--launch']
const commandFlags: Record<string, readonly string[]> = {
  list: [],
  catalog: [],
  manage: [],
  describe: [],
  install: ['--grant', '--allow-agent-invocation', '--expected-digest'],
  'install-catalog': ['--grant', '--allow-agent-invocation'],
  enable: [],
  disable: [],
  remove: [],
  update: [],
  dev: ['--once', '--expected-digest', '--no-open', '--view', '--app-instance'],
  grants: ['--grant', '--allow-agent-invocation'],
  invoke: ['--input', '--app-instance', '--context', '--idempotency-key'],
  run: [],
  open: ['--app-instance'],
  call: ['--input'],
}

/** Friendly spellings are transport adapters, not an operation authorization list. */
export function parseAppsArgs(argv: string[]): ParsedApps {
  const verb = argv[0]
  if (!verb || !Object.hasOwn(commandFlags, verb)) invalid(`Unknown apps command: ${verb ?? '(missing)'}`)
  const flags = new Map<string, string | true>()
  const values: string[] = []
  const allowed = new Set([...commonFlags, ...commandFlags[verb]])
  if (verb === 'dev') allowed.delete('--launch')
  let positionalOnly = false
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!positionalOnly && arg === '--') { positionalOnly = true; continue }
    if (positionalOnly || !arg.startsWith('-')) { values.push(arg); continue }
    if (!allowed.has(arg)) invalid(`Unknown option for apps ${verb}: ${arg}`)
    if (flags.has(arg)) invalid(`Duplicate option: ${arg}`)
    if (['--json', '--jsonl', '--launch', '--once', '--no-open'].includes(arg)) { flags.set(arg, true); continue }
    const next = argv[++index]
    if (next === undefined || next.startsWith('--') || (next.length === 0 && arg !== '--grant')) {
      invalid(`${arg} requires a value`)
    }
    flags.set(arg, next)
  }
  const flag = (name: string) => flags.get(name) as string | undefined
  const count = (min: number, max = min) => {
    if (values.length < min || values.length > max || values.some((value) => !value.trim())) {
      invalid(`Invalid arguments for apps ${verb}; see radius apps --help`)
    }
  }
  const timeoutMs = Number(flag('--timeout-ms') ?? 10_000)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    invalid('--timeout-ms must be a positive integer no greater than 2147483647')
  }
  const grants = () => {
    const source = flag('--grant') ?? ''
    if (source === '') return []
    const ids = source.split(',').map((id) => id.trim())
    if (ids.some((id) => !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id))) {
      invalid('--grant must contain manifest requirement IDs (for example queueState), not capability names')
    }
    if (new Set(ids).size !== ids.length) invalid('--grant contains duplicate requirement IDs')
    return ids
  }
  const agentInvocation = () => {
    const value = flag('--allow-agent-invocation')
    if (value === undefined) return {}
    if (value !== 'true' && value !== 'false') invalid('--allow-agent-invocation must be true or false')
    return { allowAgentInvocation: value === 'true' }
  }
  const appInstance = () => flag('--app-instance') ? { instanceId: flag('--app-instance') } : {}
  let operation: string
  let input: Record<string, unknown>
  let dev: AppsDevOptions | undefined
  switch (verb) {
    case 'dev': {
      count(1)
      const profileId = flag('--profile')
      if (!profileId?.trim()) invalid('apps dev requires an explicit --profile PROFILE_ID; choose a development profile')
      const expectedDigest = flag('--expected-digest')
      if (expectedDigest && !/^[a-f0-9]{64}$/.test(expectedDigest)) invalid('--expected-digest requires a lowercase SHA-256 digest')
      if (expectedDigest && !flags.has('--once')) invalid('--expected-digest requires --once; watch needs approval for each changed digest')
      if (flags.has('--json') && !flags.has('--once')) invalid('Use --jsonl for watch output; --json requires --once')
      if (flags.has('--no-open') && (flags.has('--view') || flags.has('--app-instance'))) invalid('--no-open cannot be combined with --view or --app-instance')
      if ([flag('--view'), flag('--app-instance')].some(value => value !== undefined && !value.trim())) invalid('View and app-instance IDs must not be blank')
      dev = { path: resolve(values[0]), profileId, once: flags.has('--once'), expectedDigest,
        noOpen: flags.has('--no-open'), view: flag('--view'), appInstance: flag('--app-instance') }
      operation = 'apps.review'; input = { path: dev.path }; break
    }
    case 'list':
    case 'catalog':
    case 'manage':
      count(0); operation = `apps.${verb}`; input = {}; break
    case 'describe':
    case 'enable':
    case 'disable':
    case 'remove':
      count(1); operation = `apps.${verb}`; input = { installationId: values[0] }; break
    case 'install':
      count(1); operation = 'apps.install'
      if (flag('--expected-digest') && !/^[a-f0-9]{64}$/.test(flag('--expected-digest')!)) invalid('--expected-digest requires a lowercase SHA-256 digest')
      input = { path: resolve(values[0]), grants: grants(), ...agentInvocation(), ...(flag('--expected-digest') ? { expectedDigest: flag('--expected-digest') } : {}) }; break
    case 'install-catalog':
      count(1)
      if (!/^[a-f0-9]{64}$/.test(values[0])) invalid('install-catalog requires a lowercase SHA-256 digest')
      operation = 'apps.installFromCatalog'
      input = { digest: values[0], grants: grants(), ...agentInvocation() }; break
    case 'update':
      count(2); operation = 'apps.update'
      input = { installationId: values[0], path: resolve(values[1]) }; break
    case 'grants':
      count(1)
      if (!flags.has('--grant')) invalid('apps grants requires --grant; use --grant \'\' to revoke all')
      operation = 'apps.grants'
      input = { installationId: values[0], grants: grants(), ...agentInvocation() }; break
    case 'invoke':
      count(2); operation = 'apps.invoke'
      input = {
        installationId: values[0], action: values[1], ...appInstance(),
        input: parseAppInput(flag('--input') ?? '{}'),
        idempotencyKey: flag('--idempotency-key') ?? randomUUID(),
        ...(flag('--context') ? { contextHandle: flag('--context') } : {}),
      }; break
    case 'run':
      count(1); operation = 'runs.get'; input = { runId: values[0] }; break
    case 'open':
      count(1, 2); operation = 'views.open'
      input = { installationId: values[0], view: values[1] ?? 'main', ...appInstance() }; break
    case 'call':
      count(1)
      if (!/^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/.test(values[0])) invalid('Expected a namespaced operation such as instances.create')
      if (!flags.has('--input')) invalid('apps call requires --input JSON')
      operation = values[0]; input = parseAppInput(flag('--input')!); break
    default:
      return invalid(`Unknown apps command: ${verb}`)
  }
  return {
    command: { resource: 'apps', verb: 'call', options: { operation, input, ...(flag('--profile') ? { profileId: flag('--profile') } : {}) } },
    ...(dev ? { dev } : {}),
    instance: flag('--instance'),
    json: flags.has('--json'),
    jsonl: flags.has('--jsonl'),
    launch: flags.has('--launch'),
    printCliVersion: false,
    timeoutMs,
  }
}
