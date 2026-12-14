import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  watch,
  type FSWatcher,
} from 'node:fs'
import path from 'node:path'

import { parse, stringify, type TomlTable } from 'smol-toml'

import { writeUtf8Atomic } from '@main/lib/encoding/safe-utf8'
import {
  captureSettingsWatcherFailure,
  settingsWatcherFailureDiagnostics,
} from '@main/lib/observability/settings-watcher-failure'
import {
  DEFAULT_PROJECT_SETTINGS,
  PROJECT_SETTINGS_SCHEMA_URL,
  type BrowserShellProjectSettingsOpenFileRequest,
  type BrowserShellProjectSettingsOpenFileResponse,
  type BrowserShellProjectSettingsResponse,
  type BrowserShellProjectSettingsUpdateLocalRequest,
  type ProjectEnvironmentVariable,
  type ProjectRunScript,
  type ProjectSettingsDiagnostic,
  type ProjectSettingsFieldSources,
  type ProjectSettingsLayerName,
  type ProjectSettingsSnapshot,
  type ProjectSettingsState,
} from '@shared/project-settings/contracts'

const PROJECT_SETTINGS_DIRECTORY = '.radius'
const SHARED_SETTINGS_FILE = 'settings.toml'
const LOCAL_SETTINGS_FILE = 'settings.local.toml'
const SETTINGS_VERSION = 1
const WATCH_DEBOUNCE_MS = 150
const GIT_EXCLUDE_TIMEOUT_MS = 5_000

const SETTINGS_FILE_HEADER = `"$schema" = "${PROJECT_SETTINGS_SCHEMA_URL}"
version = ${SETTINGS_VERSION}`

const SHARED_SETTINGS_TEMPLATE = `# Shared project settings for Radius.
# Keep machine-specific values and secrets in .radius/settings.local.toml.
${SETTINGS_FILE_HEADER}

[environment.variables]

[files]
include = []

[git]
# base_ref = "origin/main"
remote = "origin"
delete_branch_on_archive = false
push_auto_setup_remote = true

[scripts]
# setup = "pnpm install"
# archive = ""

# [scripts.run.dev]
# name = "Development server"
# command = "pnpm dev"
`

type ParsedLayer = {
  diagnostics: ProjectSettingsDiagnostic[]
  exists: boolean
  path: string
  present: Set<string>
  settings: ProjectSettingsState
  source: string
  unsetEnvironment: Set<string>
}

type ProjectSettingsWatcher = Pick<FSWatcher, 'close' | 'on' | 'unref'>
type ProjectSettingsWatchFactory = (
  directory: string,
  listener: (eventType: string, fileName: string | Buffer | null) => void,
) => ProjectSettingsWatcher
type ProjectSettingsWatchEntry = { debounce: NodeJS.Timeout | null; watcher: ProjectSettingsWatcher }
type ProjectSettingsGitExec = (
  file: string,
  args: readonly string[],
  options: ExecFileSyncOptionsWithStringEncoding,
) => string

const defaultProjectSettingsWatchFactory: ProjectSettingsWatchFactory = (directory, listener) =>
  watch(directory, listener)
const defaultProjectSettingsGitExec: ProjectSettingsGitExec = (file, args, options) =>
  execFileSync(file, args, options)

const watchers = new Map<string, ProjectSettingsWatchEntry>()
const changeListeners = new Set<(projectPath: string) => void>()
let createProjectSettingsWatcher = defaultProjectSettingsWatchFactory
let runProjectSettingsGit = defaultProjectSettingsGitExec

function cloneDefaults(): ProjectSettingsState {
  return structuredClone(DEFAULT_PROJECT_SETTINGS)
}

function recordValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function isDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory()
  } catch {
    return false
  }
}

function resolveProjectPath(projectPath: string): string {
  const candidate = projectPath.trim()
  if (!candidate || !path.isAbsolute(candidate) || !isDirectory(candidate)) {
    throw new Error('Project folder was not found.')
  }
  return realpathSync.native(candidate)
}

