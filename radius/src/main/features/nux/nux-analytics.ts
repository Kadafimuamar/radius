import { randomUUID } from 'node:crypto'

import {
  PRODUCT_ANALYTICS_NUX_STEPS,
  PRODUCT_ANALYTICS_NUX_VERSION,
  type ProductAnalyticsNuxAction,
  type ProductAnalyticsNuxEvent,
  type ProductAnalyticsNuxProperties,
  type ProductAnalyticsNuxStep,
} from '../../../shared/product-analytics/contracts.ts'

type NuxAnalyticsCapture = (
  event: ProductAnalyticsNuxEvent,
  properties: ProductAnalyticsNuxProperties,
  options: { includeAuthentication: boolean },
) => void

export type NativeNuxAnalyticsDimensions = Pick<
  ProductAnalyticsNuxProperties,
  'auth_mode' | 'auth_method' | 'provider' | 'harness' | 'setup_lane' | 'source' | 'enabled'
>

type NativeNuxAnalyticsState = {
  runId: string
  entrypoint: ProductAnalyticsNuxProperties['entrypoint']
  startedAt: number
  skipped: boolean
  currentStep?: ProductAnalyticsNuxStep
  currentStepStartedAt?: number
  completedSteps: Set<ProductAnalyticsNuxStep>
  authenticated: boolean
}

export type NativeNuxAnalytics = {
  start: (entrypoint?: ProductAnalyticsNuxProperties['entrypoint']) => void
  markSkipped: () => void
  stepViewed: (step: ProductAnalyticsNuxStep) => void
  interaction: (action: ProductAnalyticsNuxAction, dimensions?: NativeNuxAnalyticsDimensions) => void
  stepFailed: (action: ProductAnalyticsNuxAction, reason: string, dimensions?: NativeNuxAnalyticsDimensions) => void
  markAuthenticated: () => void
  finish: (completed: boolean) => void
  isActive: () => boolean
}

export function createNativeNuxAnalytics(options: {
  capture: NuxAnalyticsCapture
  appVersion: string
  isPackaged: boolean
  now?: () => number
  createRunId?: () => string
}): NativeNuxAnalytics {
  const now = options.now ?? Date.now
  const createRunId = options.createRunId ?? randomUUID
  let state: NativeNuxAnalyticsState | null = null

  const commonProperties = (timestamp: number): ProductAnalyticsNuxProperties | null => {
    if (!state) return null
    return {
      nux_run_id: state.runId,
      nux_version: PRODUCT_ANALYTICS_NUX_VERSION,
      entrypoint: state.entrypoint,
      elapsed_ms: Math.max(0, timestamp - state.startedAt),
      app_version: options.appVersion,
      is_packaged: options.isPackaged,
    }
  }

  const capture = (
    event: ProductAnalyticsNuxEvent,
    properties: ProductAnalyticsNuxProperties,
  ): void => {
    try {
      options.capture(event, properties, {
        includeAuthentication: state?.authenticated === true,
      })
    } catch {
      // Analytics must never interrupt the first-run experience.
    }
  }

  return {
    start(entrypoint = 'startup') {
      const timestamp = now()
      state = {
        runId: createRunId(),
        entrypoint,
        startedAt: timestamp,
        skipped: false,
        completedSteps: new Set(),
        authenticated: false,
      }
      const properties = commonProperties(timestamp)
      if (properties) capture('radius_nux_started', properties)
    },

    stepViewed(step) {
      if (!state || state.currentStep === step) return
      const timestamp = now()
      const previousStep = state.currentStep
      const previousStepStartedAt = state.currentStepStartedAt
      const previousStepIndex = previousStep === undefined
        ? -1
        : PRODUCT_ANALYTICS_NUX_STEPS.indexOf(previousStep)
      const stepIndex = PRODUCT_ANALYTICS_NUX_STEPS.indexOf(step)
      if (
        previousStep
        && stepIndex > previousStepIndex
        && !state.completedSteps.has(previousStep)
      ) {
        const completionProperties = commonProperties(timestamp)
        if (completionProperties) {
          capture('radius_nux_step_completed', {
            ...completionProperties,
            step: previousStep,
            step_index: previousStepIndex,
            next_step: step,
            step_elapsed_ms: Math.max(0, timestamp - (previousStepStartedAt ?? state.startedAt)),
          })
        }
        state.completedSteps.add(previousStep)
      }
      state.currentStep = step
      state.currentStepStartedAt = timestamp
      const properties = commonProperties(timestamp)
      if (!properties) return
      capture('radius_nux_step_viewed', {
        ...properties,
        step,
        step_index: stepIndex,
        ...(previousStep ? { previous_step: previousStep } : {}),
      })
    },

    interaction(action, dimensions = {}) {
      if (!state?.currentStep) return
      if (action === 'finish_selected' || action === 'default_browser_selected_yes' || action === 'default_browser_selected_no') {
        state.skipped = false
      }
      const timestamp = now()
      const properties = commonProperties(timestamp)
      if (!properties) return
      capture('radius_nux_interaction', {
        ...properties,
        step: state.currentStep,
        step_index: PRODUCT_ANALYTICS_NUX_STEPS.indexOf(state.currentStep),
        step_elapsed_ms: Math.max(0, timestamp - (state.currentStepStartedAt ?? state.startedAt)),
        action,
        ...dimensions,
      })
    },

    stepFailed(action, reason, dimensions = {}) {
      if (!state) return
      const timestamp = now()
      const properties = commonProperties(timestamp)
      if (!properties) return
      const step = state.currentStep ?? (state.entrypoint === 'reauth' ? 'auth' : 'splash')
      capture('radius_nux_step_failed', {
        ...properties,
        step,
        step_index: PRODUCT_ANALYTICS_NUX_STEPS.indexOf(step),
        step_elapsed_ms: Math.max(0, timestamp - (state.currentStepStartedAt ?? state.startedAt)),
        action,
        reason,
        ...dimensions,
      })
    },

    markAuthenticated() {
      if (state) state.authenticated = true
    },

    markSkipped() {
      if (state) state.skipped = true
    },

    finish(completed) {
      if (!state) return
      const timestamp = now()
      const properties = commonProperties(timestamp)
      if (properties) {
        const step = state.currentStep ?? (state.entrypoint === 'reauth' ? 'auth' : 'splash')
        if (completed && !state.skipped && state.currentStep && !state.completedSteps.has(state.currentStep)) {
          capture('radius_nux_step_completed', {
            ...properties,
            step,
            step_index: PRODUCT_ANALYTICS_NUX_STEPS.indexOf(step),
            step_elapsed_ms: Math.max(0, timestamp - (state.currentStepStartedAt ?? state.startedAt)),
          })
        }
        capture(completed ? 'radius_nux_completed' : 'radius_nux_abandoned', {
          ...properties,
          ...(completed && state.skipped ? { reason: 'onboarding_skipped' } : {}),
          step,
          step_index: PRODUCT_ANALYTICS_NUX_STEPS.indexOf(step),
          step_elapsed_ms: Math.max(0, timestamp - (state.currentStepStartedAt ?? state.startedAt)),
        })
      }
      state = null
    },

    isActive: () => state !== null,
  }
}
