import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)

/**
 * `node:test` skip reason for tests that spawn the pinned Electron binary.
 * Resolves the binary the way `require('electron')` does, but without its
 * download-on-miss side effect, so a worktree whose Electron download never
 * ran reports the test as skipped instead of failing.
 *
 * In CI a macOS job without the binary is a broken job, not a skip: a job
 * that never fetched it reported these tests as passing without launching
 * Electron once. So it throws there, and the job must run
 * scripts/ensure-electron.cjs first.
 */
export function electronBinarySkipReason(): string | false {
  if (process.platform !== 'darwin') return 'Electron runtime tests run on macOS only.'
  const missing = missingElectronBinary()
  if (missing && process.env.CI) {
    throw new Error(`${missing} CI must run scripts/ensure-electron.cjs before the tests that launch Electron.`)
  }
  return missing
}

function missingElectronBinary(): string | false {
  let packageDir: string
  try {
    packageDir = dirname(require.resolve('electron/package.json'))
  } catch {
    return 'The electron package is not installed.'
  }
  const pathFile = join(packageDir, 'path.txt')
  if (!existsSync(pathFile)) return 'The Electron binary has not been downloaded (no path.txt).'
  const executable = readFileSync(pathFile, 'utf8')
  const distDir = process.env.ELECTRON_OVERRIDE_DIST_PATH || join(packageDir, 'dist')
  const fullPath = join(distDir, executable)
  return existsSync(fullPath) ? false : `The Electron binary is missing at ${fullPath}.`
}
