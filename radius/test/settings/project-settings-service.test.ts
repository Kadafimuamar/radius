import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  _getProjectSettingsWatcherCountForTests,
  _setProjectSettingsGitExecForTests,
  _setProjectSettingsWatchFactoryForTests,
  getProjectSettingsSnapshot,
  openProjectSettingsFile,
  resetLocalProjectSettings,
  shutdownProjectSettingsWatchers,
  updateLocalProjectSettings,
} from '../../src/main/features/project-settings/project-settings-service.ts'
import { _setSettingsWatcherFailureCaptureForTests } from '../../src/main/lib/observability/settings-watcher-failure.ts'
import { PROJECT_SETTINGS_SCHEMA_URL } from '../../src/shared/project-settings/contracts.ts'
import { mergeEnvironmentEntries, parseEnvironmentPaste } from '../../src/renderer/internal-pages/project-settings/environment-paste.ts'

function makeProject(): string {
  const projectPath = mkdtempSync(path.join(tmpdir(), 'radius-project-settings-'))
  execFileSync('git', ['-C', projectPath, 'init'], { stdio: 'ignore' })
  mkdirSync(path.join(projectPath, '.radius'), { recursive: true })
  return projectPath
}

test('pasted dotenv variables round-trip together through private project settings without replacing unrelated values', () => {
  const projectPath = makeProject()
  try {
    writeFileSync(path.join(projectPath, '.radius/settings.toml'), 'version = 1\n[environment.variables]\nKEEP = "inherited"\nTOKEN = "old"\n')
    const initial = getProjectSettingsSnapshot(projectPath)
    const pasted = parseEnvironmentPaste('TOKEN="new-secret"\nEMPTY=\nMULTILINE="first\nsecond"\nURL=https://example.test/?a=b')
    assert.equal(pasted.kind, 'variables')
    if (pasted.kind !== 'variables') return
    const settings = structuredClone(initial.effective)
    settings.environmentVariables = mergeEnvironmentEntries(settings.environmentVariables, pasted.entries, true, () => crypto.randomUUID())
    const response = updateLocalProjectSettings({ projectPath, settings, expectedRevision: initial.revision })
    assert.equal(response.success, true)
    const saved = getProjectSettingsSnapshot(projectPath)
    assert.deepEqual(Object.fromEntries(saved.effective.environmentVariables.map(row => [row.name, row.value])), {
      KEEP: 'inherited', TOKEN: 'new-secret', EMPTY: '', MULTILINE: 'first\nsecond', URL: 'https://example.test/?a=b',
    })
    assert.ok(saved.effective.environmentVariables.filter(row => row.name !== 'KEEP').every(row => row.secret))
    const local = path.join(projectPath, '.radius/settings.local.toml')
    assert.equal(statSync(local).mode & 0o777, 0o600)
    assert.match(readFileSync(local, 'utf8'), /\[environment\.secrets\]/)
    assert.doesNotMatch(readFileSync(path.join(projectPath, '.radius/settings.toml'), 'utf8'), /new-secret|MULTILINE/)
  } finally {
    shutdownProjectSettingsWatchers()
    rmSync(projectPath, { recursive: true, force: true })
  }
})

class FakeProjectSettingsWatcher extends EventEmitter {
  closeCount = 0
  unrefCount = 0

  close(): void {
    this.closeCount += 1
  }

  unref(): this {
    this.unrefCount += 1
    return this
  }
}

test('new project settings files advertise the hosted repository schema', () => {
  const projectPath = makeProject()
  try {
    for (const layer of ['shared', 'local'] as const) {
      const response = openProjectSettingsFile({ layer, projectPath })
      assert.equal(response.success, true)
      if (!response.success) continue
      assert.match(
        readFileSync(response.path, 'utf8'),
        new RegExp(`"\\$schema" = "${PROJECT_SETTINGS_SCHEMA_URL}"\\nversion = 1\\n`),
      )
    }

    const schemaPath = path.resolve(
      import.meta.dirname,
      '../../../website/public/schemas/settings.repo.schema.json',
    )
    if (existsSync(schemaPath)) {
      const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as {
        $id?: unknown
        properties?: Record<string, unknown>
      }
      assert.equal(schema.$id, PROJECT_SETTINGS_SCHEMA_URL)
      assert.ok(schema.properties?.environment)
      assert.ok(schema.properties?.files)
      assert.ok(schema.properties?.git)
      assert.ok(schema.properties?.scripts)
    }
  } finally {
    shutdownProjectSettingsWatchers()
    rmSync(projectPath, { recursive: true, force: true })
  }
})

