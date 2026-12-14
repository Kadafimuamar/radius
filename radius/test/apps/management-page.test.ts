import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import type { JSDOM as Jsdom } from 'jsdom'
import { renderAppsManagementPage } from '../../src/main/features/apps/management-page'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as { JSDOM: typeof Jsdom }
const reviewedDigest = 'd'.repeat(64)
const releaseDigest = 'c'.repeat(64)
const schema = { type: 'object', properties: {}, additionalProperties: false }
const manifest = {
  name: 'Verified App', id: 'dev.radius.verified', version: '1.0.0', description: 'A verified description',
  instances: { mode: 'multiple', stateSchemaVersion: 1 }, configurationSchema: schema,
  requires: { state: { capability: 'storage.instance', scope: { instance: 'self' } } },
  provides: {
    actions: { list: { title: 'List', contexts: ['app'], inputSchema: schema, outputSchema: schema, requires: ['state'] } },
    views: { main: { title: 'Main', entry: 'index.html', placement: 'tab' } }, events: {},
    triggers: { morning: { kind: 'schedule', action: 'list', input: {}, suggested: { localTime: '08:30' } }, changed: { kind: 'event', action: 'list', input: {}, event: 'instance.state.changed', filter: {} } },
  },
}
const installation = { id: 'install_1', appId: manifest.id, name: manifest.name, enabled: true, grants: ['state'], allowAgentInvocation: false, epoch: 3, releaseDigest }
const instance = { id: 'instance_1', installationId: installation.id, configurationRevision: 1, configuration: { title: 'Instance', timeZone: 'America/Los_Angeles' } }
type Call = { operation: string; input: Record<string, unknown> }
async function fixture(overrides: (call: Call) => unknown = () => undefined) {
  const html = renderAppsManagementPage()
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://management.invalid/' })
  const calls: Call[] = []
  dom.window.radiusAppsAdmin = { call: async (operation: string, input: unknown) => {
    const call = { operation, input: JSON.parse(JSON.stringify(input)) }; calls.push(call)
    const override = overrides(call)
    if (override !== undefined) return override
    if (operation === 'apps.list') return [installation]
    if (operation === 'apps.catalog') return { schemaVersion: 1, releases: [{ digest: reviewedDigest, publisherId: '<iframe src=x>', version: '1.0.0', manifest: { ...manifest, name: '<img src=x onerror=alert(1)>', requires: { forgedGrant: { capability: 'agent.run', scope: {} } } } }] }
    if (operation === 'apps.review') return { digest: reviewedDigest, manifest, source: { kind: call.input.path ? 'local' : 'catalog', publisherId: 'trusted-publisher' } }
    if (operation === 'apps.describe') return { manifest, installation, actions: manifest.provides.actions }
    if (operation === 'instances.list') return [instance]
    if (['runs.list', 'artifacts.list', 'triggers.list'].includes(operation)) return []
    if (operation === 'triggers.preview') return { ...call.input, date: '2026-11-17', scheduledAt: '2026-11-17T16:30:00.000Z', catchUpToday: false }
    return { id: installation.id }
  } }
  dom.window.eval(html.match(/<script>([\s\S]*)<\/script>/)![1])
  const document = dom.window.document
  const settled = async (condition: () => boolean) => {
    for (let i = 0; i < 100 && !condition(); i++) await new Promise<void>(done => setImmediate(done))
    assert.ok(condition(), document.querySelector('#status').textContent)
  }
  const button = (text: string) => [...document.querySelectorAll('button')].find(node => node.textContent === text)!
  const checkbox = (text: string) => [...document.querySelectorAll('label')].find(node => node.textContent.startsWith(text))?.querySelector<HTMLInputElement>('input[type=checkbox]')
  const field = (text: string) => [...document.querySelectorAll('label')].find(node => node.textContent.startsWith(text))?.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input,select,textarea')
  await settled(() => !!button('Manage Verified App'))
  return { dom, document, calls, button, checkbox, field, settled }
}
const mutation = (call: Call) => !['apps.list', 'apps.catalog', 'apps.review', 'apps.describe', 'instances.list', 'runs.list', 'artifacts.list', 'triggers.list', 'triggers.preview'].includes(call.operation)

