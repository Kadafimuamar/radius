import path from 'node:path'
import { userInfo } from 'node:os'

/** Historical budgeted protocol; retained for rejecting old hard-budget requests. */
export const CODEX_RESTRICTED_HTML_REVIEWED_RUNTIME_VERSION = '0.164.0'
/** Subscription candidate: exact executable hash, OS boundary, effective
 * restrictions and subscription account are checked before every turn. */
export const CODEX_SUBSCRIPTION_HTML_RUNTIME_VERSION = '0.171.0'
export const CODEX_RESTRICTED_HTML_LAUNCHER = '/usr/bin/sandbox-exec'

function literal(value: string): string {
  if (!path.isAbsolute(value) || path.normalize(value) !== value || /\p{Cc}/u.test(value)) {
    throw new Error('Restricted generation requires canonical absolute paths.')
  }
  return `(literal ${JSON.stringify(value)})`
}

function subtree(value: string): string {
  literal(value)
  if (value === '/') throw new Error('Restricted generation cannot grant the filesystem root.')
  return `(subpath ${JSON.stringify(value)})`
}

/**
 * Native permissions govern model tools; this additional OS boundary governs
 * the app-server itself, including implicit context discovery before a turn.
 * Auth/config and the small native bootstrap state remain native-owned;
 * generated skill caches, instructions and plugins cannot load.
 * Inference/auth networking remains native-owned, not a model tool capability.
 */
export function codexRestrictedHtmlSandbox(input: {
  executable: string
  nativeHome: string
  stateDirectory: string
  platform?: NodeJS.Platform
}): string {
  if ((input.platform ?? process.platform) !== 'darwin') throw new Error('Restricted app generation requires the verified macOS process boundary.')
  const { executable, nativeHome, stateDirectory } = input
  literal(executable); subtree(nativeHome); subtree(stateDirectory)
  // Never expose the native home through an overlapping writable run root.
  const inside = (parent: string, child: string) => child === parent || child.startsWith(`${parent}/`)
  if (inside(stateDirectory, nativeHome) || inside(nativeHome, stateDirectory)) {
    throw new Error('Native auth and app generation state must have separate roots.')
  }
  const auth = path.join(nativeHome, 'auth.json')
  const bootstrap = ['installation_id', '.sandbox_migration'].map((name) => literal(path.join(nativeHome, name)))
  const nativeTemporary = subtree(path.join(nativeHome, '.tmp'))
  // macOS's loader uses system-managed caches outside /System. Keep native OS
  // bootstrap readable; restrict user/mounted/temp data and every known native
  // context discovery name instead of accidentally denying dyld initialization.
  const privateRoots = [...new Set(['/Users', '/Volumes', '/home', '/root', '/tmp', '/private/tmp', '/private/var/folders', userInfo().homedir, nativeHome])].map(subtree)
  const reads = [literal(executable), literal(path.join(nativeHome, 'config.toml')), literal(auth), ...bootstrap, nativeTemporary, subtree(stateDirectory)]
  const writes = [subtree(stateDirectory), literal(auth), ...bootstrap, nativeTemporary, literal('/dev/null')]
  return [
    '(version 1)', '(allow default)',
    `(deny file-read-data (require-all (require-any ${privateRoots.join(' ')}) ${reads.map((allow) => `(require-not ${allow})`).join(' ')}))`,
    // Match discovery names even outside user homes (e.g. a custom mount).
    `(deny file-read-data (require-all (regex #"(^|/)(\\\\.agents|\\\\.codex|AGENTS\\\\.md|AGENTS\\\\.override\\\\.md|SKILL\\\\.md|SKILL\\\\.json|MEMORY\\\\.md|hooks\\\\.json)(/|$)") ${reads.map((allow) => `(require-not ${allow})`).join(' ')}))`,
    `(deny file-write* (require-all ${writes.map((allow) => `(require-not ${allow})`).join(' ')}))`,
    `(deny process-exec ${nativeTemporary})`,
    '(deny network-inbound)',
    // Even within a private state directory, never enable implicit context
    // discovery if a future native version attempts to create its own catalog.
    `(deny file-read-data (subpath ${JSON.stringify(path.join(nativeHome, 'skills'))}))`,
    `(deny file-write* (subpath ${JSON.stringify(path.join(nativeHome, 'skills'))}))`,
  ].join('\n')
}
