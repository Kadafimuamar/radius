import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  type BrowserShellCreateWorktreeRequest,
  type BrowserShellCreateWorktreeResponse,
  type BrowserShellDeleteWorktreeRequest,
  type BrowserShellDeleteWorktreeResponse,
  type BrowserShellListWorktreesResponse,
  type BrowserShellRenameWorktreeRequest,
  type BrowserShellRenameWorktreeResponse,
  type BrowserShellWorktreeOrigin,
  type BrowserShellWorktreeDeletionAcceptedPayload,
  type BrowserShellWorktreeDeletionFinishedPayload,
  type BrowserShellWorktreeStatus,
  type BrowserShellWorktreeStartingState,
  type BrowserShellWorkspaceRecord,
  type WorktreeTabScope,
} from '@shared/worktrees/contracts'
import { ensureRadiusBrowserDir, radiusBrowserHome } from '@main/lib/persistence/radius-browser-state'
import { writeUtf8Atomic } from '@main/lib/encoding/safe-utf8'
import {
  getProjectSettingsEnvironment,
  getProjectSettingsSnapshot,
} from '@main/features/project-settings/project-settings-service'
import {
  blockWorkspaceActivity,
  blockedWorkspaceActivity,
  unblockWorkspaceActivity,
} from './workspace-activity-guard'
import { getWorkspaceActivityOwners } from './workspace-activity-owners'
import { spawnWorktreeProcess, terminateSetupProcessTree } from './worktree-setup-process-tree'

const GIT_TIMEOUT_MS = 60_000
const LIFECYCLE_SCRIPT_TIMEOUT_MS = 10 * 60_000
const WORKTREES_METADATA_FILE = 'worktrees.json'
const WORKTREE_ARCHIVE_VERSION = 1
const WORKTREE_KEEP_COUNT = 10
const NEWBORN_PROTECTION_MS = 10 * 60 * 1000
const GITHUB_TOKEN_ENVIRONMENT_KEYS = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
] as const
const WORKTREE_QUIESCENCE_TIMEOUT_MS = 5_000
const gitConfigurationWrites = new Map<string, Promise<void>>()

type GitResult = {
  stdout: string
  stderr: string
}

type GitOptions = {
  allowedExitCodes?: number[]
  env?: NodeJS.ProcessEnv
  input?: string
}

type CleanupOptions = {
  protectedRootPaths?: string[]
}

type CleanupResult = {
  deletedCount: number
  keptCount: number
}

type PreparedWorktreeDeletion =
  | {
      success: true
      record: BrowserShellWorkspaceRecord
    }
  | Extract<BrowserShellDeleteWorktreeResponse, { success: false }>

export type StartedWorktreeDeletion = {
  response: BrowserShellDeleteWorktreeResponse
  completion?: Promise<BrowserShellDeleteWorktreeResponse>
}

type WorktreeDeletionOptions = {
  activityPolicy?: 'cancel' | 'require-idle'
  deleteBranch?: boolean
  runArchiveHook?: boolean
}

class WorkspaceActivityError extends Error {
  constructor(
    message: string,
    readonly busy: boolean,
  ) {
    super(message)
  }
}

type SessionWorktreeArchiveSnapshot = {
  version: typeof WORKTREE_ARCHIVE_VERSION
  workspace: BrowserShellWorkspaceRecord
  baseCommit: string
  stagedDiff: string | null
  workingDiff: string | null
  untrackedDiff: string | null
}

export type ArchiveRadiusWorktreeForHistoryResult =
  | {
      success: true
      workspace: BrowserShellWorkspaceRecord
      snapshotId?: string
      worktreeRemoved: boolean
    }
  | {
      success: false
      error: string
    }

class WorktreeGitError extends Error {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number | string | null

  constructor(message: string, stdout: string, stderr: string, exitCode: number | string | null) {
    super(message)
    this.stdout = stdout
    this.stderr = stderr
    this.exitCode = exitCode
  }

  get output(): string {
    return [this.stderr, this.stdout].filter(Boolean).join('\n').trim()
  }
}

const newbornWorktreePaths = new Map<string, number>()
let githubAuthTestFailureInjected = false
const activeWorktreeDeletions = new Map<string, Promise<BrowserShellDeleteWorktreeResponse>>()
const activeWorktreeShutdowns = new Map<string, Promise<unknown>>()
let tabAdmissionIndex: {
  homeSetting: string | undefined
  byId: Map<string, BrowserShellWorkspaceRecord>
  byRoot: Map<string, BrowserShellWorkspaceRecord>
} | null = null

function indexWorktreeTabAdmission(records: readonly BrowserShellWorkspaceRecord[]) {
  return tabAdmissionIndex = {
    homeSetting: process.env.RADIUS_HOME,
    byId: new Map(records.map((record) => [record.id, record])),
    byRoot: new Map(records.flatMap((record) => [
      [record.rootPath, record] as const,
      ...(record.worktree?.path ? [[record.worktree.path, record] as const] : []),
    ])),
  }
}

function worktreeForTabAdmission(scope: WorktreeTabScope): BrowserShellWorkspaceRecord | undefined {
  const index = !tabAdmissionIndex || tabAdmissionIndex.homeSetting !== process.env.RADIUS_HOME
    ? indexWorktreeTabAdmission(readWorktreesMetadata())
    : tabAdmissionIndex
  return index.byId.get(scope.workspaceId) ?? index.byRoot.get(scope.rootPath)
}

export function canOpenWorktreeTab(scope: WorktreeTabScope): boolean {
  if (blockedWorkspaceActivity(scope.rootPath)) return false
  const record = worktreeForTabAdmission(scope)
  if (!record) return isDirectory(scope.rootPath)
  return record.worktree?.status !== 'deleting' && !record.worktree?.deletionRequestedAt
}

export function _clearNewbornWorktreeProtectionsForTests(): void {
  newbornWorktreePaths.clear()
}

export function _resetGitHubAuthTestFailureForTests(): void {
  githubAuthTestFailureInjected = false
}

// Worktree status transitions (deleting/removed/failed) change the merged
// recent-workspaces output, but the recent-workspaces store has no way to know
// a worktree mutated. A registered listener lets it re-broadcast so renderer
// subscribers don't keep a stale snapshot. Kept as a one-way hook to avoid a
// static import cycle between the two services.
let worktreeMetadataChangeListener: (() => void) | null = null
let worktreeDeletionAcceptedListener: ((payload: BrowserShellWorktreeDeletionAcceptedPayload) => void) | null = null
let worktreeDeletionFinishedListener: ((payload: BrowserShellWorktreeDeletionFinishedPayload) => void) | null = null

export function setWorktreeDeletionFinishedListener(
  listener: ((payload: BrowserShellWorktreeDeletionFinishedPayload) => void) | null,
): void {
  worktreeDeletionFinishedListener = listener
}

export function setWorktreeMetadataChangeListener(listener: (() => void) | null): void {
  worktreeMetadataChangeListener = listener
}

export function setWorktreeDeletionAcceptedListener(
  listener: ((payload: BrowserShellWorktreeDeletionAcceptedPayload) => void) | null,
): void {
  worktreeDeletionAcceptedListener = listener
}

function notifyWorktreeMetadataChanged(): void {
  worktreeMetadataChangeListener?.()
}

function notifyWorktreeDeletionAccepted(record: BrowserShellWorkspaceRecord): void {
  worktreeDeletionAcceptedListener?.({
    workspaceId: record.id,
    rootPath: record.worktree?.path ?? record.rootPath,
  })
}

function getErrorMessage(error: unknown): string {
  if (error instanceof WorktreeGitError && error.output) return error.output
  if (error instanceof Error) return error.message
  return String(error)
}

function getExecFileExitCode(error: unknown): number | string | null {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'number' || typeof code === 'string') return code
  return null
}

function git(cwd: string, args: string[], options: GitOptions = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      ['-C', cwd, ...args],
      {
        encoding: 'utf8',
        env: options.env,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const exitCode = error ? getExecFileExitCode(error) : 0
        if (error && typeof exitCode === 'number' && options.allowedExitCodes?.includes(exitCode)) {
          resolve({ stdout, stderr })
          return
        }
        if (error) {
          reject(new WorktreeGitError(error.message, stdout, stderr, exitCode))
          return
        }
        resolve({ stdout, stderr })
      },
    )
    if (options.input !== undefined) {
      child.stdin?.end(options.input)
    }
  })
}

function hasGitHubTokenEnvironment(env: NodeJS.ProcessEnv): boolean {
  return GITHUB_TOKEN_ENVIRONMENT_KEYS.some((key) => Boolean(env[key]))
}

function withoutGitHubTokenEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized = { ...env }
  for (const key of GITHUB_TOKEN_ENVIRONMENT_KEYS) delete sanitized[key]
  return sanitized
}

function isGitHubHttpsRemote(remoteUrl: string): boolean {
  try {
    const url = new URL(remoteUrl)
    const hostname = url.hostname.toLowerCase()
    return url.protocol === 'https:' && (
      hostname === 'github.com' ||
      hostname.endsWith('.github.com') ||
      hostname.endsWith('.ghe.com')
    )
  } catch {
    return false
  }
}

