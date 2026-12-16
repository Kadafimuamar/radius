import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { amikaHostEnvironment, amikaHostOwner, hasTunnelEnrollment } from './amika-host.ts'

const label = 'com.radiusbrowser.amika-host'

function xml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/**
 * Run once on the next macOS login. Don't bootstrap or restart a live host on
 * app updates. The daemon detaches, so launchd must leave its process group alone.
 * Pass paths as arguments, never shell source. A stale job cannot start a new
 * account's host or use an API key inherited from the login environment.
 */
export function syncAmikaLoginAgent(
  directory: string,
  host: { home: string; account: string; executable: string; entry: string } | null,
): void {
  const file = join(directory, `${label}.plist`)
  if (!host || amikaHostOwner(host.home) !== host.account || !hasTunnelEnrollment(host.home)) {
    rmSync(file, { force: true })
    return
  }
  const args = [
    '/bin/sh', '-c',
    'unset AMIKA_API_KEY AMIKA_HOSTD_API_KEY; [ "$(/bin/cat "$1")" = "$2" ] || exit 0; exec "$3" "$4" up',
    label, join(host.home, 'owner'), host.account, host.executable, host.entry,
  ]
  const env = { ...amikaHostEnvironment(host.home), ELECTRON_RUN_AS_NODE: '1' }
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>RunAtLoad</key><true/>
<key>AbandonProcessGroup</key><true/>
<key>ProgramArguments</key><array>
${args.map((arg) => `<string>${xml(arg)}</string>`).join('\n')}
</array>
<key>EnvironmentVariables</key><dict>
${Object.entries(env).map(([key, value]) => `<key>${key}</key><string>${xml(value)}</string>`).join('\n')}
</dict>
</dict></plist>
`
  if (existsSync(file) && readFileSync(file, 'utf8') === plist) return
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, plist, { mode: 0o600, flag: 'wx' })
  renameSync(temporary, file)
}