test('shared and local TOML merge with local field precedence', () => {
  const projectPath = makeProject()
  try {
    writeFileSync(path.join(projectPath, '.radius/settings.toml'), [
      'version = 1',
      '[environment.variables]',
      'PUBLIC = "shared"',
      'OVERRIDE = "shared"',
      '[files]',
      'include = [".env.local"]',
      '[git]',
      'base_ref = "origin/main"',
      'remote = "origin"',
      '[scripts]',
      'setup = "pnpm install"',
      '[scripts.run.dev]',
      'name = "Development"',
      'command = "pnpm dev"',
      '',
    ].join('\n'))
    writeFileSync(path.join(projectPath, '.radius/settings.local.toml'), [
      'version = 1',
      '[environment.variables]',
      'OVERRIDE = "local"',
      '[environment.secrets]',
      'TOKEN = "secret"',
      '[git]',
      'remote = "upstream"',
      '[scripts.run.dev]',
      'name = "Development"',
      'command = "pnpm dev"',
      'hide = true',
      '[scripts.run.test]',
      'name = "Tests"',
      'command = "pnpm test"',
      '',
    ].join('\n'))

    const snapshot = getProjectSettingsSnapshot(projectPath)
    assert.deepEqual(
      Object.fromEntries(snapshot.effective.environmentVariables.map((variable) => [variable.name, variable.value])),
      { PUBLIC: 'shared', OVERRIDE: 'local', TOKEN: 'secret' },
    )
    assert.equal(snapshot.effective.git.baseRef, 'origin/main')
    assert.equal(snapshot.effective.git.remote, 'upstream')
    assert.deepEqual(snapshot.effective.filesToCopy, ['.env.local'])
    assert.deepEqual(snapshot.effective.scripts.runScripts.map((script) => script.id), ['test'])
    assert.equal(snapshot.sources['environment.OVERRIDE'], 'local')
    assert.equal(snapshot.sources['scripts.setup'], 'shared')
  } finally {
    shutdownProjectSettingsWatchers()
    rmSync(projectPath, { recursive: true, force: true })
  }
})

test('local UI writes are private, conflict-aware, excluded, and resettable', () => {
  const projectPath = makeProject()
  try {
    const snapshot = getProjectSettingsSnapshot(projectPath)
    const settings = structuredClone(snapshot.effective)
    settings.environmentVariables.push({
      id: 'local:secret:TOKEN',
      name: 'TOKEN',
      secret: true,
      value: 'secret',
    })
    const multilineSetup = [
      'pnpm install',
      'radius group rename "$RADIUS_GROUP_ID" "Development"',
    ].join('\n')
    settings.scripts.setup = multilineSetup
    const response = updateLocalProjectSettings({
      expectedRevision: snapshot.revision,
      projectPath,
      settings,
    })
    assert.equal(response.success, true)
    const localPath = path.join(projectPath, '.radius/settings.local.toml')
    assert.equal(statSync(localPath).mode & 0o777, 0o600)
    const localSource = readFileSync(localPath, 'utf8')
    assert.match(localSource, /TOKEN = "secret"/)
    assert.match(localSource, new RegExp(`^"\\$schema" = "${PROJECT_SETTINGS_SCHEMA_URL}"`))
    assert.equal(getProjectSettingsSnapshot(projectPath).effective.scripts.setup, multilineSetup)
    const excludePath = execFileSync(
      'git',
      ['-C', projectPath, 'rev-parse', '--git-path', 'info/exclude'],
      { encoding: 'utf8' },
    ).trim()
    assert.match(readFileSync(path.resolve(projectPath, excludePath), 'utf8'), /\.radius\/settings\.local\.toml/)

    const conflict = updateLocalProjectSettings({
      expectedRevision: snapshot.revision,
      projectPath,
      settings,
    })
    assert.equal(conflict.success, false)
    if (!conflict.success) assert.equal(conflict.conflict, true)

    if (response.success) {
      const redactedSettings = structuredClone(response.snapshot.effective)
      const token = redactedSettings.environmentVariables.find((variable) => variable.name === 'TOKEN')
      if (token) {
        token.redacted = true
        token.value = ''
      }
      redactedSettings.scripts.setup = 'pnpm install --frozen-lockfile'
      const preserved = updateLocalProjectSettings({ projectPath, settings: redactedSettings })
      assert.equal(preserved.success, true)
      if (preserved.success) {
        assert.equal(
          preserved.snapshot.effective.environmentVariables.find((variable) => variable.name === 'TOKEN')?.value,
          'secret',
        )
      }
    }

    const reset = resetLocalProjectSettings(
      projectPath,
      undefined,
    )
    assert.equal(reset.success, true)
    if (reset.success) assert.equal(reset.snapshot.local.exists, false)
  } finally {
    shutdownProjectSettingsWatchers()
    rmSync(projectPath, { recursive: true, force: true })
  }
})