function injectGitHubAuthFailureForDevTest(remoteUrl: string): void {
  const mode = process.env.RADIUS_GITHUB_CLI_TEST_MODE
  if (
    githubAuthTestFailureInjected ||
    (mode !== 'connect' && mode !== 'missing') ||
    !isGitHubHttpsRemote(remoteUrl)
  ) return
  githubAuthTestFailureInjected = true
  throw new WorktreeGitError(
    'Injected GitHub authentication failure for Radius recovery-flow testing.',
    '',
    'remote: Invalid username or token. Password authentication is not supported for Git operations.',
    128,
  )
}

function isGitAuthenticationFailure(error: unknown): boolean {
  const output = error instanceof WorktreeGitError
    ? error.output.toLowerCase()
    : getErrorMessage(error).toLowerCase()
  return [
    'authentication failed',
    'could not read username',
    'invalid username',
    'invalid token',
    'password authentication',
    'repository not found',
    'http basic: access denied',
  ].some((message) => output.includes(message)) || /\b(?:401|403)\b/.test(output)
}

async function gitWithGitHubCredentialFallback(
  cwd: string,
  args: string[],
  remoteUrl: string,
): Promise<{ result: GitResult; usedStoredCredentials: boolean }> {
  try {
    return { result: await git(cwd, args), usedStoredCredentials: false }
  } catch (error) {
    if (
      !isGitHubHttpsRemote(remoteUrl) ||
      !hasGitHubTokenEnvironment(process.env) ||
      !isGitAuthenticationFailure(error)
    ) {
      throw error
    }
    return {
      result: await git(cwd, args, {
        env: withoutGitHubTokenEnvironment(process.env),
      }),
      usedStoredCredentials: true,
    }
  }
}

function worktreesRoot(): string {
  return ensureRadiusBrowserDir(path.join(radiusBrowserHome(), 'worktrees'))
}

function metadataPath(): string {
  return path.join(worktreesRoot(), WORKTREES_METADATA_FILE)
}

function metadataBackupPath(): string {
  return `${metadataPath()}.bak`
}

function worktreeArchivesRoot(): string {
  return ensureRadiusBrowserDir(path.join(worktreesRoot(), 'archives'))
}

function worktreeArchivePath(snapshotId: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(snapshotId)) {
    throw new Error('Invalid worktree archive snapshot id.')
  }
  return path.join(worktreeArchivesRoot(), `${snapshotId}.json`)
}

function worktreeArchiveRef(snapshotId: string): string {
  return `refs/radius/archives/${snapshotId}`
}

function isDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory()
  } catch {
    return false
  }
}

function realPathForExistingDirectory(candidate: string): string {
  try {
    return realpathSync.native(candidate)
  } catch {
    return candidate
  }
}

function normalizeLabel(label: string | null | undefined): string {
  return label?.trim().replace(/\s+/g, ' ') ?? ''
}

// Comparison key for worktree nicknames: normalized and case-insensitive, so
// "Feature X" and "feature x" are treated as the same name.
function worktreeLabelKey(label: string | null | undefined): string {
  return normalizeLabel(label).toLowerCase()
}

function normalizeStartingRef(startingRef: string | null | undefined): string {
  const normalized = startingRef?.trim()
  if (!normalized) return 'HEAD'
  return normalized.toLowerCase() === 'head' ? 'HEAD' : normalized
}

function sanitizePathSegment(segment: string): string {
  const slug = segment
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'repo'
}

function isPathInside(parent: string, candidate: string): boolean {
  const relativePath = path.relative(path.resolve(parent), path.resolve(candidate))
  return relativePath === '' || (
    relativePath.length > 0 &&
    !relativePath.startsWith('..') &&
    !path.isAbsolute(relativePath)
  )
}

function pathsOverlap(first: string, second: string): boolean {
  return isPathInside(first, second) || isPathInside(second, first)
}

function normalizeOptionalPath(candidate: string | null | undefined): string | null {
  const trimmed = candidate?.trim()
  if (!trimmed) return null
  return path.resolve(trimmed)
}

function normalizeProtectedPaths(paths: readonly string[] | null | undefined): string[] {
  return Array.from(new Set(
    (paths ?? [])
      .map(normalizeOptionalPath)
      .filter((candidate): candidate is string => Boolean(candidate)),
  ))
}

function migrateWorktreeRecord(record: BrowserShellWorkspaceRecord): BrowserShellWorkspaceRecord {
  const updatedAt = typeof record.updatedAt === 'number' ? record.updatedAt : record.lastUsedAt || record.createdAt
  if (!record.worktree) return { ...record, updatedAt }
  return {
    ...record,
    updatedAt,
    worktree: {
      ...record.worktree,
      createdBy: record.worktree.createdBy ?? 'radius',
      // Legacy records predate the origin flag and were all user-created via the
      // "Create Worktree" flow, so default them to user-saved (never auto-cleaned).
      origin: record.worktree.origin ?? 'user',
      startingState: record.worktree.startingState ?? 'head',
    },
  }
}

function parseWorktreesMetadataFile(filePath: string): BrowserShellWorkspaceRecord[] | null {
  if (!existsSync(filePath)) return null
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (!Array.isArray(parsed)) return null
    return parsed
      .filter((record): record is BrowserShellWorkspaceRecord => {
        if (!record || typeof record !== 'object') return false
        const candidate = record as BrowserShellWorkspaceRecord
        return (
          candidate.kind === 'worktree' &&
          typeof candidate.id === 'string' &&
          typeof candidate.rootPath === 'string' &&
          typeof candidate.label === 'string' &&
          typeof candidate.createdAt === 'number' &&
          typeof candidate.lastUsedAt === 'number'
        )
      })
      .map(migrateWorktreeRecord)
  } catch {
    return null
  }
}

function readWorktreesMetadata(): BrowserShellWorkspaceRecord[] {
  // worktrees.json is the source of truth: a crash mid-write or on-disk
  // corruption must not silently orphan every record, so fall back to the
  // atomic backup before giving up.
  return parseWorktreesMetadataFile(metadataPath())
    ?? parseWorktreesMetadataFile(metadataBackupPath())
    ?? []
}

function writeWorktreesMetadata(records: readonly BrowserShellWorkspaceRecord[]): void {
  const contents = `${JSON.stringify(records, null, 2)}\n`
  writeUtf8Atomic(metadataPath(), contents)
  writeUtf8Atomic(metadataBackupPath(), contents)
  indexWorktreeTabAdmission(records)
}

function upsertWorktreeRecord(workspace: BrowserShellWorkspaceRecord): void {
  // Drop any existing record that matches the incoming workspace on *any*
  // identifier, then prepend the new one. The worktree-path comparison only
  // counts when the incoming workspace has a path, so a path-less record is
  // never dropped just because both happen to be `undefined`.
  const worktreePath = workspace.worktree?.path
  const records = readWorktreesMetadata().filter((record) =>
    record.id !== workspace.id &&
    record.rootPath !== workspace.rootPath &&
    !(worktreePath !== undefined && record.worktree?.path === worktreePath)
  )
  writeWorktreesMetadata([workspace, ...records])
}

function removeWorktreeRecord(workspaceId: string): void {
  writeWorktreesMetadata(readWorktreesMetadata().filter((record) => record.id !== workspaceId))
}

function workspaceIdForPath(worktreePath: string): string {
  return `worktree:${encodeURIComponent(worktreePath)}`
}

function relativePathInsideGitRoot(gitRoot: string, sourceProjectPath: string): string | null {
  const relativePath = path.relative(gitRoot, sourceProjectPath)
  if (!relativePath) return ''
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) return null
  return relativePath
}

function markNewbornWorktree(worktreePath: string): void {
  newbornWorktreePaths.set(path.resolve(worktreePath), Date.now())
}

function forgetNewbornWorktree(worktreePath: string): void {
  newbornWorktreePaths.delete(path.resolve(worktreePath))
}

function pruneNewbornWorktrees(now = Date.now()): void {
  for (const [worktreePath, createdAt] of newbornWorktreePaths) {
    if (now - createdAt > NEWBORN_PROTECTION_MS) {
      newbornWorktreePaths.delete(worktreePath)
    }
  }
}

function isNewbornWorktree(worktreePath: string): boolean {
  pruneNewbornWorktrees()
  return newbornWorktreePaths.has(path.resolve(worktreePath))
}

async function resolveGitRoot(sourceProjectPath: string): Promise<string | null> {
  const source = realPathForExistingDirectory(sourceProjectPath.trim())
  if (!source || !path.isAbsolute(source) || !isDirectory(source)) return null
  try {
    await git(source, ['rev-parse', '--is-inside-work-tree'])
    const { stdout } = await git(source, ['rev-parse', '--show-toplevel'])
    return stdout.trim() || source
  } catch {
    return null
  }
}

async function resolveGitDir(gitRoot: string): Promise<string> {
  const { stdout } = await git(gitRoot, ['rev-parse', '--git-dir'])
  const gitDir = stdout.trim()
  return path.isAbsolute(gitDir) ? gitDir : path.resolve(gitRoot, gitDir)
}

async function readCurrentBranch(gitRoot: string): Promise<string | null> {
  try {
    const { stdout } = await git(gitRoot, ['branch', '--show-current'])
    return stdout.trim() || null
  } catch {
    return null
  }
}

