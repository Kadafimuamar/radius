import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'

import { setAmikaHostOwner } from '@main/lib/remote-macs/amika-host.ts'
import { syncAmikaLoginAgent } from '@main/lib/remote-macs/amika-login.ts'

it('registers only enrolled Macs and forgets the login item on sign-out', () => {
  const root = mkdtempSync(join(tmpdir(), 'radius login & test-'))
  try {
    const jobs = join(root, 'LaunchAgents')
    mkdirSync(jobs)
    const host = { home: root, account: 'acct_a', executable: process.execPath, entry: join(root, 'daemon.cjs') }
    setAmikaHostOwner(root, host.account)
    syncAmikaLoginAgent(jobs, host)
    assert.deepEqual(readdirSync(jobs), [])
    const config = join(root, 'config', 'amika-hostd')
    mkdirSync(config, { recursive: true })
    for (const name of ['config.toml', 'tunnel-enrolment.json', 'attachment-credential']) writeFileSync(join(config, name), 'secret-data')
    syncAmikaLoginAgent(jobs, host)
    syncAmikaLoginAgent(jobs, host)
    assert.equal(readdirSync(jobs).length, 1)
    const file = join(jobs, readdirSync(jobs)[0])
    assert.ok(!readFileSync(file, 'utf8').includes('secret-data'))
    if (process.platform === 'darwin') {
      const plist = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }))
      assert.equal(plist.RunAtLoad, true)
      assert.equal(plist.EnvironmentVariables.XDG_CONFIG_HOME, join(root, 'config'))
      const [program, ...args] = plist.ProgramArguments
      writeFileSync(host.entry, 'console.log(process.argv[2], process.env.AMIKA_API_KEY, process.env.AMIKA_HOSTD_API_KEY)')
      const run = () => execFileSync(program, args, {
        encoding: 'utf8', env: { ...plist.EnvironmentVariables, AMIKA_API_KEY: 'personal', AMIKA_HOSTD_API_KEY: 'personal' },
      }).trim()
      assert.equal(run(), 'up undefined undefined')
      setAmikaHostOwner(root, 'acct_b')
      assert.equal(run(), '')
    }
    syncAmikaLoginAgent(jobs, null)
    assert.deepEqual(readdirSync(jobs), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
