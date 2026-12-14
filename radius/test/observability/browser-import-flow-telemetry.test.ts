import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import {
  logBrowserImportFlowEvent,
  type BrowserImportFlowAttributes,
} from '../../src/shared/observability/browser-import-flow-telemetry.ts'
import type { SentryTelemetryClient } from '../../src/shared/observability/sentry-telemetry-adapter-core.ts'

function recorder() {
  const breadcrumbs: unknown[] = []
  const issues: unknown[] = []
  const logs: unknown[] = []
  const client: SentryTelemetryClient = {
    addBreadcrumb: value => { breadcrumbs.push(value) },
    captureMessage: (message, context) => { issues.push({ message, context }) },
    logger: {
      info: (message, data) => { logs.push({ message, data }) },
      warn: (message, data) => { logs.push({ message, data }) },
      error: (message, data) => { logs.push({ message, data }) },
    },
  }
  return { client, breadcrumbs, issues, logs }
}

test('access cancellation and skip stay breadcrumbs, while failed recovery creates searchable issues', () => {
  const h = recorder()
  for (const outcome of ['shown', 'requested', 'cancelled', 'invalid-folder', 'granted', 'skipped'] as const) {
    logBrowserImportFlowEvent(h.client, 'chrome-access', outcome, { presentationMode: 'nux' })
  }
  assert.equal(h.breadcrumbs.length, 6)
  assert.equal(h.issues.length, 0)
  for (const outcome of ['bookmark-failed', 'unreadable', 'still-unreadable', 'empty'] as const) {
    logBrowserImportFlowEvent(h.client, 'chrome-access', outcome, { presentationMode: 'nux', attempt: 2 })
  }
  assert.equal(h.issues.length, 4)
  assert.deepEqual(h.issues[2], {
    message: 'browser_import.flow.chrome-access.still-unreadable',
    context: {
      level: 'error',
      tags: { component: 'browser-import', event: 'browser_import.flow.chrome-access.still-unreadable', stage: 'chrome-access', outcome: 'still-unreadable' },
      extra: { stage: 'chrome-access', outcome: 'still-unreadable', presentationMode: 'nux', attempt: 2 },
    },
  })
})

test('telemetry drops all unexpected attributes and malformed dimensions before any Sentry call', () => {
  const h = recorder()
  logBrowserImportFlowEvent(h.client, 'discovery', 'worker-failed', {
    accessMode: 'granted', elapsedMs: 123.4, warningCount: 1,
    profileCount: Number.NaN, sourceBrowser: '/Users/private/Chrome',
    sourceProfilePath: '/Users/private/Chrome/Default',
    error: new Error('password=secret'), warnings: ['https://private.example'],
  } as unknown as BrowserImportFlowAttributes)
  assert.doesNotMatch(JSON.stringify(h), /Users|private|secret|NaN/)
  assert.deepEqual((h.issues[0] as { context: { extra: unknown } }).context.extra, {
    stage: 'discovery', outcome: 'worker-failed', accessMode: 'granted', elapsedMs: 123, warningCount: 1,
  })
})

test('partial imports create warning issues while successful completion does not', () => {
  const h = recorder()
  logBrowserImportFlowEvent(h.client, 'wizard', 'completed', { profileCount: 1 })
  logBrowserImportFlowEvent(h.client, 'wizard', 'partial', { profileCount: 1, failedProfileCount: 1, warningCount: 2 })
  assert.equal(h.issues.length, 1)
  assert.equal((h.issues[0] as { context: { level: string } }).context.level, 'warning')
})

test('main adapter deduplicates propagated errors and never lets Sentry break the flow', () => {
  const source = readFileSync(new URL('../../src/main/lib/observability/browser-import-sentry-adapter.ts', import.meta.url), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
  const h = recorder()
  let enabled = true
  const dependencies = {
    './sentry-runtime': { withSentryMain: (fn: (client: SentryTelemetryClient) => void) => { if (enabled) fn(h.client) } },
    '@shared/observability/browser-import-sentry-adapter-core': {},
    '@shared/observability/browser-import-flow-telemetry': { logBrowserImportFlowEvent },
  }
  const exports: { captureBrowserImportFlowEvent?: (...args: unknown[]) => void } = {}
  runInNewContext(code, { exports, require: (name: keyof typeof dependencies) => dependencies[name] })
  const capture = exports.captureBrowserImportFlowEvent!
  const error = new Error('/Users/private/Chrome cannot be read')
  capture('discovery', 'worker-failed', { accessMode: 'granted' }, error)
  capture('wizard', 'failed', { presentationMode: 'nux' }, error)
  assert.equal(h.issues.length, 1)
  assert.doesNotMatch(JSON.stringify(h.issues), /Users|private/)
  enabled = false
  capture('wizard', 'started')
  assert.equal(h.breadcrumbs.length, 1)
  enabled = true
  h.client.addBreadcrumb = () => { throw new Error('Sentry unavailable') }
  assert.doesNotThrow(() => capture('chrome-access', 'requested'))
})

test('wizard events report warning kinds; only a reported partial import becomes a warning issue', () => {
  const h = recorder()
  const notesOnly = { presentationMode: 'nux', profileCount: 5, failedProfileCount: 0, warningCount: 70,
    expectedWarningCount: 70, lossWarningCount: 0, uniqueWarningCount: 14, uniqueLossWarningCount: 0 } as const
  logBrowserImportFlowEvent(h.client, 'wizard', 'completed', notesOnly)
  assert.equal(h.issues.length, 0, 'expected notes alone never open an issue')
  assert.deepEqual(h.breadcrumbs, [{ category: 'browser-import', message: 'browser_import.flow.wizard.completed', level: 'info',
    data: { stage: 'wizard', outcome: 'completed', ...notesOnly } }])
  assert.deepEqual(h.logs, [{ message: 'browser_import.flow.wizard.completed', data: { stage: 'wizard', outcome: 'completed', ...notesOnly } }])
  const withLoss = { ...notesOnly, warningCount: 73, lossWarningCount: 3, uniqueWarningCount: 17, uniqueLossWarningCount: 3 }
  logBrowserImportFlowEvent(h.client, 'wizard', 'partial', withLoss)
  assert.deepEqual(h.issues, [{ message: 'browser_import.flow.wizard.partial', context: { level: 'warning',
    tags: { component: 'browser-import', event: 'browser_import.flow.wizard.partial', stage: 'wizard', outcome: 'partial' },
    extra: { stage: 'wizard', outcome: 'partial', ...withLoss } } }])
})

test('partial import issues include only bounded, deduplicated warning categories', () => {
  const h = recorder()
  logBrowserImportFlowEvent(h.client, 'wizard', 'partial', {
    warningReasons: ['destination-rejected', 'private diagnostic', 'destination-rejected'],
    warningSurfaces: ['tabs', 'cookies', 'private profile', 'tabs'],
  })
  const serialized = JSON.stringify(h.issues)
  assert.match(serialized, /"warningReasons":"destination-rejected"/)
  assert.match(serialized, /"warningSurfaces":"tabs,cookies"/)
  assert.doesNotMatch(JSON.stringify(h), /private/)
})