export function projectSettingsPaths(projectPath: string): {
  directory: string
  local: string
  projectPath: string
  shared: string
} {
  const resolved = resolveProjectPath(projectPath)
  const directory = path.join(resolved, PROJECT_SETTINGS_DIRECTORY)
  return {
    directory,
    local: path.join(directory, LOCAL_SETTINGS_FILE),
    projectPath: resolved,
    shared: path.join(directory, SHARED_SETTINGS_FILE),
  }
}

function environmentVariablesFromTable(
  value: unknown,
  secret: boolean,
  layer: ProjectSettingsLayerName,
  present: Set<string>,
): ProjectEnvironmentVariable[] {
  return Object.entries(recordValue(value)).flatMap(([rawName, rawValue]) => {
    const name = rawName.trim()
    if (!name || typeof rawValue !== 'string') return []
    present.add(`environment.${name}`)
    return [{
      id: `${layer}:${secret ? 'secret' : 'variable'}:${name}`,
      name,
      secret,
      value: rawValue,
    }]
  })
}

function runScriptsFromTable(
  value: unknown,
  present: Set<string>,
): ProjectRunScript[] {
  return Object.entries(recordValue(value)).flatMap(([rawId, rawValue]) => {
    const id = rawId.trim()
    const row = recordValue(rawValue)
    const command = stringValue(row.command).trim()
    const hidden = row.hide === true
    if (!id || (!command && !hidden)) return []
    present.add(`scripts.run.${id}`)
    return [{
      command,
      hidden,
      id,
      name: stringValue(row.name).trim() || id.replace(/[-_]+/g, ' '),
    }]
  })
}

function parseSettingsFile(filePath: string, layer: ProjectSettingsLayerName): ParsedLayer {
  const settings = cloneDefaults()
  const diagnostics: ProjectSettingsDiagnostic[] = []
  const present = new Set<string>()
  const unsetEnvironment = new Set<string>()
  if (!existsSync(filePath)) {
    return { diagnostics, exists: false, path: filePath, present, settings, source: '', unsetEnvironment }
  }

  let source = ''
  try {
    source = readFileSync(filePath, 'utf8')
    const root = recordValue(parse(source))
    const version = root.version
    if (version !== undefined && version !== SETTINGS_VERSION) {
      diagnostics.push({ layer, message: `Unsupported project settings version: ${String(version)}` })
    }

    const environment = recordValue(root.environment)
    if (layer === 'local' && Array.isArray(environment.unset)) {
      for (const value of environment.unset) {
        if (typeof value !== 'string' || !value.trim()) continue
        unsetEnvironment.add(value.trim())
        present.add(`environment.${value.trim()}`)
      }
    }
    const regularVariables = environmentVariablesFromTable(
      environment.variables,
      false,
      layer,
      present,
    )
    const secretVariables = layer === 'local'
      ? environmentVariablesFromTable(environment.secrets, true, layer, present)
      : []
    if (layer === 'shared' && Object.keys(recordValue(environment.secrets)).length > 0) {
      diagnostics.push({
        layer,
        message: 'Shared settings cannot contain environment.secrets; move them to settings.local.toml.',
      })
    }
    settings.environmentVariables = [...regularVariables, ...secretVariables]

    const files = recordValue(root.files)
    if (Array.isArray(files.include)) {
      present.add('files.include')
      settings.filesToCopy = files.include
        .filter((value): value is string => typeof value === 'string')
        .map((value) => value.trim())
        .filter(Boolean)
    }

    const git = recordValue(root.git)
    if (typeof git.base_ref === 'string') {
      present.add('git.baseRef')
      settings.git.baseRef = git.base_ref.trim()
    }
    if (typeof git.remote === 'string') {
      present.add('git.remote')
      settings.git.remote = git.remote.trim() || DEFAULT_PROJECT_SETTINGS.git.remote
    }
    if (typeof git.delete_branch_on_archive === 'boolean') {
      present.add('git.deleteBranchOnArchive')
      settings.git.deleteBranchOnArchive = git.delete_branch_on_archive
    }
    if (typeof git.push_auto_setup_remote === 'boolean') {
      present.add('git.pushAutoSetupRemote')
      settings.git.pushAutoSetupRemote = git.push_auto_setup_remote
    }

    const scripts = recordValue(root.scripts)
    if (typeof scripts.setup === 'string') {
      present.add('scripts.setup')
      settings.scripts.setup = scripts.setup
    }
    if (typeof scripts.archive === 'string') {
      present.add('scripts.archive')
      settings.scripts.archive = scripts.archive
    }
    settings.scripts.runScripts = runScriptsFromTable(scripts.run, present)
  } catch (error) {
    diagnostics.push({
      layer,
      message: error instanceof Error ? error.message : String(error),
    })
  }

  return { diagnostics, exists: true, path: filePath, present, settings, source, unsetEnvironment }
}