async function readHeadCommit(gitRoot: string): Promise<string> {
  const { stdout } = await git(gitRoot, ['rev-parse', 'HEAD'])
  return stdout.trim()
}

async function hasCommitRef(gitRoot: string, startingRef: string): Promise<boolean> {
  const { stdout } = await git(
    gitRoot,
    ['rev-parse', '--verify', '--quiet', `${startingRef}^{commit}`],
    { allowedExitCodes: [1, 128] },
  )
  return stdout.trim().length > 0
}

async function syncConfiguredRemote(
  gitRoot: string,
  configuredRemote: string,
): Promise<{ defaultBranch: string | null; exists: boolean; name: string }> {
  const name = configuredRemote.trim() || 'origin'
  let remoteUrl = ''
  try {
    const result = await git(gitRoot, ['remote', 'get-url', name])
    remoteUrl = result.stdout.trim()
  } catch {
    const { stdout } = await git(gitRoot, ['remote'])
    if (stdout.trim()) throw new Error(`Configured Git remote "${name}" was not found.`)
    return { defaultBranch: null, exists: false, name }
  }

  injectGitHubAuthFailureForDevTest(remoteUrl)

  const remoteHead = await gitWithGitHubCredentialFallback(
    gitRoot,
    ['ls-remote', '--symref', name, 'HEAD'],
    remoteUrl,
  )
  const remoteHeadOutput = remoteHead.result.stdout
  const defaultBranch = remoteHeadOutput
    .split('\n')
    .map((line) => /^ref:\s+refs\/heads\/(.+)\s+HEAD$/.exec(line)?.[1]?.trim() ?? '')
    .find(Boolean) ?? null

  await git(gitRoot, [
    'fetch',
    '--prune',
    '--no-tags',
    name,
    `+refs/heads/*:refs/remotes/${name}/*`,
  ], remoteHead.usedStoredCredentials
    ? { env: withoutGitHubTokenEnvironment(process.env) }
    : undefined)
  return { defaultBranch, exists: true, name }
}

function branchNameForConfiguredRemote(startingRef: string, remote: string): string | null {
  const remoteRefPrefix = `refs/remotes/${remote}/`
  if (startingRef.startsWith(remoteRefPrefix)) return startingRef.slice(remoteRefPrefix.length)
  if (startingRef.startsWith(`${remote}/`)) return startingRef.slice(remote.length + 1)
  if (startingRef.startsWith('refs/heads/')) return startingRef.slice('refs/heads/'.length)
  if (startingRef.startsWith('refs/')) return null
  return startingRef
}

async function resolveConfiguredStartingRef(
  gitRoot: string,
  configuredBaseRef: string,
  configuredRemote: string,
): Promise<string> {
  const explicit = normalizeStartingRef(configuredBaseRef)
  if (explicit === 'HEAD' && configuredBaseRef.trim()) return explicit

  const remote = await syncConfiguredRemote(gitRoot, configuredRemote)
  if (remote.exists && configuredBaseRef.trim()) {
    const branchName = branchNameForConfiguredRemote(explicit, remote.name)
    const remoteRef = branchName === 'HEAD' && remote.defaultBranch
      ? `${remote.name}/${remote.defaultBranch}`
      : branchName
        ? `${remote.name}/${branchName}`
        : null
    if (remoteRef && await hasCommitRef(gitRoot, remoteRef)) return remoteRef
    return explicit
  }
  if (configuredBaseRef.trim()) return explicit

  if (remote.exists && remote.defaultBranch) {
    const remoteDefaultRef = `${remote.name}/${remote.defaultBranch}`
    if (await hasCommitRef(gitRoot, remoteDefaultRef)) return remoteDefaultRef
  }
  try {
    const { stdout } = await git(gitRoot, [
      'symbolic-ref',
      '--quiet',
      '--short',
      `refs/remotes/${remote.name}/HEAD`,
    ])
    if (stdout.trim()) return stdout.trim()
  } catch {
    // Fall through to common remote branch names and finally HEAD.
  }
  for (const candidate of [`${remote.name}/main`, `${remote.name}/master`, `${remote.name}/trunk`]) {
    if (await hasCommitRef(gitRoot, candidate)) return candidate
  }
  return 'HEAD'
}

async function resolveLocallyAvailableStartingRef(
  gitRoot: string,
  configuredBaseRef: string,
  configuredRemote: string,
): Promise<string> {
  const explicit = normalizeStartingRef(configuredBaseRef)
  if (explicit === 'HEAD' && configuredBaseRef.trim()) return explicit

  const remote = configuredRemote.trim() || 'origin'
  if (configuredBaseRef.trim()) {
    const branchName = branchNameForConfiguredRemote(explicit, remote)
    const remoteRef = branchName ? `${remote}/${branchName}` : null
    if (remoteRef && await hasCommitRef(gitRoot, remoteRef)) return remoteRef
    return explicit
  }

  try {
    const { stdout } = await git(gitRoot, [
      'symbolic-ref',
      '--quiet',
      '--short',
      `refs/remotes/${remote}/HEAD`,
    ])
    if (stdout.trim()) return stdout.trim()
  } catch {
    // Fall through to cached remote branches and finally the local HEAD.
  }
  for (const candidate of [`${remote}/main`, `${remote}/master`, `${remote}/trunk`]) {
    if (await hasCommitRef(gitRoot, candidate)) return candidate
  }
  return 'HEAD'
}

async function configureProjectGitBehavior(
  gitRoot: string,
  remote: string,
  pushAutoSetupRemote: boolean,
): Promise<void> {
  const remoteName = remote.trim() || 'origin'
  try {
    await git(gitRoot, ['remote', 'get-url', remoteName])
  } catch {
    // Local-only repositories commonly have no remote yet. Keep worktree
    // creation available; the configured remote takes effect once it exists.
    return
  }
  const { stdout } = await git(gitRoot, ['rev-parse', '--git-common-dir'])
  const commonDirectory = realpathSync(path.resolve(gitRoot, stdout.trim()))
  const previous = gitConfigurationWrites.get(commonDirectory) ?? Promise.resolve()
  const write = previous.catch(() => {}).then(async () => {
    await git(gitRoot, ['config', 'remote.pushDefault', remoteName])
    await git(gitRoot, ['config', 'push.autoSetupRemote', pushAutoSetupRemote ? 'true' : 'false'])
  })
  gitConfigurationWrites.set(commonDirectory, write)
  try {
    await write
  } finally {
    if (gitConfigurationWrites.get(commonDirectory) === write) {
      gitConfigurationWrites.delete(commonDirectory)
    }
  }
}

async function listIgnoredFilesToCopy(
  sourceProjectPath: string,
  patterns: readonly string[],
): Promise<string[]> {
  if (patterns.length === 0) return []
  const normalizedPatterns: string[] = []
  for (const pattern of patterns) {
    const normalized = pattern.trim()
    if (normalized && normalized !== PROJECT_SETTINGS_DIRECTORY) normalizedPatterns.push(normalized)
  }
  if (normalizedPatterns.length === 0) return []
  const { stdout } = await git(sourceProjectPath, [
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '-z',
    '--',
    ...normalizedPatterns,
  ])
  return Array.from(new Set(stdout.split('\0').filter(Boolean)))
}

const PROJECT_SETTINGS_DIRECTORY = '.radius'
const LOCAL_PROJECT_SETTINGS_RELATIVE_PATH = '.radius/settings.local.toml'

async function copyConfiguredIgnoredFiles(
  sourceProjectPath: string,
  workspaceRootPath: string,
  patterns: readonly string[],
): Promise<void> {
  const relativePaths = await listIgnoredFilesToCopy(sourceProjectPath, patterns)
  for (const relativePath of relativePaths) {
    if (relativePath === LOCAL_PROJECT_SETTINGS_RELATIVE_PATH) continue
    const source = path.resolve(sourceProjectPath, relativePath)
    const destination = path.resolve(workspaceRootPath, relativePath)
    if (!isPathInside(sourceProjectPath, source) || !isPathInside(workspaceRootPath, destination)) continue
    let metadata
    try {
      metadata = lstatSync(source)
    } catch {
      continue
    }
    if (!metadata.isFile() || metadata.isSymbolicLink()) continue
    mkdirSync(path.dirname(destination), { recursive: true })
    copyFileSync(source, destination)
  }
}

