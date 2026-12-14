import type { SentryTelemetryClient } from './sentry-telemetry-adapter-core'

export const CHROME_ACCESS_OUTCOMES = [
  'shown', 'requested', 'cancelled', 'invalid-folder', 'bookmark-failed',
  'unreadable', 'granted', 'skipped',
] as const
export type ChromeAccessOutcome = typeof CHROME_ACCESS_OUTCOMES[number]
export type BrowserImportFlowStage = 'discovery' | 'chrome-access' | 'wizard' | 'secret-access'
export type BrowserImportFlowOutcome = ChromeAccessOutcome
  | 'started' | 'completed' | 'failed' | 'spawn-failed' | 'worker-failed'
  | 'timed-out' | 'exited' | 'still-unreadable' | 'empty' | 'restored'
  | 'restore-unavailable' | 'retry' | 'partial' | 'unavailable'

export type BrowserImportFlowAttributes = {
  accessMode?: 'initial' | 'granted'
  presentationMode?: 'nux' | 'standalone'
  sourceBrowser?: 'chrome' | 'arc' | 'dia' | 'brave' | 'safari' | 'firefox'
  elapsedMs?: number
  exitCode?: number
  profileCount?: number
  warningCount?: number
  /** By-design notes: nothing the user selected was lost. */
  expectedWarningCount?: number
  /** Warnings that may mean lost data, including unclassified ones. */
  lossWarningCount?: number
  /** Distinct warnings, since each Space of an account repeats the account's. */
  uniqueWarningCount?: number
  uniqueLossWarningCount?: number
  warningReasons?: readonly string[]
  warningSurfaces?: readonly string[]
  failedProfileCount?: number
  unavailableSourceCount?: number
  attempt?: number
  forcedAccess?: boolean
  accessRequired?: boolean
}

const FAILURE_OUTCOMES = new Set<BrowserImportFlowOutcome>([
  'failed', 'spawn-failed', 'worker-failed', 'timed-out', 'exited',
  'bookmark-failed', 'unreadable', 'still-unreadable', 'unavailable',
])

/** Explicit projection: never send native payloads, warning text, paths or errors. */
export function logBrowserImportFlowEvent(
  client: SentryTelemetryClient,
  stage: BrowserImportFlowStage,
  outcome: BrowserImportFlowOutcome,
  attributes: BrowserImportFlowAttributes = {},
): void {
  const data: Record<string, string | number | boolean> = { stage, outcome }
  if (attributes.accessMode === 'initial' || attributes.accessMode === 'granted') data.accessMode = attributes.accessMode
  if (attributes.presentationMode === 'nux' || attributes.presentationMode === 'standalone') data.presentationMode = attributes.presentationMode
  if (attributes.sourceBrowser && ['chrome', 'arc', 'dia', 'brave', 'safari', 'firefox'].includes(attributes.sourceBrowser)) data.sourceBrowser = attributes.sourceBrowser
  // Only emit known categories, once each. Never serialize source diagnostics or profile IDs.
  for (const [key, allowed] of [
    ['warningReasons', ['source-access', 'destination-rejected', 'skipped-records', 'unsupported-destination', 'unconfirmed-save', 'other']],
    ['warningSurfaces', ['tabs', 'tabGroups', 'bookmarks', 'history', 'cookies', 'passwords', 'creditCards',
      'autofill', 'preferences', 'siteStorage', 'favicons', 'downloadHistory', 'extensions']],
  ] as const) {
    const values = attributes[key]
    if (!Array.isArray(values)) continue
    const categories = allowed.filter(category => values.includes(category))
    if (categories.length) data[key] = categories.join(',')
  }
  for (const key of ['elapsedMs', 'exitCode', 'profileCount', 'warningCount', 'expectedWarningCount', 'lossWarningCount',
    'uniqueWarningCount', 'uniqueLossWarningCount', 'failedProfileCount', 'unavailableSourceCount', 'attempt'] as const) {
    const value = attributes[key]
    if (typeof value === 'number' && Number.isFinite(value)) data[key] = Math.round(value)
  }
  for (const key of ['forcedAccess', 'accessRequired'] as const) {
    if (typeof attributes[key] === 'boolean') data[key] = attributes[key]
  }
  const event = `browser_import.flow.${stage}.${outcome}`
  const failed = FAILURE_OUTCOMES.has(outcome)
  const warning = outcome === 'partial' || (stage === 'chrome-access' && outcome === 'empty')
  const level = failed ? 'error' : warning ? 'warning' : 'info'
  if (failed) client.logger?.error?.(event, data)
  else if (warning) client.logger?.warn?.(event, data)
  else client.logger?.info?.(event, data)
  client.addBreadcrumb?.({ category: 'browser-import', message: event, level, data })
  // Expected permission requirements, picker cancellation and Skip are breadcrumbs,
  // not issues. Failed recovery and partial imports must remain queryable as issues.
  if (failed || warning) {
    client.captureMessage?.(event, {
      level,
      tags: { component: 'browser-import', event, stage, outcome },
      extra: data,
    })
  }
}