test('configuration edits require review, target the displayed instance/revision, and do not enable triggers', async () => {
  const f = await fixture()
  try {
    f.button('Manage Verified App').click()
    await f.settled(() => !!f.button('Save configuration'))
    assert.deepEqual(f.calls.filter(mutation), [])
    f.field('Configuration for instance_1').value = JSON.stringify({ title: 'Changed', timeZone: 'UTC' })
    f.button('Save configuration').click()
    await f.settled(() => f.document.querySelector('#status').textContent.includes('Review the configuration'))
    assert.deepEqual(f.calls.filter(mutation), [])
    f.checkbox('I reviewed configuration for instance_1').checked = true
    f.button('Save configuration').click()
    await f.settled(() => f.document.querySelector('#status').textContent.includes('Configuration saved'))
    assert.deepEqual(f.calls.filter(mutation), [{ operation: 'instances.configure', input: { installationId: 'install_1', instanceId: 'instance_1', expectedConfigurationRevision: 1, configuration: { title: 'Changed', timeZone: 'UTC' } } }])
  } finally { f.dom.window.close() }
})

test('native agent chooser edits only reviewed configuration and never grants or runs', async () => {
  const f = await fixture(call => call.operation === 'apps.describe' ? {
    installation, manifest: { ...manifest, configurationSchema: { ...schema, properties: { agentHarnessId: { type: 'string' } } } },
    actions: manifest.provides.actions, generation: { available: false, selectedAgent: null,
      agents: [{ id: 'codex', label: '<img src=x>' }, { id: 'other', label: 'Other agent' }] },
  } : undefined)
  try {
    f.button('Manage Verified App').click(); await f.settled(() => !!f.field('Agent for this instance'))
    const chooser = f.field('Agent for this instance')
    assert.equal(chooser.value, '')
    assert.equal(f.document.querySelector('img'), null)
    chooser.value = 'codex'; chooser.dispatchEvent(new f.dom.window.Event('change'))
    assert.deepEqual(f.calls.filter(mutation), [])
    assert.equal(JSON.parse(f.field('Configuration for instance_1').value).agentHarnessId, 'codex')
    f.checkbox('I reviewed configuration for instance_1').checked = true
    f.button('Save configuration').click()
    await f.settled(() => f.calls.some(c => c.operation === 'instances.configure'))
    assert.deepEqual(f.calls.filter(mutation), [{ operation: 'instances.configure', input: {
      installationId: 'install_1', instanceId: 'instance_1', expectedConfigurationRevision: 1,
      configuration: { ...instance.configuration, agentHarnessId: 'codex' },
    } }])
  } finally { f.dom.window.close() }
})

test('agent action availability is checked for the chosen instance without granting or scheduling', async () => {
  const f = await fixture(call => call.operation === 'apps.describe' ? { manifest, installation,
    actions: { list: { ...manifest.provides.actions.list, implementation: { kind: 'agent' },
      unavailable: call.input.instanceId === instance.id ? null : 'Choose an agent' } },
  } : undefined)
  try {
    f.button('Manage Verified App').click(); await f.settled(() => !!f.button('Run List'))
    assert.equal(f.button('Run List').disabled, true)
    const chooser = f.field('Target app instance'); chooser.value = instance.id
    chooser.dispatchEvent(new f.dom.window.Event('change'))
    await f.settled(() => !f.button('Run List').disabled)
    assert.ok(f.calls.some(c => c.operation === 'apps.describe' && c.input.instanceId === instance.id))
    assert.deepEqual(f.calls.filter(mutation), [])
  } finally { f.dom.window.close() }
})