function mergeLayers(
  shared: ParsedLayer,
  local: ParsedLayer,
): { effective: ProjectSettingsState; sources: ProjectSettingsFieldSources } {
  const effective = cloneDefaults()
  const sources: ProjectSettingsFieldSources = {}
  const sourceFor = (key: string): ProjectSettingsLayerName | 'default' =>
    local.present.has(key) ? 'local' : shared.present.has(key) ? 'shared' : 'default'

  const sharedVariables = new Map(shared.settings.environmentVariables.map((row) => [row.name, row]))
  const localVariables = new Map(local.settings.environmentVariables.map((row) => [row.name, row]))
  const environmentVariableNames = new Set([
    ...sharedVariables.keys(),
    ...localVariables.keys(),
  ])
  effective.environmentVariables = []
  for (const name of environmentVariableNames) {
    if (local.unsetEnvironment.has(name)) continue
    const row = localVariables.get(name) ?? sharedVariables.get(name)
    if (!row) continue
    sources[`environment.${name}`] = localVariables.has(name) ? 'local' : 'shared'
    effective.environmentVariables.push({ ...row, id: `effective:${name}` })
  }

  effective.filesToCopy = local.present.has('files.include')
    ? [...local.settings.filesToCopy]
    : shared.present.has('files.include')
      ? [...shared.settings.filesToCopy]
      : []
  sources['files.include'] = sourceFor('files.include')

  for (const key of [
    'baseRef',
    'remote',
    'deleteBranchOnArchive',
    'pushAutoSetupRemote',
  ] as const) {
    const pathKey = `git.${key}`
    effective.git[key] = local.present.has(pathKey)
      ? local.settings.git[key] as never
      : shared.present.has(pathKey)
        ? shared.settings.git[key] as never
        : DEFAULT_PROJECT_SETTINGS.git[key] as never
    sources[pathKey] = sourceFor(pathKey)
  }

  for (const key of ['setup', 'archive'] as const) {
    const pathKey = `scripts.${key}`
    effective.scripts[key] = local.present.has(pathKey)
      ? local.settings.scripts[key]
      : shared.present.has(pathKey)
        ? shared.settings.scripts[key]
        : DEFAULT_PROJECT_SETTINGS.scripts[key]
    sources[pathKey] = sourceFor(pathKey)
  }

  const sharedScripts = new Map(shared.settings.scripts.runScripts.map((row) => [row.id, row]))
  const localScripts = new Map(local.settings.scripts.runScripts.map((row) => [row.id, row]))
  effective.scripts.runScripts = Array.from(new Set([
    ...sharedScripts.keys(),
    ...localScripts.keys(),
  ])).flatMap((id): ProjectRunScript[] => {
    const row = localScripts.get(id) ?? sharedScripts.get(id)
    sources[`scripts.run.${id}`] = localScripts.has(id) ? 'local' : 'shared'
    return row && !row.hidden ? [{ ...row }] : []
  })

  return { effective, sources }
}

