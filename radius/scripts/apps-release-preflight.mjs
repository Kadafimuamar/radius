#!/usr/bin/env node
// Internal candidate admission only: no build, signing, install or publication.
// Passing this does not qualify disk capacity, package integrity or production use.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync, statfsSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const argsFingerprint = bytes => `sha256:${createHash('sha256').update(bytes).update('\0').digest('hex')}`

export function assessAppsReleaseBuild({ receipt, expectedCommit, sourceCommit, sourceFingerprint,
  worktreeRoot, executable, binaryStat, argsGnFingerprint, gnArgs, now = Date.now() }) {
  const blockers = []
  const check = (ok, message) => { if (!ok) blockers.push(message) }
  check(/^[a-f0-9]{40}$/.test(expectedCommit ?? ''), 'An exact 40-character source commit is required')
  check(sourceCommit === expectedCommit && receipt?.source?.fullCommit === expectedCommit,
    'Requested, current and built Electron source commits must match')
  check(receipt?.schemaVersion === 2, 'A canonical v2 build receipt is required')
  check(receipt?.worktreeRoot === worktreeRoot, 'Receipt belongs to another Electron worktree')
  check(receipt?.source?.fingerprint === sourceFingerprint, 'Electron source changed since the build')
  check(receipt?.build?.argsGnFingerprint === argsGnFingerprint, 'GN arguments changed since the build')
  check(receipt?.binary?.path === executable && receipt?.binary?.size === binaryStat.size
    && receipt?.binary?.mtimeMs === Math.trunc(binaryStat.mtimeMs), 'Electron executable differs from its receipt')
  const completed = Date.parse(receipt?.completedAt)
  check(Number.isFinite(completed) && completed <= now && binaryStat.mtimeMs <= completed + 1000,
    'Build completion time is missing, future-dated or older than the executable')
  for (const [key, value] of Object.entries({ is_official_build: 'true', is_debug: 'false',
    is_component_build: 'false', dcheck_always_on: 'false', chrome_pgo_phase: '2' })) {
    check(gnArgs[key] === value, `Release requires effective GN ${key} = ${value}`)
  }
  check(gnArgs.v8_builtins_profiling_log_file === '"//electron/build/pgo_profiles/electron-v8-builtins.profile"',
    'Release requires the fork-owned V8 builtins PGO profile')
  return { readyForUnsignedPackaging: blockers.length === 0, blockers,
    signingValidated: false, packageValidated: false, productionReady: false }
}

async function main(argv) {
  assert.equal(argv.length, 4, 'Usage: apps-release-preflight.mjs --electron-out <absolute out directory> --source-commit <full SHA>')
  assert.equal(argv[0], '--electron-out'); assert.equal(argv[2], '--source-commit')
  assert.match(argv[3], /^[a-f0-9]{40}$/, 'Pin the complete Electron source commit')
  const out = realpathSync(argv[1])
  assert.equal(out, argv[1], 'Use a canonical absolute output path, not a mutable selector or symlink')
  const lane = resolve(out, '../../..'), src = join(lane, 'src'), electron = join(src, 'electron')
  assert.equal(realpathSync(lane), lane)
  assert.equal(realpathSync(electron), electron)
  assert.equal(out, join(src, 'out', basename(out)), 'Output must belong to the exact Electron lane')
  const executable = join(out, 'Electron.app/Contents/MacOS/Electron')
  assert.equal(realpathSync(executable), executable, 'Executable must not redirect to another build')
  const run = (cmd, args, cwd = src) => execFileSync(cmd, args,
    { cwd, encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }).trim()
  const controller = fileURLToPath(new URL('../../scripts/electron-lanes.mjs', import.meta.url))
  const sourceCommit = run('git', ['-C', electron, 'rev-parse', 'HEAD'])
  assert.equal(run('git', ['-C', electron, 'status', '--porcelain']), '', 'Commit source changes before candidate admission')
  const sourceFingerprint = run(process.execPath, [controller, 'source-state', electron])
  const gn = JSON.parse(run(join(src, 'buildtools/mac/gn'), ['args', out, '--list', '--json']))
  const gnArgs = Object.fromEntries(gn.map(arg => [arg.name, arg.current?.value ?? arg.default?.value]))
  const receiptBytes = readFileSync(join(out, 'build-receipt.json'))
  const argsBytes = readFileSync(join(out, 'args.gn'))
  const evidence = { receipt: JSON.parse(receiptBytes), expectedCommit: argv[3], sourceCommit,
    sourceFingerprint, worktreeRoot: lane, executable, binaryStat: statSync(executable),
    argsGnFingerprint: argsFingerprint(argsBytes), gnArgs }
  const assessment = assessAppsReleaseBuild(evidence)
  const disk = statfsSync(out)
  console.log(JSON.stringify({ ...assessment, sourceCommit, sourceFingerprint, out,
    receiptSHA256: sha256(receiptBytes),
    effectiveReleaseArgs: Object.fromEntries(['is_official_build', 'is_debug', 'is_component_build',
      'dcheck_always_on', 'chrome_pgo_phase', 'v8_builtins_profiling_log_file'].map(key => [key, gnArgs[key]])),
    freeGiB: disk.bavail * disk.bsize / 1024 ** 3,
    diskCapacityQualified: false,
    limitation: 'Source/GN/executable admission, not a complete artifact attestation. Build capacity, headers/addons, packaging size, signatures and update installation need separate validation.',
  }, null, 2))
  if (!assessment.readyForUnsignedPackaging) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1 })
}