export type SettingsImportStepAttributes = {
  kind: string
  step: string
  sourceBrowser: string
  outcome?: 'completed' | 'partial' | 'failed'
  elapsedMs?: number
  runs?: number
  count?: number
  skipped?: number
  warningCount?: number
}

const label = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)

/** Same explicit projection: step names and counts only, never warning text,
 * paths, URLs or errors. */
export function settingsImportStepData(attributes: SettingsImportStepAttributes): Record<string, string | number> {
  const data: Record<string, string | number> = {
    kind: label(attributes.kind), step: label(attributes.step), sourceBrowser: label(attributes.sourceBrowser),
  }
  if (attributes.outcome) data.outcome = attributes.outcome
  for (const key of ['elapsedMs', 'runs', 'count', 'skipped', 'warningCount'] as const) {
    const value = attributes[key]
    if (typeof value === 'number' && Number.isFinite(value)) data[key] = Math.round(value)
  }
  return data
}

/** A Settings → Bring In step and how long it took. A breadcrumb and a log
 * line, not an issue: a partial sign-in import is ordinary. Thrown errors are
 * captured separately, where they happen. */
export function logSettingsImportStep(client: SentryTelemetryClient, attributes: SettingsImportStepAttributes): void {
  const data = settingsImportStepData(attributes)
  const event = 'browser_import.settings.step'
  const level = attributes.outcome === 'failed' ? 'error' : attributes.outcome === 'partial' ? 'warning' : 'info'
  if (level === 'error') client.logger?.error?.(event, data)
  else if (level === 'warning') client.logger?.warn?.(event, data)
  else client.logger?.info?.(event, data)
  client.addBreadcrumb?.({ category: 'browser-import', message: event, level, data })
}

/** Removes anything an error message may be quoting. Imported files and
 * databases are the user's data, and an engine error can repeat them: a JSON
 * parse error quotes the text around the bad character. URLs and every quoted
 * span are replaced; what remains is the error's own wording. */
export function contentSafeImportMessage(message: string, sensitivePaths: readonly string[] = []): string {
  const withoutPaths = [...new Set(sensitivePaths.filter(Boolean))]
    .sort((left, right) => right.length - left.length)
    .reduce((text, path) => text.replaceAll(path, '<path>'), message)
  return withoutPaths
    .replace(/"[^"]*"|“[^”]*”|`[^`]*`|'[^']*'/g, '<text>')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    // An unbalanced quote: everything after it may still be quoted content.
    .replace(/["“`].*$/s, '<text>')
    .slice(0, 300)
}

/** The only form in which a Settings import failure leaves the process: the
 * error's type, its code, a content-safe message and its code locations. */
export function settingsImportFailureError(error: unknown, sensitivePaths: readonly string[] = []): Error {
  const source = error instanceof Error ? error : undefined
  const name = source && /^[A-Za-z]{1,40}$/.test(source.name) ? source.name : 'Error'
  const code = (error as { code?: unknown } | null)?.code
  const message = name === 'SyntaxError'
    // Thrown by parsers over imported content; its wording is that content.
    ? 'Imported data could not be parsed.'
    : contentSafeImportMessage(source ? source.message : String(error), sensitivePaths)
  const safe = new Error(typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? `${message} [${code}]` : message)
  safe.name = name
  // The first stack line repeats the original message; keep the frames only.
  const frames = (source?.stack ?? '').split('\n').filter(line => /^\s+at /.test(line))
    .map(line => contentSafeImportMessage(line, sensitivePaths))
  safe.stack = [`${name}: ${safe.message}`, ...frames].join('\n')
  return safe
}
