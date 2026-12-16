import {
  chmodSync,
  existsSync,
  mkdirSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const RADIUS_HOME_MODE = 0o700
const RADIUS_HOME_ENV = 'RADIUS_HOME'

export function expandRadiusBrowserHomePath(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return path.join(homedir(), value.slice(2))
  return value
}

export function ensureRadiusBrowserDir(dir: string): string {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: RADIUS_HOME_MODE })
  try {
    // Settings/profile reads revisit this directory on input paths. Checking
    // its current mode preserves permission repair without a metadata write
    // on every read. Do not cache this: another process can change the mode.
    if ((statSync(dir).mode & 0o7777) === RADIUS_HOME_MODE) return dir
  } catch {
    // If inspection fails, retain the existing best-effort permission repair.
  }
  try {
    chmodSync(dir, RADIUS_HOME_MODE)
  } catch {
    // Directory mode updates can fail on some filesystems; creation above still succeeds.
  }
  return dir
}

function configuredRadiusBrowserHome(): string | null {
  const radiusHome = process.env[RADIUS_HOME_ENV]?.trim()
  if (radiusHome) return expandRadiusBrowserHomePath(radiusHome)
  return null
}

export function radiusBrowserHome(): string {
  const configuredHome = configuredRadiusBrowserHome()
  return ensureRadiusBrowserDir(configuredHome ?? path.join(homedir(), '.radius'))
}

export function radiusBrowserStateDir(): string {
  return ensureRadiusBrowserDir(path.join(radiusBrowserHome(), 'state'))
}

export function radiusBrowserStatePath(fileName: string): string {
  return path.join(radiusBrowserStateDir(), fileName)
}