async function readTrackedDiff(gitRoot: string): Promise<string | null> {
  const gitDir = await resolveGitDir(gitRoot)
  const tempDir = mkdtempSync(path.join(tmpdir(), 'radius-worktree-index-'))
  const tempIndex = path.join(tempDir, 'index')
  const sourceIndex = path.join(gitDir, 'index')
  const env = { ...process.env, GIT_INDEX_FILE: tempIndex }

  try {
    if (existsSync(sourceIndex)) {
      copyFileSync(sourceIndex, tempIndex)
    }
    await git(gitRoot, ['add', '-u', '--'], { env })
    const { stdout } = await git(gitRoot, ['diff', '--binary', '--cached', '--'], { env })
    return stdout.trim().length > 0 ? stdout : null
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

async function readUntrackedFileDiff(gitRoot: string, relativeFilePath: string): Promise<string | null> {
  const nullPath = process.platform === 'win32' ? 'NUL' : '/dev/null'
  const { stdout } = await git(
    gitRoot,
    ['diff', '--binary', '--no-index', '--', nullPath, relativeFilePath],
    { allowedExitCodes: [1] },
  )
  return stdout.trim().length > 0 ? stdout : null
}

async function readUntrackedDiff(gitRoot: string): Promise<string | null> {
  const { stdout } = await git(gitRoot, ['ls-files', '--others', '--exclude-standard', '-z'])
  const relativeFilePaths = stdout.split('\0').filter(Boolean)
  const diffs: string[] = []

  for (const relativeFilePath of relativeFilePaths) {
    const absolutePath = path.resolve(gitRoot, relativeFilePath)
    if (!isPathInside(gitRoot, absolutePath)) continue
    const diff = await readUntrackedFileDiff(gitRoot, relativeFilePath)
    if (diff) diffs.push(diff)
  }

  return diffs.length > 0 ? diffs.join('\n') : null
}

async function readSourceDiff(
  gitRoot: string,
  startingState: BrowserShellWorktreeStartingState,
): Promise<string | null> {
  if (startingState === 'head') return null
  const [trackedDiff, untrackedDiff] = await Promise.all([
    readTrackedDiff(gitRoot),
    readUntrackedDiff(gitRoot),
  ])
  return [trackedDiff, untrackedDiff].filter(Boolean).join('\n') || null
}

async function applySourceDiff(worktreePath: string, diff: string | null): Promise<void> {
  if (!diff) return
  await git(worktreePath, ['apply', '--binary', '--whitespace=nowarn'], { input: diff })
}

async function readWorktreeArchiveState(worktreePath: string): Promise<Pick<
  SessionWorktreeArchiveSnapshot,
  'stagedDiff' | 'workingDiff' | 'untrackedDiff'
>> {
  const [staged, working, untrackedDiff] = await Promise.all([
    git(worktreePath, ['diff', '--binary', '--cached', '--']),
    git(worktreePath, ['diff', '--binary', '--']),
    readUntrackedDiff(worktreePath),
  ])
  return {
    stagedDiff: staged.stdout.trim().length > 0 ? staged.stdout : null,
    workingDiff: working.stdout.trim().length > 0 ? working.stdout : null,
    untrackedDiff,
  }
}

async function applyWorktreeArchiveState(
  worktreePath: string,
  snapshot: Pick<SessionWorktreeArchiveSnapshot, 'stagedDiff' | 'workingDiff' | 'untrackedDiff'>,
): Promise<void> {
  if (snapshot.stagedDiff) {
    await git(worktreePath, ['apply', '--binary', '--index', '--whitespace=nowarn'], {
      input: snapshot.stagedDiff,
    })
  }
  await applySourceDiff(worktreePath, [snapshot.workingDiff, snapshot.untrackedDiff]
    .filter(Boolean)
    .join('\n') || null)
}

function allocateWorktreePath(gitRoot: string, allocationKey?: string): string {
  const root = worktreesRoot()
  const repoBasename = sanitizePathSegment(path.basename(gitRoot))
  const stableShortId = allocationKey?.replace(/[^a-z0-9]/gi, '').slice(0, 8).toLowerCase()
  const candidateIds = stableShortId?.length === 8 ? [stableShortId] : []

  for (let index = 0; index < 1000; index += 1) {
    const shortId = candidateIds[index] ?? randomUUID().replace(/-/g, '').slice(0, 8)
    const candidate = path.join(root, shortId, repoBasename)
    if (!existsSync(candidate) && !existsSync(path.dirname(candidate))) return candidate
  }

  throw new Error('Unable to allocate a unique worktree path.')
}

async function isUsableGitWorktree(worktreePath: string): Promise<boolean> {
  if (!isDirectory(worktreePath)) return false
  try {
    await git(worktreePath, ['rev-parse', '--is-inside-work-tree'])
    return true
  } catch {
    return false
  }
}

function cleanupAllocatedPath(worktreePath: string): void {
  const root = worktreesRoot()
  const allocatedRoot = path.dirname(path.resolve(worktreePath))
  if (!isPathInside(root, allocatedRoot)) return
  rmSync(allocatedRoot, { recursive: true, force: true })
}

function createWorkspaceRecord({
  branch,
  gitRoot,
  label,
  origin,
  ownerId,
  projectRelativePath,
  sourceProjectPath,
  startingRef,
  startingState,
  status,
  settingsRevision,
  setupConfigured,
  worktreePath,
}: {
  branch?: string | null
  gitRoot: string
  label: string
  origin: BrowserShellWorktreeOrigin
  ownerId?: string | null
  projectRelativePath: string
  sourceProjectPath: string
  startingRef: string
  startingState: BrowserShellWorktreeStartingState
  status: BrowserShellWorktreeStatus
  settingsRevision: string
  setupConfigured: boolean
  worktreePath: string
}): BrowserShellWorkspaceRecord {
  const now = Date.now()
  const workspaceRootPath = projectRelativePath ? path.join(worktreePath, projectRelativePath) : worktreePath
  return {
    id: workspaceIdForPath(workspaceRootPath),
    kind: 'worktree',
    rootPath: workspaceRootPath,
    label,
    createdAt: now,
    lastUsedAt: now,
    updatedAt: now,
    sourceProjectId: `project:${encodeURIComponent(sourceProjectPath)}`,
    sourceProjectPath,
    worktree: {
      path: worktreePath,
      gitRoot,
      branch: branch ?? null,
      startingRef,
      startingState,
      managedBy: 'radius',
      createdBy: 'radius',
      origin,
      ownerId: ownerId ?? undefined,
      status,
      setup: {
        status: setupConfigured ? 'pending' : 'not-configured',
        settingsRevision,
      },
    },
  }
}

function withWorktreeSetupStatus(
  workspace: BrowserShellWorkspaceRecord,
  status: NonNullable<NonNullable<BrowserShellWorkspaceRecord['worktree']>['setup']>['status'],
  options: { error?: string | null; exitCode?: number | null; output?: string } = {},
): BrowserShellWorkspaceRecord {
  if (!workspace.worktree) return workspace
  const now = Date.now()
  const current = workspace.worktree.setup
  return {
    ...workspace,
    updatedAt: now,
    worktree: {
      ...workspace.worktree,
      setup: {
        ...current,
        status,
        startedAt: status === 'running' ? now : current?.startedAt,
        completedAt: status === 'succeeded' || status === 'failed' || status === 'interrupted'
          ? now
          : null,
        exitCode: options.exitCode ?? null,
        error: options.error ?? null,
        output: options.output ?? current?.output ?? '',
      },
    },
  }
}

function withWorktreeStatus(
  workspace: BrowserShellWorkspaceRecord,
  status: NonNullable<BrowserShellWorkspaceRecord['worktree']>['status'],
  errorMessage?: string | null,
): BrowserShellWorkspaceRecord {
  const now = Date.now()
  return {
    ...workspace,
    updatedAt: now,
    worktree: workspace.worktree
      ? {
          ...workspace.worktree,
          status,
          errorMessage: errorMessage ?? null,
          lastErrorAt: errorMessage ? now : null,
        }
      : undefined,
  }
}

function findWorktreeRecord(request: BrowserShellDeleteWorktreeRequest): BrowserShellWorkspaceRecord | null {
  const workspaceId = request.workspaceId?.trim()
  const rootPath = normalizeOptionalPath(request.rootPath)
  const worktreePath = normalizeOptionalPath(request.worktreePath)
  return readWorktreesMetadata().find((record) =>
    (workspaceId && record.id === workspaceId) ||
    (rootPath && path.resolve(record.rootPath) === rootPath) ||
    (worktreePath && record.worktree && path.resolve(record.worktree.path) === worktreePath)
  ) ?? null
}

function findWorktreeRecordIndex(
  records: readonly BrowserShellWorkspaceRecord[],
  request: BrowserShellDeleteWorktreeRequest,
): number {
  const workspaceId = request.workspaceId?.trim()
  const rootPath = normalizeOptionalPath(request.rootPath)
  const worktreePath = normalizeOptionalPath(request.worktreePath)
  return records.findIndex((record) =>
    (workspaceId && record.id === workspaceId) ||
    (rootPath && path.resolve(record.rootPath) === rootPath) ||
    (worktreePath && record.worktree && path.resolve(record.worktree.path) === worktreePath)
  )
}

function isRadiusManagedWorktreeRecord(record: BrowserShellWorkspaceRecord): boolean {
  return (
    record.kind === 'worktree' &&
    record.worktree?.managedBy === 'radius' &&
    record.worktree.createdBy === 'radius' &&
    isPathInside(worktreesRoot(), record.worktree.path)
  )
}

function isProtectedRecord(record: BrowserShellWorkspaceRecord, protectedPaths: readonly string[]): boolean {
  const candidatePaths = [record.rootPath, record.worktree?.path].filter((candidate): candidate is string => Boolean(candidate))
  return candidatePaths.some((candidate) =>
    protectedPaths.some((protectedPath) => pathsOverlap(candidate, protectedPath)),
  )
}

async function removeWorktreeFromGit(record: BrowserShellWorkspaceRecord): Promise<void> {
  const worktreePath = record.worktree?.path
  if (!worktreePath) return
  if (!existsSync(worktreePath)) return

  const gitRoot = record.worktree?.gitRoot
  const cwd = gitRoot && isDirectory(gitRoot) ? gitRoot : worktreePath
  try {
    await git(cwd, ['worktree', 'remove', '--force', worktreePath])
    cleanupAllocatedPath(worktreePath)
  } catch (error) {
    if (!existsSync(worktreePath)) return
    if (!isDirectory(gitRoot ?? '')) {
      rmSync(worktreePath, { recursive: true, force: true })
      cleanupAllocatedPath(worktreePath)
      return
    }
    throw error
  }
}

function lifecycleEnvironment(record: BrowserShellWorkspaceRecord): NodeJS.ProcessEnv {
  const sourceProjectPath = record.sourceProjectPath ?? record.rootPath
  const settings = getProjectSettingsSnapshot(sourceProjectPath).effective
  return {
    ...process.env,
    ...getProjectSettingsEnvironment(sourceProjectPath),
    RADIUS_DEFAULT_BRANCH: settings.git.baseRef,
    RADIUS_PROJECT_ROOT: sourceProjectPath,
    RADIUS_WORKSPACE_NAME: record.label,
    RADIUS_WORKSPACE_PATH: record.rootPath,
  }
}

function runLifecycleScript(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let finishing = false
    const child = spawnWorktreeProcess(
      process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : '/bin/zsh',
      process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-lc', command],
      {
        cwd,
        env,
      },
    )
    const finish = (error?: Error, exitCode: number | string | null = null) => {
      if (finishing) return
      finishing = true
      clearTimeout(timer)
      void terminateSetupProcessTree(child).then((stopped) => {
        if (!stopped) reject(new Error('Archive script left running processes. The worktree was preserved.'))
        else if (error) reject(new WorktreeGitError(error.message, stdout, stderr, exitCode))
        else resolve()
      }, reject)
    }
    const timer = setTimeout(() => finish(new Error('Archive script timed out.')), LIFECYCLE_SCRIPT_TIMEOUT_MS)
    const collect = (chunk: string, stream: 'stdout' | 'stderr') => {
      if (stdout.length + stderr.length + chunk.length > 64 * 1024 * 1024) {
        finish(new Error('Archive script output exceeded the limit.'))
      } else if (stream === 'stdout') stdout += chunk
      else stderr += chunk
    }
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => collect(chunk, 'stdout'))
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => collect(chunk, 'stderr'))
    child.once('error', (error) => finish(error))
    child.once('exit', (code, signal) => finish(
      code === 0 ? undefined : new Error(`Archive script exited with ${signal ?? code}.`), code ?? signal,
    ))
  })
}