function revisionFor(shared: ParsedLayer, local: ParsedLayer): string {
  return createHash('sha256')
    .update(shared.source)
    .update('\0')
    .update(local.source)
    .digest('hex')
}

function emitProjectSettingsChanged(projectPath: string): void {
  for (const listener of changeListeners) listener(projectPath)
}

export function onProjectSettingsChanged(listener: (projectPath: string) => void): () => void {
  changeListeners.add(listener)
  return () => changeListeners.delete(listener)
}

function ensureWatcher(projectPath: string, directory: string): void {
  if (watchers.has(projectPath)) return
  if (!isDirectory(directory)) return
  let entry: ProjectSettingsWatchEntry | null = null
  try {
    const watcher = createProjectSettingsWatcher(directory, (_event, fileName) => {
      if (fileName !== SHARED_SETTINGS_FILE && fileName !== LOCAL_SETTINGS_FILE) return
      if (entry?.debounce) clearTimeout(entry.debounce)
      if (entry) {
        entry.debounce = setTimeout(() => emitProjectSettingsChanged(projectPath), WATCH_DEBOUNCE_MS)
      }
    })
    entry = {
      debounce: null as NodeJS.Timeout | null,
      watcher,
    }
    watchers.set(projectPath, entry)
    watcher.on('error', (error) => {
      if (entry && watchers.get(projectPath) === entry) {
        closeProjectSettingsWatcher(projectPath, entry)
      }
      console.warn(
        '[project-settings] File watcher failed; live reload disabled',
        settingsWatcherFailureDiagnostics(error),
      )
      captureSettingsWatcherFailure('project-settings', error)
    })
    watcher.unref()
  } catch (error) {
    if (entry) closeProjectSettingsWatcher(projectPath, entry)
    captureSettingsWatcherFailure('project-settings', error)
    // Reading and explicit writes still work when the directory cannot be watched.
  }
}

function closeProjectSettingsWatcher(projectPath: string, entry: ProjectSettingsWatchEntry): void {
  if (watchers.get(projectPath) === entry) watchers.delete(projectPath)
  if (entry.debounce) clearTimeout(entry.debounce)
  entry.debounce = null
  try {
    entry.watcher.close()
  } catch {
    // The watcher has already failed; cleanup remains best effort.
  }
}

