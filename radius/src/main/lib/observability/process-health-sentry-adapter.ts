import { app } from 'electron'

import { setFatalSignalGuardReporter } from './fatal-signal-guard'
import { withSentryMain } from './sentry-runtime'

export type ProcessHealthDiagnosticKind =
  | 'fatal-signal-listener-blocked'
  | 'agent-host-exited-abnormally'

export type ProcessHealthProcessName = 'main' | 'agent-host'

export type ProcessHealthDiagnostic = {
  kind: ProcessHealthDiagnosticKind
  processName: ProcessHealthProcessName
  message: string
  level?: 'info' | 'warning' | 'error'
  extra?: Record<string, unknown>
}

let quitting = false
let quitHookInstalled = false

function isQuitting(): boolean {
  if (!quitHookInstalled) {
    quitHookInstalled = true
    app.once('before-quit', () => {
      quitting = true
    })
  }
  return quitting
}

// Single funnel for process-liveness telemetry (blocked fatal-signal
// listeners, sidecar deaths). Fingerprinted by kind + process + signal so
// each distinct failure mode groups into one Sentry issue with a clear
// culprit instead of scattering across event messages.
export function captureProcessHealthDiagnostic(diagnostic: ProcessHealthDiagnostic): void {
  // Child exits during app shutdown are expected teardown, not incidents.
  if (isQuitting() && diagnostic.kind !== 'fatal-signal-listener-blocked') return

  withSentryMain((Sentry) => {
    const signal = diagnostic.extra?.signal
    Sentry.captureMessage(diagnostic.message, {
      level: diagnostic.level ?? 'error',
      tags: {
        component: 'process-health',
        processHealthKind: diagnostic.kind,
        processHealthProcess: diagnostic.processName,
      },
      extra: diagnostic.extra,
      fingerprint: [
        'process-health',
        diagnostic.kind,
        diagnostic.processName,
        ...(typeof signal === 'string' ? [signal] : []),
      ],
    })
  })
}

// Call after `initSentryMain()`: flushes registrations the guard queued
// during startup and reports any blocked after that.
export function installFatalSignalGuardSentryReporter(): void {
  setFatalSignalGuardReporter(({ signal, registrarStack }) => {
    captureProcessHealthDiagnostic({
      kind: 'fatal-signal-listener-blocked',
      processName: 'main',
      level: 'warning',
      message: `Blocked a JS listener registration for fatal signal ${signal} in the main process.`,
      extra: { signal, registrarStack },
    })
  })
}