test('local UI writes keep unchanged shared fields inherited', () => {
  const projectPath = makeProject()
  try {
    writeFileSync(path.join(projectPath, '.radius/settings.toml'), [
      'version = 1',
      '[environment.variables]',
      'PUBLIC = "shared"',
      '[git]',
      'base_ref = "origin/main"',
      'remote = "origin"',
      '[scripts]',
      'setup = "pnpm install"',
      '',
    ].join('\n'))
    const snapshot = getProjectSettingsSnapshot(projectPath)
    const settings = structuredClone(snapshot.effective)
    settings.git.remote = 'upstream'
    const response = updateLocalProjectSettings({ projectPath, settings })
    assert.equal(response.success, true)
    const local = readFileSync(path.join(projectPath, '.radius/settings.local.toml'), 'utf8')
    assert.match(local, /remote = "upstream"/)
    assert.doesNotMatch(local, /base_ref|PUBLIC|setup/)
    if (response.success) {
      assert.equal(response.snapshot.sources['git.remote'], 'local')
      assert.equal(response.snapshot.sources['git.baseRef'], 'shared')
      assert.equal(response.snapshot.sources['scripts.setup'], 'shared')
    }
  } finally {
    shutdownProjectSettingsWatchers()
    rmSync(projectPath, { recursive: true, force: true })
  }
})

test('multiline TOML setup commands are preserved', () => {
  const projectPath = makeProject()
  try {
    writeFileSync(path.join(projectPath, '.radius/settings.toml'), [
      'version = 1',
      '[scripts]',
      'setup = """',
      'pnpm install --frozen-lockfile',
      '',
      'radius group rename "$RADIUS_GROUP_ID" "Development"',
      '"""',
      '',
    ].join('\n'))

    assert.equal(
      getProjectSettingsSnapshot(projectPath).effective.scripts.setup,
      [
        'pnpm install --frozen-lockfile',
        '',
        'radius group rename "$RADIUS_GROUP_ID" "Development"',
        '',
      ].join('\n'),
    )
  } finally {
    shutdownProjectSettingsWatchers()
    rmSync(projectPath, { recursive: true, force: true })
  }
})