function branchMatchesBaseRef(branch: string, baseRef: string): boolean {
  const normalizedBase = baseRef.replace(/^refs\/heads\//, '').split('/').at(-1) ?? ''
  return Boolean(normalizedBase) && branch === normalizedBase
}

export function listRadiusWorktrees(): BrowserShellListWorktreesResponse {
  return {
    success: true,
    worktrees: readWorktreesMetadata(),
  }
}

export function updateRadiusWorktreeBranch(options: {
  rootPath: string
  branch: string | null
}): BrowserShellWorkspaceRecord | null {
  const rootPath = normalizeOptionalPath(options.rootPath)
  if (!rootPath) return null

  const records = readWorktreesMetadata()
  const index = records.findIndex((record) =>
    path.resolve(record.rootPath) === rootPath ||
    (record.worktree?.path && path.resolve(record.worktree.path) === rootPath)
  )
  const current = records[index]
  if (!current?.worktree) return null

  const branch = options.branch?.trim() || null
  if (current.worktree.branch === branch) return current

  const updated: BrowserShellWorkspaceRecord = {
    ...current,
    updatedAt: Date.now(),
    worktree: {
      ...current.worktree,
      branch,
    },
  }
  writeWorktreesMetadata(records.map((record, recordIndex) =>
    recordIndex === index ? updated : record,
  ))
  notifyWorktreeMetadataChanged()
  return updated
}

export function touchRadiusWorktreeWorkspace(options: {
  rootPath?: string | null
  workspaceId?: string | null
}): BrowserShellWorkspaceRecord | null {
  const workspaceId = options.workspaceId?.trim()
  const rootPath = normalizeOptionalPath(options.rootPath)
  if (!workspaceId && !rootPath) return null

  const records = readWorktreesMetadata()
  const index = records.findIndex((record) =>
    (workspaceId && record.id === workspaceId) ||
    (rootPath && path.resolve(record.rootPath) === rootPath)
  )
  if (index < 0) return null

  const now = Date.now()
  const touched = {
    ...records[index],
    lastUsedAt: now,
    updatedAt: now,
  }
  writeWorktreesMetadata([
    touched,
    ...records.slice(0, index),
    ...records.slice(index + 1),
  ])
  return touched
}

export function resolveSourceProjectPathForWorkspace(projectPath: string): string {
  const resolvedProjectPath = normalizeOptionalPath(projectPath)
  if (!resolvedProjectPath) return projectPath
  const record = readWorktreesMetadata().find((candidate) =>
    path.resolve(candidate.rootPath) === resolvedProjectPath ||
    (candidate.worktree && path.resolve(candidate.worktree.path) === resolvedProjectPath),
  )
  const sourceProjectPath = record?.sourceProjectPath
  return sourceProjectPath && isDirectory(sourceProjectPath)
    ? realPathForExistingDirectory(sourceProjectPath)
    : resolvedProjectPath
}

export function updateRadiusWorktreeSetupStatus(options: {
  error?: string | null
  exitCode?: number | null
  output?: string
  projectPath: string
  status: NonNullable<NonNullable<BrowserShellWorkspaceRecord['worktree']>['setup']>['status']
}): BrowserShellWorkspaceRecord | null {
  const resolvedProjectPath = normalizeOptionalPath(options.projectPath)
  if (!resolvedProjectPath) return null
  const records = readWorktreesMetadata()
  const index = records.findIndex((record) =>
    path.resolve(record.rootPath) === resolvedProjectPath ||
    (record.worktree && path.resolve(record.worktree.path) === resolvedProjectPath),
  )
  if (index < 0) return null
  const updated = withWorktreeSetupStatus(records[index], options.status, options)
  writeWorktreesMetadata(records.map((record, candidateIndex) => candidateIndex === index ? updated : record))
  notifyWorktreeMetadataChanged()
  return updated
}

export async function createRadiusWorktree(
  request: BrowserShellCreateWorktreeRequest,
  options: {
    allowStaleRemote?: boolean
    onPrepared?: (workspace: BrowserShellWorkspaceRecord) => void
  } = {},
): Promise<BrowserShellCreateWorktreeResponse> {
  let label = normalizeLabel(request.label)
  if (!label) {
    return { success: false, error: 'Worktree name is required.', errorType: 'invalid-label' }
  }
  const labelKey = worktreeLabelKey(label)
  if (!request.autoLabel && readWorktreesMetadata().some((record) => worktreeLabelKey(record.label) === labelKey)) {
    return {
      success: false,
      error: `A worktree named “${label}” already exists. Choose a different name.`,
      errorType: 'duplicate-label',
    }
  }

  const sourceProjectPath = request.sourceProjectPath?.trim() ?? ''
  if (!sourceProjectPath || !path.isAbsolute(sourceProjectPath) || !isDirectory(sourceProjectPath)) {
    return { success: false, error: 'Source project folder was not found.', errorType: 'invalid-source' }
  }
  const sourceProjectRealPath = realPathForExistingDirectory(sourceProjectPath)
  const gitRoot = await resolveGitRoot(sourceProjectRealPath)
  if (!gitRoot) {
    return { success: false, error: 'Source project is not a Git repository.', errorType: 'not-git-repository' }
  }
  const takenLabels = new Set(readWorktreesMetadata().map((record) => worktreeLabelKey(record.label)))
  if (request.autoLabel) {
    const baseLabel = label
    let suffix = 2
    while (takenLabels.has(worktreeLabelKey(`${baseLabel}_${suffix}`))) suffix += 1
    label = `${baseLabel}_${suffix}`
  } else if (takenLabels.has(labelKey)) {
    return {
      success: false,
      error: `A worktree named “${label}” already exists. Choose a different name.`,
      errorType: 'duplicate-label',
    }
  }
  const projectRelativePath = relativePathInsideGitRoot(gitRoot, sourceProjectRealPath)
  if (projectRelativePath === null) {
    return { success: false, error: 'Source project folder was not found.', errorType: 'invalid-source' }
  }

  const settingsSnapshot = getProjectSettingsSnapshot(sourceProjectRealPath)
  const projectSettings = settingsSnapshot.effective

  if (request.debugScenario === 'fail-before-prepared') {
    return {
      success: false,
      error: 'Debug: forced failure before preparing the worktree.',
      errorType: 'git-command-failed',
    }
  }

  let worktreePath = ''
  try {
    worktreePath = allocateWorktreePath(gitRoot, request.requestId)
  } catch (error) {
    return { success: false, error: getErrorMessage(error), errorType: 'path-conflict' }
  }

  const startingState: BrowserShellWorktreeStartingState =
    request.startingState === 'working-tree' ? 'working-tree' : 'head'
  // Default to user-saved: an unspecified origin must never expose the worktree
  // to auto-cleanup. Only explicit session-scoped scratch opts into pruning.
  const origin: BrowserShellWorktreeOrigin = request.origin === 'session' ? 'session' : 'user'
  const requestedStartingRef = request.startingRef?.trim()
    ? normalizeStartingRef(request.startingRef)
    : normalizeStartingRef(projectSettings.git.baseRef)
  let workspace = createWorkspaceRecord({
    gitRoot,
    label,
    origin,
    ownerId: request.ownerId,
    projectRelativePath,
    sourceProjectPath,
    startingRef: requestedStartingRef,
    startingState,
    status: 'creating',
    settingsRevision: settingsSnapshot.revision,
    setupConfigured: Boolean(projectSettings.scripts.setup.trim()),
    worktreePath,
  })
  const discardPreparedWorkspace = (): void => {
    removeWorktreeRecord(workspace.id)
    forgetNewbornWorktree(worktreePath)
    cleanupAllocatedPath(worktreePath)
    notifyWorktreeMetadataChanged()
  }
  upsertWorktreeRecord(workspace)
  notifyWorktreeMetadataChanged()
  try {
    options.onPrepared?.(workspace)
  } catch (error) {
    // The renderer notification is an optimization. A closed renderer must
    // never turn an otherwise valid Git operation into a failed worktree.
    console.warn('[worktrees] failed to report prepared worktree:', error)
  }

  if (request.debugScenario === 'slow-success') {
    await new Promise((resolve) => setTimeout(resolve, 8_000))
  }
  if (request.debugScenario === 'fail-after-prepared') {
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    discardPreparedWorkspace()
    return {
      success: false,
      error: 'Debug: forced failure after preparing the worktree.',
      errorType: 'git-command-failed',
    }
  }

  let startingRef: string
  try {
    startingRef = request.startingRef?.trim()
      ? normalizeStartingRef(request.startingRef)
      : options.allowStaleRemote
        ? await resolveLocallyAvailableStartingRef(
            gitRoot,
            projectSettings.git.baseRef,
            projectSettings.git.remote,
          )
        : await resolveConfiguredStartingRef(
            gitRoot,
            projectSettings.git.baseRef,
            projectSettings.git.remote,
          )
  } catch (error) {
    const remote = projectSettings.git.remote.trim() || 'origin'
    let localFallbackRef: string | null = null
    let remoteHttpsHostname: string | null = null
    try {
      const candidate = await resolveLocallyAvailableStartingRef(
        gitRoot,
        projectSettings.git.baseRef,
        projectSettings.git.remote,
      )
      if (await hasCommitRef(gitRoot, candidate)) localFallbackRef = candidate
    } catch {
      // The original remote-sync error remains the useful failure to report.
    }
    try {
      const { stdout } = await git(gitRoot, ['remote', 'get-url', remote])
      const remoteUrl = new URL(stdout.trim())
      remoteHttpsHostname = remoteUrl.protocol === 'https:'
        ? remoteUrl.hostname.toLowerCase()
        : null
    } catch {
      // A missing or invalid remote is already described by the sync failure.
    }
    discardPreparedWorkspace()
    return {
      success: false,
      error: getErrorMessage(error),
      errorType: 'remote-sync-failed',
      remote,
      remoteHttpsHostname,
      requestedRef: projectSettings.git.baseRef.trim() || null,
      localFallbackRef,
    }
  }
  if (!await hasCommitRef(gitRoot, startingRef)) {
    discardPreparedWorkspace()
    return {
      success: false,
      error: startingRef === 'HEAD'
        ? 'Source project has no HEAD commit yet. Make an initial commit before creating a worktree.'
        : `Starting ref "${startingRef}" was not found.`,
      errorType: 'invalid-starting-ref',
    }
  }
  try {
    await configureProjectGitBehavior(
      gitRoot,
      projectSettings.git.remote,
      projectSettings.git.pushAutoSetupRemote,
    )
  } catch (error) {
    discardPreparedWorkspace()
    return {
      success: false,
      error: getErrorMessage(error),
      errorType: 'git-command-failed',
    }
  }
  // Allocate the on-disk parent only after the ref is validated, so a failed
  // ref check never leaves an orphaned empty directory under the worktrees root.
  mkdirSync(path.dirname(worktreePath), { recursive: true })
  workspace = {
    ...workspace,
    updatedAt: Date.now(),
    worktree: workspace.worktree
      ? { ...workspace.worktree, startingRef }
      : undefined,
  }
  upsertWorktreeRecord(workspace)
  markNewbornWorktree(worktreePath)

  try {
    const sourceDiff = await readSourceDiff(gitRoot, startingState)
    await git(gitRoot, ['worktree', 'add', '--detach', worktreePath, startingRef])
    if (request.debugScenario === 'fail-after-checkout') {
      throw new Error('Debug: forced failure after Git created the worktree.')
    }
    await applySourceDiff(worktreePath, sourceDiff)
    const branch = await readCurrentBranch(worktreePath)
    mkdirSync(workspace.rootPath, { recursive: true })
    await copyConfiguredIgnoredFiles(
      sourceProjectRealPath,
      workspace.rootPath,
      projectSettings.filesToCopy,
    )

    const readyWorkspace: BrowserShellWorkspaceRecord = {
      ...withWorktreeStatus(workspace, 'ready', null),
      worktree: workspace.worktree
        ? {
            ...workspace.worktree,
            branch,
            status: 'ready',
            errorMessage: null,
            lastErrorAt: null,
          }
        : undefined,
    }
    upsertWorktreeRecord(readyWorkspace)
    notifyWorktreeMetadataChanged()
    void cleanupRadiusWorktrees({
      protectedRootPaths: [
        workspace.rootPath,
        worktreePath,
        ...(request.protectedRootPaths ?? []),
      ],
    }).catch(() => {
      // Cleanup is opportunistic; creation should not fail after the worktree is ready.
    })
    return { success: true, workspace: readyWorkspace }
  } catch (error) {
    const errorMessage = getErrorMessage(error)
    if (await isUsableGitWorktree(worktreePath)) {
      upsertWorktreeRecord(withWorktreeStatus(workspace, 'failed', errorMessage))
    } else {
      removeWorktreeRecord(workspace.id)
      forgetNewbornWorktree(worktreePath)
      cleanupAllocatedPath(worktreePath)
    }
    notifyWorktreeMetadataChanged()
    return {
      success: false,
      error: errorMessage,
      errorType: 'git-command-failed',
    }
  }
}

export function renameRadiusWorktree(
  request: BrowserShellRenameWorktreeRequest,
): BrowserShellRenameWorktreeResponse {
  const label = normalizeLabel(request.label)
  if (!label) {
    return { success: false, error: 'Worktree name is required.', errorType: 'invalid-label' }
  }

  const records = readWorktreesMetadata()
  const index = findWorktreeRecordIndex(records, request)
  if (index < 0) {
    return { success: false, error: 'Worktree was not found.', errorType: 'not-found' }
  }

  const record = records[index]
  if (!record.worktree || !isRadiusManagedWorktreeRecord(record)) {
    return { success: false, error: 'Only Radius-managed worktrees can be renamed.', errorType: 'not-managed' }
  }
  if (record.worktree.status === 'creating' || record.worktree.status === 'deleting') {
    return { success: false, error: 'Worktree is not ready to rename yet.', errorType: 'not-ready' }
  }

  const labelKey = worktreeLabelKey(label)
  const existingDuplicate = records.find((candidate) =>
    candidate.id !== record.id &&
    worktreeLabelKey(candidate.label) === labelKey
  )
  if (existingDuplicate) {
    return {
      success: false,
      error: `A worktree named "${label}" already exists. Choose a different name.`,
      errorType: 'duplicate-label',
    }
  }

  const renamed: BrowserShellWorkspaceRecord = {
    ...record,
    label,
    updatedAt: Date.now(),
  }
  const nextRecords = records.map((candidate, candidateIndex) =>
    candidateIndex === index ? renamed : candidate,
  )
  writeWorktreesMetadata(nextRecords)
  notifyWorktreeMetadataChanged()
  return { success: true, workspace: renamed }
}

function prepareRadiusWorktreeDeletion(request: BrowserShellDeleteWorktreeRequest): PreparedWorktreeDeletion {
  const record = findWorktreeRecord(request)
  if (!record) {
    return { success: false, error: 'Worktree was not found.', errorType: 'not-found' }
  }
  if (!record.worktree || !isRadiusManagedWorktreeRecord(record)) {
    return { success: false, error: 'Only Radius-managed worktrees can be deleted.', errorType: 'not-managed' }
  }
  if (record.worktree.status === 'creating' || record.worktree.status === 'deleting') {
    return { success: false, error: 'Worktree is not ready to delete yet.', errorType: 'git-command-failed' }
  }

  const deleting = withWorktreeStatus({
    ...record,
    worktree: { ...record.worktree, deletionRequestedAt: Date.now() },
  }, 'deleting', null)
  upsertWorktreeRecord(deleting)
  notifyWorktreeMetadataChanged()
  return { success: true, record: deleting }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new WorkspaceActivityError(message, false)), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function quiesceWorktreeActivity(
  record: BrowserShellWorkspaceRecord,
  policy: NonNullable<WorktreeDeletionOptions['activityPolicy']>,
): Promise<void> {
  const projectPath = record.worktree?.path ?? record.rootPath
  const owners = getWorkspaceActivityOwners()
  const tabScope = { workspaceId: record.id, rootPath: projectPath }
  const setupRequest: BrowserShellDeleteWorktreeRequest = {
    workspaceId: record.id,
    rootPath: record.rootPath,
    ...(record.worktree?.path ? { worktreePath: record.worktree.path } : {}),
  }

  if (policy === 'require-idle') {
    const activeOwners = [
      owners.tabs.hasActive(tabScope) ? 'tabs' : null,
      owners.setup.hasActive(setupRequest) ? 'setup' : null,
      owners.terminal.hasActiveProject(projectPath) ? 'terminal' : null,
      owners.chat.hasActiveProject(projectPath) ? 'agent' : null,
      owners.claude.hasActiveProject(projectPath) ? 'Claude session' : null,
      owners.projectGit.hasActiveProjectGitChangeWatch(projectPath) ? 'Git watcher' : null,
    ].filter((owner): owner is string => Boolean(owner))
    if (activeOwners.length > 0) {
      throw new WorkspaceActivityError(
        `Automatic cleanup skipped an active worktree (${activeOwners.join(', ')}).`,
        true,
      )
    }
    return
  }

  const shutdownTasks = [
    () => owners.tabs.stop(tabScope),
    () => owners.setup.stop(setupRequest, 'The worktree was deleted before setup finished.'),
    () => owners.terminal.stopProject(projectPath).then((result) => {
      if (result.remainingCount > 0) throw new Error(`${result.remainingCount} terminal session(s) did not stop.`)
    }),
    () => owners.chat.stopProject(projectPath).then((result) => {
      if (result.remainingCount > 0) throw new Error(`${result.remainingCount} agent turn(s) did not stop.`)
    }),
    () => owners.claude.stopProject(projectPath, 'worktree-deletion').then((result) => {
      if (result.remainingCount > 0) throw new Error(`${result.remainingCount} Claude session(s) did not stop.`)
    }),
    () => owners.projectGit.closeProjectGitChangeWatches(projectPath).then(() => undefined),
  ]
  const shutdown = Promise.allSettled(shutdownTasks.map((stop) => Promise.resolve().then(stop)))
  activeWorktreeShutdowns.set(record.id, shutdown)
  void shutdown.then(() => activeWorktreeShutdowns.delete(record.id))
  const results = await withTimeout(
    shutdown,
    WORKTREE_QUIESCENCE_TIMEOUT_MS,
    'Timed out while stopping workspace activity. The worktree was preserved.',
  )
  const failures = results.flatMap((result) =>
    result.status === 'rejected'
      ? [result.reason instanceof Error ? result.reason.message : String(result.reason)]
      : [])
  if (failures.length > 0) {
    throw new WorkspaceActivityError(
      `Could not stop workspace activity: ${failures.join(' ')}`,
      false,
    )
  }
}

async function hasWorktreeActivity(record: BrowserShellWorkspaceRecord): Promise<boolean> {
  const projectPath = record.worktree?.path ?? record.rootPath
  const owners = getWorkspaceActivityOwners()
  const setupRequest: BrowserShellDeleteWorktreeRequest = {
    workspaceId: record.id,
    rootPath: record.rootPath,
    ...(record.worktree?.path ? { worktreePath: record.worktree.path } : {}),
  }
  return owners.tabs.hasActive({ workspaceId: record.id, rootPath: projectPath }) ||
    owners.setup.hasActive(setupRequest) ||
    owners.terminal.hasActiveProject(projectPath) ||
    owners.chat.hasActiveProject(projectPath) ||
    owners.claude.hasActiveProject(projectPath) ||
    owners.projectGit.hasActiveProjectGitChangeWatch(projectPath)
}

async function finishRadiusWorktreeDeletion(
  record: BrowserShellWorkspaceRecord,
  options: WorktreeDeletionOptions,
): Promise<BrowserShellDeleteWorktreeResponse> {
  try {
    await quiesceWorktreeActivity(record, options.activityPolicy ?? 'cancel')
    const sourceProjectPath = record.sourceProjectPath ?? record.rootPath
    const settings = getProjectSettingsSnapshot(sourceProjectPath).effective
    const archiveCommand = settings.scripts.archive.trim()
    if (options.runArchiveHook !== false && archiveCommand && isDirectory(record.rootPath)) {
      await runLifecycleScript(archiveCommand, record.rootPath, lifecycleEnvironment(record))
    }
    const branch = record.worktree?.path && isDirectory(record.worktree.path)
      ? await readCurrentBranch(record.worktree.path)
      : record.worktree?.branch ?? null
    await removeWorktreeFromGit(record)
    if (
      options.deleteBranch !== false &&
      settings.git.deleteBranchOnArchive &&
      branch &&
      !branchMatchesBaseRef(branch, settings.git.baseRef)
    ) {
      const gitRoot = record.worktree?.gitRoot
      if (gitRoot && isDirectory(gitRoot)) {
        try {
          await git(gitRoot, ['branch', '-D', branch])
        } catch (error) {
          console.warn(`[worktrees] Failed to delete archived branch "${branch}":`, getErrorMessage(error))
        }
      }
    }
    removeWorktreeRecord(record.id)
    if (record.worktree?.path) {
      forgetNewbornWorktree(record.worktree.path)
    }
    notifyWorktreeMetadataChanged()
    return { success: true, workspaceId: record.id }
  } catch (error) {
    const activityError = error instanceof WorkspaceActivityError ? error : null
    const latestRecord = findWorktreeRecord({ workspaceId: record.id }) ?? record
    const failedRecord = activityError?.busy && latestRecord.worktree
      ? { ...latestRecord, worktree: { ...latestRecord.worktree, deletionRequestedAt: undefined } }
      : latestRecord
    upsertWorktreeRecord(withWorktreeStatus(
      failedRecord,
      activityError?.busy ? 'ready' : 'failed',
      activityError?.busy ? null : getErrorMessage(error),
    ))
    notifyWorktreeMetadataChanged()
    return {
      success: false,
      error: getErrorMessage(error),
      errorType: activityError ? 'activity-shutdown-failed' : 'git-command-failed',
    }
  }
}

export function startDeletingRadiusWorktree(
  request: BrowserShellDeleteWorktreeRequest,
  options: WorktreeDeletionOptions = {},
): StartedWorktreeDeletion {
  const existingRecord = findWorktreeRecord(request)
  const existingCompletion = existingRecord ? activeWorktreeDeletions.get(existingRecord.id) : undefined
  if (existingRecord && existingCompletion) {
    return {
      response: { success: true, workspaceId: existingRecord.id },
      completion: existingCompletion,
    }
  }

  const prepared = prepareRadiusWorktreeDeletion(request)
  if (!prepared.success) {
    return { response: prepared }
  }

  const roots = [prepared.record.rootPath, prepared.record.worktree?.path]
    .filter((root): root is string => Boolean(root))
  blockWorkspaceActivity(prepared.record.id, roots)
  const completion = finishRadiusWorktreeDeletion(prepared.record, options)
  activeWorktreeDeletions.set(prepared.record.id, completion)
  void completion.then((response) => {
    const release = () => {
      if (response.success || findWorktreeRecord({ workspaceId: prepared.record.id })?.worktree?.status === 'ready') {
        unblockWorkspaceActivity(prepared.record.id)
      }
      activeWorktreeDeletions.delete(prepared.record.id)
    }
    const shutdown = activeWorktreeShutdowns.get(prepared.record.id)
    if (shutdown) void shutdown.then(release)
    else release()
    worktreeDeletionFinishedListener?.({
      workspaceId: prepared.record.id,
      rootPath: prepared.record.worktree?.path ?? prepared.record.rootPath,
      response,
    })
  })
  notifyWorktreeDeletionAccepted(prepared.record)
  return {
    response: { success: true, workspaceId: prepared.record.id },
    completion,
  }
}

export async function deleteRadiusWorktree(
  request: BrowserShellDeleteWorktreeRequest,
  options: WorktreeDeletionOptions = {},
): Promise<BrowserShellDeleteWorktreeResponse> {
  const deletion = startDeletingRadiusWorktree(request, options)
  if (!deletion.response.success) return deletion.response
  return deletion.completion ?? deletion.response
}

export async function waitForActiveWorktreeDeletions(): Promise<void> {
  await Promise.allSettled([...activeWorktreeDeletions.values(), ...activeWorktreeShutdowns.values()])
}

export async function recoverRadiusWorktreeAfterFailedDeletion(
  request: BrowserShellDeleteWorktreeRequest,
): Promise<boolean> {
  const record = findWorktreeRecord(request)
  if (!record?.worktree || !isRadiusManagedWorktreeRecord(record)) return false
  if (activeWorktreeDeletions.has(record.id) || activeWorktreeShutdowns.has(record.id)) return false
  if (record.worktree.status === 'ready') return true
  if (!await isUsableGitWorktree(record.worktree.path)) return false

  const branch = await readCurrentBranch(record.worktree.path)
  const recovered = withWorktreeStatus(record, 'ready', null)
  upsertWorktreeRecord({
    ...recovered,
    worktree: recovered.worktree
      ? { ...recovered.worktree, branch, deletionRequestedAt: undefined }
      : undefined,
  })
  unblockWorkspaceActivity(record.id)
  notifyWorktreeMetadataChanged()
  return true
}

export async function reconcileInterruptedRadiusWorktreeDeletions(): Promise<{
  finalizedCount: number
  failedCount: number
}> {
  const records = readWorktreesMetadata()
  const interrupted = records.filter((record) => record.worktree?.status === 'deleting' || record.worktree?.deletionRequestedAt)
  if (interrupted.length === 0) return { finalizedCount: 0, failedCount: 0 }

  const finalizedIds = new Set<string>()
  const failedById = new Map<string, BrowserShellWorkspaceRecord>()
  for (const record of interrupted) {
    const worktreePath = record.worktree?.path ?? record.rootPath
    if (!existsSync(worktreePath)) {
      const gitRoot = record.worktree?.gitRoot
      if (gitRoot && isDirectory(gitRoot)) {
        await git(gitRoot, ['worktree', 'prune']).catch((error) => {
          console.warn('[worktrees] failed to prune an interrupted deletion:', getErrorMessage(error))
        })
      }
      finalizedIds.add(record.id)
      forgetNewbornWorktree(worktreePath)
      continue
    }

    blockWorkspaceActivity(record.id, [record.rootPath, worktreePath])

    const usable = await isUsableGitWorktree(worktreePath)
    const message = usable
      ? 'Deletion was interrupted before completion. Retry deletion.'
      : 'Deletion was interrupted and left a partial worktree. Files were preserved; retry deletion or recover them manually.'
    failedById.set(record.id, withWorktreeStatus({
      ...record,
      ...(record.worktree ? { worktree: { ...record.worktree, deletionRequestedAt: record.worktree.deletionRequestedAt ?? Date.now() } } : {}),
    }, 'failed', message))
  }

  writeWorktreesMetadata(records
    .filter((record) => !finalizedIds.has(record.id))
    .map((record) => failedById.get(record.id) ?? record))
  notifyWorktreeMetadataChanged()
  return { finalizedCount: finalizedIds.size, failedCount: failedById.size }
}

export async function archiveRadiusWorktreeForHistory(
  request: BrowserShellDeleteWorktreeRequest,
  options: { removeWorktree?: boolean } = {},
): Promise<ArchiveRadiusWorktreeForHistoryResult> {
  const record = findWorktreeRecord(request)
  if (!record?.worktree || !isRadiusManagedWorktreeRecord(record)) {
    return { success: false, error: 'Worktree was not found.' }
  }

  if (record.worktree.origin !== 'session') {
    return { success: true, workspace: record, worktreeRemoved: false }
  }

  if (record.worktree.status !== 'ready') {
    return { success: false, error: 'Worktree is not ready to archive.' }
  }

  const snapshotId = randomUUID()
  let archiveRefCreated = false
  try {
    const [baseCommit, archiveState] = await Promise.all([
      readHeadCommit(record.worktree.path),
      readWorktreeArchiveState(record.worktree.path),
    ])
    const snapshot: SessionWorktreeArchiveSnapshot = {
      version: WORKTREE_ARCHIVE_VERSION,
      workspace: record,
      baseCommit,
      ...archiveState,
    }
    await git(record.worktree.gitRoot, [
      'update-ref',
      worktreeArchiveRef(snapshotId),
      baseCommit,
    ])
    archiveRefCreated = true
    writeUtf8Atomic(worktreeArchivePath(snapshotId), `${JSON.stringify(snapshot)}\n`)

    if (options.removeWorktree === false) {
      return {
        success: true,
        workspace: record,
        snapshotId,
        worktreeRemoved: false,
      }
    }

    const deletion = await deleteRadiusWorktree(request)
    if (!deletion.success) {
      rmSync(worktreeArchivePath(snapshotId), { force: true })
      await git(record.worktree.gitRoot, [
        'update-ref',
        '-d',
        worktreeArchiveRef(snapshotId),
      ]).catch(() => {})
      return { success: false, error: deletion.error }
    }
    return {
      success: true,
      workspace: record,
      snapshotId,
      worktreeRemoved: true,
    }
  } catch (error) {
    rmSync(worktreeArchivePath(snapshotId), { force: true })
    if (archiveRefCreated) {
      await git(record.worktree.gitRoot, [
        'update-ref',
        '-d',
        worktreeArchiveRef(snapshotId),
      ]).catch(() => {})
    }
    return { success: false, error: getErrorMessage(error) }
  }
}

function readSessionWorktreeArchive(snapshotId: string): SessionWorktreeArchiveSnapshot | null {
  try {
    const parsed = JSON.parse(readFileSync(worktreeArchivePath(snapshotId), 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object') return null
    const snapshot = parsed as SessionWorktreeArchiveSnapshot
    if (
      snapshot.version !== WORKTREE_ARCHIVE_VERSION ||
      !snapshot.workspace?.worktree ||
      typeof snapshot.baseCommit !== 'string' ||
      (snapshot.stagedDiff !== null && typeof snapshot.stagedDiff !== 'string') ||
      (snapshot.workingDiff !== null && typeof snapshot.workingDiff !== 'string') ||
      (snapshot.untrackedDiff !== null && typeof snapshot.untrackedDiff !== 'string')
    ) {
      return null
    }
    return snapshot
  } catch {
    return null
  }
}

export async function restoreRadiusWorktreeFromHistory(
  snapshotId: string,
  options: { consumeSnapshot?: boolean } = {},
): Promise<BrowserShellCreateWorktreeResponse> {
  const snapshot = readSessionWorktreeArchive(snapshotId)
  if (!snapshot?.workspace.worktree) {
    return { success: false, error: 'Archived worktree snapshot was not found.', errorType: 'invalid-source' }
  }

  const sourceProjectPath = snapshot.workspace.sourceProjectPath ?? snapshot.workspace.worktree.gitRoot
  const response = await createRadiusWorktree({
    sourceProjectPath,
    label: snapshot.workspace.label,
    startingRef: snapshot.baseCommit,
    startingState: 'head',
    origin: 'session',
    ownerId: snapshot.workspace.worktree.ownerId,
  })
  if (!response.success) return response

  try {
    await applyWorktreeArchiveState(
      response.workspace.worktree?.path ?? response.workspace.rootPath,
      snapshot,
    )
    if (options.consumeSnapshot !== false) {
      await deleteRadiusWorktreeHistorySnapshot(snapshotId)
    }
    return response
  } catch (error) {
    await deleteRadiusWorktree({ workspaceId: response.workspace.id })
    return { success: false, error: getErrorMessage(error), errorType: 'git-command-failed' }
  }
}

export async function deleteRadiusWorktreeHistorySnapshot(snapshotId: string): Promise<void> {
  const snapshot = readSessionWorktreeArchive(snapshotId)
  if (snapshot?.workspace.worktree?.gitRoot) {
    await git(snapshot.workspace.worktree.gitRoot, [
      'update-ref',
      '-d',
      worktreeArchiveRef(snapshotId),
    ]).catch(() => {})
  }
  rmSync(worktreeArchivePath(snapshotId), { force: true })
}

export async function cleanupRadiusWorktrees(options: CleanupOptions = {}): Promise<CleanupResult> {
  pruneNewbornWorktrees()
  const protectedPaths = normalizeProtectedPaths(options.protectedRootPaths)
  const records = readWorktreesMetadata()
  const candidates = records
    .filter((record) =>
      isRadiusManagedWorktreeRecord(record) &&
      record.worktree?.status === 'ready' &&
      record.worktree.setup?.status !== 'running' &&
      // User-saved worktrees are permanent: they are only ever removed through an
      // explicit delete. Only ephemeral session scratch is eligible for pruning.
      record.worktree.origin === 'session' &&
      !record.worktree.ownerId &&
      !isNewbornWorktree(record.worktree.path) &&
      !isProtectedRecord(record, protectedPaths)
    )
    .sort((first, second) =>
      (second.lastUsedAt || second.updatedAt || second.createdAt) -
      (first.lastUsedAt || first.updatedAt || first.createdAt)
    )

  const deleteCandidates = candidates.slice(WORKTREE_KEEP_COUNT)
  const deletedIds = new Set<string>()

  for (const record of deleteCandidates) {
    if (await hasWorktreeActivity(record)) continue
    const deletion = await deleteRadiusWorktree(
      { workspaceId: record.id },
      {
        activityPolicy: 'require-idle',
        deleteBranch: false,
        runArchiveHook: false,
      },
    )
    if (deletion.success) {
      deletedIds.add(record.id)
    }
  }

  return {
    deletedCount: deletedIds.size,
    keptCount: Math.max(0, candidates.length - deletedIds.size),
  }
}
