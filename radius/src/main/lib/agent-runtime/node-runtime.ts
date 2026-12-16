import { app } from 'electron'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'

const MINIMUM_HARNESS_NODE_RUNTIME_VERSION = '22.19.0'

function parseNodeVersion(version: string): [number, number, number] | null {
  const match = version.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function isNodeVersionAtLeast(version: string, minimum: string): boolean {
  const parsed = parseNodeVersion(version)
  const parsedMinimum = parseNodeVersion(minimum)
  if (!parsed || !parsedMinimum) return false

  for (let index = 0; index < parsed.length; index += 1) {
    if (parsed[index] > parsedMinimum[index]) return true
    if (parsed[index] < parsedMinimum[index]) return false
  }
  return true
}

function getNodeRuntimeVersion(command: string, env: NodeJS.ProcessEnv = {}): string | null {
  try {
    const result = spawnSync(command, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 1500,
    })
    if (result.error || result.status !== 0) return null
    return result.stdout.trim().split(/\s+/)[0] || null
  } catch {
    return null
  }
}

function warnIncompatibleHarnessNodeRuntime(label: string, command: string, version: string | null): void {
  const reason = version ? `Node ${version}` : 'an unknown Node version'
  console.warn(
    `[browser-shell:harness] skipping ${label} (${command}) for harness workers because it resolved to ${reason}; ` +
      `Harness workers require Node ${MINIMUM_HARNESS_NODE_RUNTIME_VERSION}+ in this dependency tree.`,
  )
}

function isCompatibleHarnessNodeRuntime(label: string, command: string, env: NodeJS.ProcessEnv = {}): boolean {
  const version = getNodeRuntimeVersion(command, env)
  if (version && isNodeVersionAtLeast(version, MINIMUM_HARNESS_NODE_RUNTIME_VERSION)) return true
  warnIncompatibleHarnessNodeRuntime(label, command, version)
  return false
}

function getCompatibleEnvExecutable(...names: string[]): string | null {
  for (const name of names) {
    const value = process.env[name]?.trim()
    if (!value || !existsSync(value)) continue
    if (isCompatibleHarnessNodeRuntime(name, value)) return value
  }
  return null
}

function getElectronNodeFallback(): string {
  const helperExecPath = (process as NodeJS.Process & { helperExecPath?: string }).helperExecPath
  if (process.platform === 'darwin' && helperExecPath && existsSync(helperExecPath)) {
    return helperExecPath
  }
  return process.execPath
}

export function getHarnessNodeRuntimeCommand(): { command: string; env: NodeJS.ProcessEnv } {
  const explicitEnvNode = getCompatibleEnvExecutable(
    'RADIUS_NODE_EXEC_PATH',
    'INSPECTOR_NODE_EXEC_PATH',
  )
  if (explicitEnvNode) return { command: explicitEnvNode, env: {} }

  const inheritedEnvNode = getCompatibleEnvExecutable('npm_node_execpath', 'NODE')
  if (inheritedEnvNode) return { command: inheritedEnvNode, env: {} }

  if (!app.isPackaged && isCompatibleHarnessNodeRuntime('PATH node', 'node')) {
    return { command: 'node', env: {} }
  }

  const electronNode = {
    command: getElectronNodeFallback(),
    env: {
      ELECTRON_RUN_AS_NODE: '1',
    },
  }
  if (isCompatibleHarnessNodeRuntime('Electron Node runtime', electronNode.command, electronNode.env)) {
    return electronNode
  }

  throw new Error(
    `Harness workers require Node ${MINIMUM_HARNESS_NODE_RUNTIME_VERSION}+ to start the worker. ` +
      'Set RADIUS_NODE_EXEC_PATH to a compatible Node executable or upgrade the Node runtime used to launch Radius.',
  )
}