test('project settings watcher closes after an async error and can be recreated', () => {
  const projectPath = makeProject()
  const createdWatchers: FakeProjectSettingsWatcher[] = []
  const reports: Array<{ context: Record<string, unknown>; error: unknown }> = []
  _setSettingsWatcherFailureCaptureForTests((error, context) => {
    reports.push({ context, error })
  })
  _setProjectSettingsWatchFactoryForTests(() => {
    const watcher = new FakeProjectSettingsWatcher()
    createdWatchers.push(watcher)
    return watcher
  })

  try {
    getProjectSettingsSnapshot(projectPath)
    assert.equal(createdWatchers.length, 1)
    assert.equal(createdWatchers[0].unrefCount, 1)
    assert.equal(_getProjectSettingsWatcherCountForTests(), 1)

    assert.doesNotThrow(() => {
      createdWatchers[0].emit('error', Object.assign(
        new Error(`EMFILE: too many open files, watch ${projectPath}/.radius`),
        {
          code: 'EMFILE',
          errno: -24,
          path: `${projectPath}/.radius`,
          syscall: 'watch',
        },
      ))
    })
    assert.equal(createdWatchers[0].closeCount, 1)
    assert.equal(_getProjectSettingsWatcherCountForTests(), 0)
    assert.equal(reports.length, 1)
    assert.match(String(reports[0].error), /Project settings file watcher failed \(EMFILE\)/)
    assert.deepEqual(reports[0].context, {
      scope: 'settings-watcher:project-settings',
      operation: 'watch',
      recovery: 'live-reload-disabled',
      reportThrottleMs: 60_000,
      errorCode: 'EMFILE',
      errorName: 'Error',
      errno: -24,
      syscall: 'watch',
    })
    assert.doesNotMatch(JSON.stringify(reports), new RegExp(projectPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.doesNotMatch(
      (reports[0].error as Error).stack ?? '',
      new RegExp(projectPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    )

    getProjectSettingsSnapshot(projectPath)
    assert.equal(createdWatchers.length, 2)
    assert.equal(_getProjectSettingsWatcherCountForTests(), 1)

    createdWatchers[1].emit('error', Object.assign(new Error('EMFILE: repeated'), {
      code: 'EMFILE',
      errno: -24,
      syscall: 'watch',
    }))
    assert.equal(reports.length, 1)
  } finally {
    shutdownProjectSettingsWatchers()
    _setProjectSettingsWatchFactoryForTests(null)
    _setSettingsWatcherFailureCaptureForTests(null)
    rmSync(projectPath, { recursive: true, force: true })
  }
})

test('project settings reports synchronous watcher creation failures without exposing paths', () => {
  const projectPath = makeProject()
  const reports: Array<{ context: Record<string, unknown>; error: unknown }> = []
  _setSettingsWatcherFailureCaptureForTests((error, context) => {
    reports.push({ context, error })
  })
  _setProjectSettingsWatchFactoryForTests(() => {
    throw Object.assign(new Error(`EACCES: watch ${projectPath}/.radius`), {
      code: 'EACCES',
      path: `${projectPath}/.radius`,
      syscall: 'watch',
    })
  })

  try {
    assert.doesNotThrow(() => getProjectSettingsSnapshot(projectPath))
    assert.equal(_getProjectSettingsWatcherCountForTests(), 0)
    assert.equal(reports.length, 1)
    assert.equal(reports[0].context.errorCode, 'EACCES')
    assert.doesNotMatch(
      (reports[0].error as Error).stack ?? String(reports[0].error),
      new RegExp(projectPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    )
  } finally {
    _setProjectSettingsWatchFactoryForTests(null)
    _setSettingsWatcherFailureCaptureForTests(null)
    rmSync(projectPath, { recursive: true, force: true })
  }
})

test('git exclude lookup enforces a timeout and ignores stdin/stderr when git hangs', () => {
  const projectPath = makeProject()
  const canonicalProjectPath = realpathSync(projectPath)
  const calls: Array<{
    file: string
    args: readonly string[]
    options: { encoding: string; stdio?: unknown; timeout?: number }
  }> = []

  _setProjectSettingsGitExecForTests((file, args, options) => {
    calls.push({ file, args, options })
    throw Object.assign(new Error('spawnSync git ETIMEDOUT'), {
      code: 'ETIMEDOUT',
      errno: -60,
      syscall: 'spawnSync git',
    })
  })

  try {
    const opened = openProjectSettingsFile({ layer: 'local', projectPath })
    assert.equal(opened.success, true)
    const localPath = path.join(projectPath, '.radius/settings.local.toml')
    assert.equal(existsSync(localPath), true)
    assert.equal(statSync(localPath).mode & 0o777, 0o600)

    const snapshot = getProjectSettingsSnapshot(projectPath)
    const settings = structuredClone(snapshot.effective)
    settings.git.remote = 'upstream'
    const updated = updateLocalProjectSettings({
      expectedRevision: snapshot.revision,
      projectPath,
      settings,
    })
    assert.equal(updated.success, true)
    assert.match(readFileSync(localPath, 'utf8'), /remote = "upstream"/)

    assert.equal(calls.length, 2)
    for (const call of calls) {
      assert.equal(call.file, 'git')
      assert.deepEqual(call.args, ['-C', canonicalProjectPath, 'rev-parse', '--git-path', 'info/exclude'])
      assert.equal(call.options.encoding, 'utf8')
      assert.equal(call.options.timeout, 5_000)
      assert.deepEqual(call.options.stdio, ['ignore', 'pipe', 'ignore'])
    }
  } finally {
    _setProjectSettingsGitExecForTests(null)
    shutdownProjectSettingsWatchers()
    rmSync(projectPath, { recursive: true, force: true })
  }
})