test('management HTML is fixed first-party code with hash CSP, no remote assets and reduced-motion support', () => {
  const html = renderAppsManagementPage()
  assert.equal(html, renderAppsManagementPage())
  const script = html.match(/<script>([\s\S]*)<\/script>/)![1]
  const style = html.match(/<style>([\s\S]*)<\/style>/)![1]
  for (const value of [script, style]) assert.ok(html.includes(`sha256-${createHash('sha256').update(value).digest('base64')}`))
  assert.doesNotMatch(html, /unsafe-inline|innerHTML|insertAdjacentHTML|<script[^>]+src=|<link|fetch\(/)
  assert.match(html, /window\.radiusAppsAdmin/)
  assert.match(html, /--radius-apps-interaction-duration: 80ms/)
  assert.match(html, /prefers-reduced-motion: reduce/)
})

test('discovery text cannot execute and only host-reviewed manifests create permission checkboxes', async () => {
  const f = await fixture()
  try {
    assert.deepEqual(f.calls.filter(mutation), [])
    f.button('Discover').click()
    await f.settled(() => !!f.button('Review <img src=x onerror=alert(1)>'))
    assert.equal(f.document.querySelector('img,iframe'), null)
    assert.equal(f.document.querySelector('input[type=checkbox]'), null)
    f.button('Review <img src=x onerror=alert(1)>').click()
    await f.settled(() => !!f.button('Install reviewed release'))
    assert.deepEqual(f.calls.find(c => c.operation === 'apps.review')?.input, { digest: reviewedDigest })
    assert.ok(f.checkbox('state — storage.instance'))
    assert.equal(f.checkbox('forgedGrant'), undefined)
    assert.equal(f.checkbox('state — storage.instance').checked, false)
    assert.equal(f.checkbox('Allow separately').checked, false)
    f.button('Install reviewed release').click()
    await f.settled(() => f.document.querySelector('#status').textContent.includes('Confirm the permission review'))
    assert.deepEqual(f.calls.filter(mutation), [])
    f.checkbox('state — storage.instance').checked = true
    f.checkbox('I reviewed this release').checked = true
    f.button('Install reviewed release').click()
    await f.settled(() => !!f.button('Save reviewed permissions'))
    assert.deepEqual(f.calls.find(c => c.operation === 'apps.installFromCatalog')?.input, { digest: reviewedDigest, grants: ['state'], allowAgentInvocation: false })
  } finally { f.dom.window.close() }
})

test('local install binds the verified snapshot digest and defaults to no grants', async () => {
  const f = await fixture()
  try {
    f.field('Local bundle directory').value = '/tmp/user-selected-app'
    f.button('Review local bundle').click()
    await f.settled(() => !!f.button('Install reviewed release'))
    f.checkbox('I reviewed this release').checked = true
    f.button('Install reviewed release').click()
    await f.settled(() => !!f.button('Save reviewed permissions'))
    assert.deepEqual(f.calls.find(c => c.operation === 'apps.install')?.input, { path: '/tmp/user-selected-app', expectedDigest: reviewedDigest, grants: [], allowAgentInvocation: false })
  } finally { f.dom.window.close() }
})

test('grant changes and local updates carry atomic source and reviewed-target guards', async () => {
  const f = await fixture()
  try {
    f.button('Manage Verified App').click(); await f.settled(() => !!f.button('Save reviewed permissions'))
    f.checkbox('I reviewed this release').checked = true
    f.button('Save reviewed permissions').click()
    await f.settled(() => f.calls.some(c => c.operation === 'apps.grants') && !f.button('Save reviewed permissions').disabled)
    assert.deepEqual(f.calls.find(c => c.operation === 'apps.grants')?.input, { installationId: 'install_1', grants: ['state'], allowAgentInvocation: false, expectedEpoch: 3, expectedReleaseDigest: releaseDigest })
    f.field('Replacement local bundle directory').value = '/tmp/replacement'
    f.button('Review update').click(); await f.settled(() => !!f.button('Apply reviewed update'))
    f.checkbox('I reviewed this replacement').checked = true
    f.button('Apply reviewed update').click()
    await f.settled(() => f.calls.some(c => c.operation === 'apps.update'))
    assert.deepEqual(f.calls.find(c => c.operation === 'apps.update')?.input, { installationId: 'install_1', path: '/tmp/replacement', expectedDigest: reviewedDigest, expectedEpoch: 3, expectedReleaseDigest: releaseDigest })
  } finally { f.dom.window.close() }
})

test('event decisions are explicit and enabling a schedule requires a non-persistent timing preview', async () => {
  const f = await fixture()
  try {
    f.button('Manage Verified App').click(); await f.settled(() => !!f.button('Save schedule decision'))
    const choose = () => { const select = f.field('Target app instance'); select.value = 'instance_1'; select.dispatchEvent(new f.dom.window.Event('change')) }
    choose()
    assert.equal(f.checkbox('Enable morning').checked, false)
    assert.equal(f.checkbox('Enable changed').checked, false)
    assert.deepEqual(f.calls.filter(mutation), [])
    f.checkbox('Enable morning').checked = true
    f.checkbox('I approve this schedule').checked = true
    f.button('Save schedule decision').click()
    await f.settled(() => f.document.querySelector('#status').textContent.includes('Preview the next occurrence'))
    assert.deepEqual(f.calls.filter(mutation), [])
    f.button('Preview next occurrence').click()
    await f.settled(() => f.document.body.textContent.includes('2026-11-17T16:30:00.000Z'))
    assert.deepEqual(f.calls.find(c => c.operation === 'triggers.preview')?.input, { installationId: 'install_1', instanceId: 'instance_1', expectedConfigurationRevision: 1, trigger: 'morning', input: {}, localTime: '08:30', timeZone: 'America/Los_Angeles' })
    assert.match(f.document.querySelector('#content').textContent, /"date": "2026-11-17"/)
    assert.match(f.document.querySelector('#content').textContent, /"catchUpToday": false/)
    f.button('Save schedule decision').click()
    await f.settled(() => f.calls.some(c => c.operation === 'triggers.configure') && !f.button('Save schedule decision').disabled)
    assert.deepEqual(f.calls.find(c => c.operation === 'triggers.configure')?.input, { installationId: 'install_1', instanceId: 'instance_1', expectedConfigurationRevision: 1, trigger: 'morning', input: {}, enabled: true, localTime: '08:30', timeZone: 'America/Los_Angeles', delivery: 'none' })
    choose()
    f.checkbox('Enable changed').checked = true
    f.checkbox('I approve this event trigger').checked = true
    f.button('Save event trigger decision').click()
    await f.settled(() => f.calls.filter(c => c.operation === 'triggers.configure').length === 2)
    assert.deepEqual(f.calls.filter(c => c.operation === 'triggers.configure')[1].input, { installationId: 'install_1', instanceId: 'instance_1', expectedConfigurationRevision: 1, trigger: 'changed', enabled: true })
  } finally { f.dom.window.close() }
})

test('schedule edits invalidate approval and preview, and preview/save carry the same binding input', async () => {
  const f = await fixture(call => call.operation === 'triggers.list' ? [{ installationId: 'install_1', instanceId: 'instance_1', trigger: 'morning', enabled: true, input: { topic: 'Existing' }, localTime: '09:00', timeZone: 'America/Los_Angeles', delivery: 'none' }] : undefined)
  try {
    f.button('Manage Verified App').click(); await f.settled(() => !!f.button('Save schedule decision'))
    const select = f.field('Target app instance'); select.value = 'instance_1'; select.dispatchEvent(new f.dom.window.Event('change'))
    const args = f.field('Schedule action input')
    assert.deepEqual(JSON.parse(args.value), { topic: 'Existing' })
    f.button('Preview next occurrence').click()
    await f.settled(() => f.document.querySelector('#content').textContent.includes('2026-11-17T16:30:00.000Z'))
    f.checkbox('I approve this schedule').checked = true
    args.value = '{"topic":"Edited"}'; args.dispatchEvent(new f.dom.window.Event('input'))
    assert.equal(f.checkbox('I approve this schedule').checked, false)
    assert.equal(f.document.querySelector('#content').textContent.includes('2026-11-17T16:30:00.000Z'), false)
    f.checkbox('I approve this schedule').checked = true
    f.button('Save schedule decision').click()
    await f.settled(() => f.document.querySelector('#status').textContent.includes('Preview the next occurrence'))
    assert.equal(f.calls.some(c => c.operation === 'triggers.configure'), false)
    f.button('Preview next occurrence').click()
    await f.settled(() => f.document.querySelector('#content').textContent.includes('2026-11-17T16:30:00.000Z'))
    const requested = { installationId: 'install_1', instanceId: 'instance_1', expectedConfigurationRevision: 1, trigger: 'morning', input: { topic: 'Edited' }, localTime: '09:00', timeZone: 'America/Los_Angeles' }
    assert.deepEqual(f.calls.filter(c => c.operation === 'triggers.preview')[1].input, requested)
    f.button('Save schedule decision').click()
    await f.settled(() => f.calls.some(c => c.operation === 'triggers.configure'))
    assert.deepEqual(f.calls.find(c => c.operation === 'triggers.configure')?.input, { ...requested, enabled: true, delivery: 'none' })
  } finally { f.dom.window.close() }
})

test('failed host verification cannot reach permission approval or installation', async () => {
  const f = await fixture(call => { if (call.operation === 'apps.review') throw Object.assign(new Error('Untrusted signing key'), { code: 'PERMISSION_DENIED' }) })
  try {
    f.field('Local bundle directory').value = '/tmp/untrusted'
    f.button('Review local bundle').click()
    await f.settled(() => f.document.querySelector('#status').textContent.includes('PERMISSION_DENIED'))
    assert.equal(f.button('Install reviewed release'), undefined)
    assert.deepEqual(f.calls.filter(mutation), [])
  } finally { f.dom.window.close() }
})

test('security revocations are checked only by an explicit administrative click', async () => {
  const f = await fixture(call => call.operation === 'apps.syncRevocations' ? { checked: 1, applied: [] } : undefined)
  try {
    assert.equal(f.calls.some(c => c.operation === 'apps.syncRevocations'), false)
    f.button('Check security revocations').click()
    await f.settled(() => f.document.querySelector('#status').textContent.includes('Security check finished'))
    assert.deepEqual(f.calls.filter(c => c.operation === 'apps.syncRevocations'), [{ operation: 'apps.syncRevocations', input: {} }])
    assert.match(f.document.querySelector('#content').textContent, /"checked": 1/)
  } finally { f.dom.window.close() }
})