export function getProjectSettingsSnapshot(projectPath: string): ProjectSettingsSnapshot {
  const paths = projectSettingsPaths(projectPath)
  const shared = parseSettingsFile(paths.shared, 'shared')
  const local = parseSettingsFile(paths.local, 'local')
  const { effective, sources } = mergeLayers(shared, local)
  ensureWatcher(paths.projectPath, paths.directory)
  return {
    diagnostics: [...shared.diagnostics, ...local.diagnostics],
    effective,
    local: {
      exists: local.exists,
      path: local.path,
      settings: local.settings,
    },
    projectPath: paths.projectPath,
    revision: revisionFor(shared, local),
    shared: {
      exists: shared.exists,
      path: shared.path,
      settings: shared.settings,
    },
    sources,
  }
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function removeEmptyTable(root: Record<string, unknown>, key: string, table: Record<string, unknown>): void {
  if (Object.keys(table).length === 0) delete root[key]
  else root[key] = table
}

function settingsTomlObject(
  settings: ProjectSettingsState,
  inherited: ProjectSettingsState,
  existingSource: string,
): TomlTable {
  let root: Record<string, unknown> = {}
  try {
    root = recordValue(existingSource.trim() ? parse(existingSource) : {})
  } catch {
    root = {}
  }
  delete root['$schema']
  delete root.version
  root = {
    '$schema': PROJECT_SETTINGS_SCHEMA_URL,
    version: SETTINGS_VERSION,
    ...root,
  }
  const variables: Record<string, string> = {}
  const secrets: Record<string, string> = {}
  const inheritedVariables = new Map(
    inherited.environmentVariables.map((variable) => [variable.name, variable]),
  )
  const desiredVariableNames = new Set<string>()
  for (const variable of settings.environmentVariables) {
    const name = variable.name.trim()
    if (!name) continue
    desiredVariableNames.add(name)
    if (variable.secret) secrets[name] = variable.value
    else if (inheritedVariables.get(name)?.value !== variable.value) variables[name] = variable.value
  }
  const unset = Array.from(inheritedVariables.keys()).filter((name) => !desiredVariableNames.has(name))
  const run: Record<string, Record<string, unknown>> = {}
  const inheritedRunScripts = new Map<string, ProjectRunScript>()
  for (const script of inherited.scripts.runScripts) {
    if (!script.hidden) inheritedRunScripts.set(script.id, script)
  }
  const desiredRunScriptIds = new Set<string>()
  for (const script of settings.scripts.runScripts) {
    const id = script.id.trim()
    if (!id || !script.command.trim()) continue
    desiredRunScriptIds.add(id)
    const inheritedScript = inheritedRunScripts.get(id)
    if (
      inheritedScript &&
      inheritedScript.name === script.name &&
      inheritedScript.command === script.command
    ) continue
    run[id] = {
      name: script.name.trim() || id,
      command: script.command,
      ...(script.hidden ? { hide: true } : {}),
    }
  }
  for (const [id, script] of inheritedRunScripts) {
    if (desiredRunScriptIds.has(id)) continue
    run[id] = { name: script.name, command: script.command, hide: true }
  }
  const environment = recordValue(root.environment)
  if (Object.keys(variables).length > 0) environment.variables = variables
  else delete environment.variables
  if (Object.keys(secrets).length > 0) environment.secrets = secrets
  else delete environment.secrets
  if (unset.length > 0) environment.unset = unset
  else delete environment.unset
  removeEmptyTable(root, 'environment', environment)

  const files = recordValue(root.files)
  if (!sameStringArray(settings.filesToCopy, inherited.filesToCopy)) files.include = settings.filesToCopy
  else delete files.include
  removeEmptyTable(root, 'files', files)

  const git = recordValue(root.git)
  const gitValues = [
    ['base_ref', 'baseRef'],
    ['remote', 'remote'],
    ['delete_branch_on_archive', 'deleteBranchOnArchive'],
    ['push_auto_setup_remote', 'pushAutoSetupRemote'],
  ] as const
  for (const [tomlKey, stateKey] of gitValues) {
    if (settings.git[stateKey] === inherited.git[stateKey]) delete git[tomlKey]
    else git[tomlKey] = settings.git[stateKey]
  }
  removeEmptyTable(root, 'git', git)

  const scripts = recordValue(root.scripts)
  if (settings.scripts.setup === inherited.scripts.setup) delete scripts.setup
  else scripts.setup = settings.scripts.setup
  if (settings.scripts.archive === inherited.scripts.archive) delete scripts.archive
  else scripts.archive = settings.scripts.archive
  if (Object.keys(run).length > 0) scripts.run = run
  else delete scripts.run
  removeEmptyTable(root, 'scripts', scripts)
  return root as TomlTable
}

function ensureLocalSettingsExcluded(projectPath: string): void {
  try {
    const rawPath = runProjectSettingsGit(
      'git',
      ['-C', projectPath, 'rev-parse', '--git-path', 'info/exclude'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: GIT_EXCLUDE_TIMEOUT_MS,
      },
    ).trim()
    if (!rawPath) return
    const excludePath = path.isAbsolute(rawPath) ? rawPath : path.resolve(projectPath, rawPath)
    mkdirSync(path.dirname(excludePath), { recursive: true })
    const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : ''
    const ignoreRule = `/${PROJECT_SETTINGS_DIRECTORY}/${LOCAL_SETTINGS_FILE}`
    if (existing.split(/\r?\n/).some((line) => line.trim() === ignoreRule)) return
    const next = `${existing.replace(/\s*$/, '')}${existing.trim() ? '\n' : ''}${ignoreRule}\n`
    writeUtf8Atomic(excludePath, next)
  } catch {
    // Non-Git projects and failed or timed-out git lookups can still use local settings.
  }
}

export function updateLocalProjectSettings(
  request: BrowserShellProjectSettingsUpdateLocalRequest,
): BrowserShellProjectSettingsResponse {
  try {
    const current = getProjectSettingsSnapshot(request.projectPath)
    if (request.expectedRevision && request.expectedRevision !== current.revision) {
      return { success: false, error: 'Project settings changed on disk. Reload and try again.', conflict: true }
    }
    if (current.diagnostics.some((diagnostic) => diagnostic.layer === 'local')) {
      return { success: false, error: 'Fix settings.local.toml before saving from Project Settings.' }
    }
    mkdirSync(path.dirname(current.local.path), { recursive: true })
    const existing = current.local.exists ? readFileSync(current.local.path, 'utf8') : ''
    const settings = structuredClone(request.settings)
    const existingVariables = new Map(
      current.effective.environmentVariables.map((variable) => [variable.name, variable]),
    )
    for (const variable of settings.environmentVariables) {
      if (!variable.secret || !variable.redacted) continue
      variable.value = existingVariables.get(variable.name)?.value ?? ''
      delete variable.redacted
    }
    const contents = stringify(settingsTomlObject(
      settings,
      current.shared.settings,
      existing,
    ))
    writeUtf8Atomic(current.local.path, contents.endsWith('\n') ? contents : `${contents}\n`)
    chmodSync(current.local.path, 0o600)
    ensureLocalSettingsExcluded(current.projectPath)
    emitProjectSettingsChanged(current.projectPath)
    return { success: true, snapshot: getProjectSettingsSnapshot(current.projectPath) }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export function resetLocalProjectSettings(
  projectPath: string,
  expectedRevision?: string | null,
): BrowserShellProjectSettingsResponse {
  try {
    const current = getProjectSettingsSnapshot(projectPath)
    if (expectedRevision && expectedRevision !== current.revision) {
      return { success: false, error: 'Project settings changed on disk. Reload and try again.', conflict: true }
    }
    rmSync(current.local.path, { force: true })
    emitProjectSettingsChanged(current.projectPath)
    return { success: true, snapshot: getProjectSettingsSnapshot(current.projectPath) }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export function openProjectSettingsFile(
  request: BrowserShellProjectSettingsOpenFileRequest,
): BrowserShellProjectSettingsOpenFileResponse {
  try {
    const paths = projectSettingsPaths(request.projectPath)
    const filePath = request.layer === 'shared' ? paths.shared : paths.local
    if (!existsSync(filePath)) {
      mkdirSync(path.dirname(filePath), { recursive: true })
      writeUtf8Atomic(
        filePath,
        request.layer === 'shared' ? SHARED_SETTINGS_TEMPLATE : `${SETTINGS_FILE_HEADER}\n`,
      )
      if (request.layer === 'local') {
        chmodSync(filePath, 0o600)
        ensureLocalSettingsExcluded(paths.projectPath)
      }
    }
    return { success: true, path: filePath }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export function getProjectSettingsEnvironment(projectPath: string): Record<string, string> {
  return Object.fromEntries(
    getProjectSettingsSnapshot(projectPath).effective.environmentVariables
      .map((variable) => [variable.name, variable.value]),
  )
}

export function shutdownProjectSettingsWatchers(): void {
  for (const [projectPath, entry] of watchers) {
    closeProjectSettingsWatcher(projectPath, entry)
  }
}

export function _setProjectSettingsWatchFactoryForTests(
  factory: ProjectSettingsWatchFactory | null,
): void {
  shutdownProjectSettingsWatchers()
  createProjectSettingsWatcher = factory ?? defaultProjectSettingsWatchFactory
}

export function _setProjectSettingsGitExecForTests(
  executor: ProjectSettingsGitExec | null,
): void {
  runProjectSettingsGit = executor ?? defaultProjectSettingsGitExec
}

export function _getProjectSettingsWatcherCountForTests(): number {
  return watchers.size
}
