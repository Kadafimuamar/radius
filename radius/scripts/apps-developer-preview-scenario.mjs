import assert from 'node:assert/strict'
import { join } from 'node:path'

// Real public CLI + real installed document. No model/provider fixture, bridge
// replacement, direct host mutation, ambient data or generation fallback.
export async function runAppsDeveloperPreviewScenario(c) {
  const { cli, dev, call, activate, viewTarget, screenshot, pass, morningBriefDirectory, saveEvidence } = c
  const review = await call('apps.review', { path: join(morningBriefDirectory, 'bundle') })
  const installedEvents = await dev(morningBriefDirectory, '--expected-digest', review.digest, '--no-open')
  const installation = installedEvents.find(event => event.event === 'installed')?.installation
  assert.ok(installation, 'Developer CLI must install the explicitly reviewed local digest')
  assert.deepEqual(installation.grants, [])
  assert.equal(installation.allowAgentInvocation, false)
  assert.deepEqual(await call('instances.list', { installationId: installation.id }), [])
  assert.deepEqual(await call('runs.list', { installationId: installation.id }), [])
  assert.deepEqual(await call('triggers.list', { installationId: installation.id }), [])
  pass('developer CLI installs reviewed local Morning Brief without grants, state, schedules or agent runs')

  // Explicit test-user selection, never "first available"/foreground fallback.
  // The fixture owns an empty HOME and never borrows user credentials. Readiness
  // may inspect native auth, but never starts a thread or inference.
  const configuration = { title: 'Morning Brief developer acceptance', timeZone: 'America/Los_Angeles', agentHarnessId: 'codex', todayPriorities: 'Review the launch checklist; no private context.' }
  const instance = await call('instances.create', { installationId: installation.id, configuration })
  await cli('grants', installation.id, '--grant', 'activity,generation,reports,readReports,openReports')
  const events = await dev(morningBriefDirectory, '--expected-digest', review.digest, '--app-instance', instance.id)
  assert.equal(events.some(event => ['installed', 'updated'].includes(event.event)), false, 'Unchanged watch must not mutate the installation')
  const handle = events.find(event => event.event === 'opened')?.value
  assert.ok(handle)
  await activate(Number(handle.tabId.slice(4)))
  const page = await viewTarget(handle.url)
  let state
  for (let n = 0; n < 100; n++) {
    state = await page.evaluate(`({text:document.body?.innerText ?? '',runDisabled:document.querySelector('#run-now')?.disabled})`)
    if (state.text.includes(configuration.title) && state.text.includes(configuration.todayPriorities)) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.ok(state.text.includes(configuration.title))
  assert.ok(state.text.includes(configuration.todayPriorities))
  assert.equal(state.runDisabled, true)
  assert.deepEqual((await page.evaluate('radiusApp.getInstance()')).configuration, configuration)
  assert.deepEqual(await page.evaluate('radiusApp.listRuns()'), [])
  assert.deepEqual(await page.evaluate('radiusApp.listArtifacts()'), [])
  assert.deepEqual(await page.evaluate('radiusApp.listTriggers()'), [])
  const generation = (await page.evaluate('radiusApp.describe()')).generation
  assert.equal(generation.available, false)
  assert.equal(generation.selectedAgent?.id, 'codex')
  assert.ok(generation.agents.some(agent => agent.id === 'codex'))
  assert.ok(typeof generation.unavailable === 'string' && generation.unavailable.length > 0)
  assert.equal(generation.authentication, 'subscription')
  assert.equal(generation.usageBudget, undefined)
  assert.equal(generation.executionLimits.concurrentPerInstance, 1)
  // This test is explicitly zero-model. A newly qualified host needs a separately
  // authorized generation test, not an incidental paid run in this fixture.
  const unavailable = await page.evaluate(`radiusApp.invoke('generate',{}).then(()=>({allowed:true}),e=>({code:e.code}))`)
  assert.equal(unavailable.code, 'CAPABILITY_UNAVAILABLE')
  assert.deepEqual(await call('runs.list', { installationId: installation.id }), [])
  await screenshot(page, '04-morning-brief-developer-preview.png')
  await page.evaluate(`document.querySelector('.masthead a').click()`)
  assert.equal(await page.evaluate('location.href'), handle.url, 'In-page guidance must not navigate the pinned document')
  assert.equal(await page.evaluate('document.activeElement.id'), 'native-management')
  assert.equal((await page.evaluate('radiusApp.getInstance()')).id, instance.id)
  await saveEvidence('morning-brief-developer-preview.json', { installedEvents, events, generation, modelCalls: 0, configuration })
  pass('real Morning Brief view loads scoped configuration/history and preserves the unavailable agent gate')

  const reports = (await cli('list')).find(app => app.appId.endsWith(':dev.radius.scheduled-report-lab'))
  assert.ok(reports)
  const [artifact] = await call('artifacts.list', { installationId: reports.id })
  assert.ok(artifact)
  const denied = await page.evaluate(`radiusApp.openArtifact(${JSON.stringify(artifact.id)}).then(()=>({allowed:true}),e=>({code:e.code}))`)
  assert.equal(denied.code, 'PERMISSION_DENIED', 'A saved artifact from another installation must not open')
  const changed = await call('instances.configure', { installationId: installation.id, instanceId: instance.id,
    expectedConfigurationRevision: instance.configurationRevision, configuration: { ...configuration, todayPriorities: 'Updated by the user-authorized management operation.' } })
  assert.equal(changed.configurationRevision, instance.configurationRevision + 1)
  assert.equal((await page.evaluate('radiusApp.getInstance()')).configurationRevision, changed.configurationRevision)
  await cli('grants', installation.id, '--grant', '')
  await assert.rejects(page.evaluate('radiusApp.getInstance()'))
  await assert.rejects(page.evaluate('radiusApp.listArtifacts()'))
  pass('developer lifecycle methods enforce artifact ownership, configuration revisions and document revocation')
}
