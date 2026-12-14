import assert from 'node:assert/strict'
import test from 'node:test'

import { createNativeNuxAnalytics } from '../../src/main/features/nux/nux-analytics.ts'
import type {
  ProductAnalyticsNuxEvent,
  ProductAnalyticsNuxProperties,
} from '../../src/shared/product-analytics/contracts.ts'

test('records an install-scoped NUX funnel with ordered, deduplicated steps', () => {
  let timestamp = 1_000
  const events: Array<{
    event: ProductAnalyticsNuxEvent
    properties: ProductAnalyticsNuxProperties
  }> = []
  const analytics = createNativeNuxAnalytics({
    capture: (event, properties) => events.push({ event, properties }),
    appVersion: '1.2.3',
    isPackaged: true,
    now: () => timestamp,
    createRunId: () => 'run-123',
  })

  analytics.start()
  timestamp = 1_100
  analytics.stepViewed('splash')
  timestamp = 1_200
  analytics.stepViewed('splash')
  timestamp = 2_000
  analytics.stepViewed('intro')
  timestamp = 2_500
  analytics.interaction('auth_started')
  timestamp = 3_000
  analytics.stepViewed('auth')
  timestamp = 4_000
  analytics.finish(false)

  assert.deepEqual(events.map(({ event }) => event), [
    'radius_nux_started',
    'radius_nux_step_viewed',
    'radius_nux_step_completed',
    'radius_nux_step_viewed',
    'radius_nux_interaction',
    'radius_nux_step_completed',
    'radius_nux_step_viewed',
    'radius_nux_abandoned',
  ])
  assert.deepEqual(events[3]?.properties, {
    nux_run_id: 'run-123',
    nux_version: 2,
    entrypoint: 'startup',
    elapsed_ms: 1_000,
    app_version: '1.2.3',
    is_packaged: true,
    step: 'intro',
    step_index: 1,
    previous_step: 'splash',
  })
  assert.equal(events[4]?.properties.step_elapsed_ms, 500)
  assert.equal(events.at(-1)?.properties.step, 'auth')
  assert.equal(events.at(-1)?.properties.elapsed_ms, 3_000)
  assert.equal(analytics.isActive(), false)
})

test('records privacy-safe interaction dimensions and a completed funnel', () => {
  let timestamp = 10
  const events: Array<{
    event: ProductAnalyticsNuxEvent
    properties: ProductAnalyticsNuxProperties
    includeAuthentication: boolean
  }> = []
  const analytics = createNativeNuxAnalytics({
    capture: (event, properties, options) => events.push({
      event,
      properties,
      includeAuthentication: options.includeAuthentication,
    }),
    appVersion: '1.2.3',
    isPackaged: false,
    now: () => timestamp,
    createRunId: () => 'run-456',
  })

  analytics.start()
  analytics.stepViewed('privacy')
  analytics.markAuthenticated()
  timestamp = 20
  analytics.interaction('content_blocking_selected', { enabled: true })
  analytics.stepViewed('stamp')
  timestamp = 30
  analytics.interaction('finish_selected')
  analytics.finish(true)

  const choice = events.find(({ event }) => event === 'radius_nux_interaction')
  assert.deepEqual(choice?.properties, {
    nux_run_id: 'run-456',
    nux_version: 2,
    entrypoint: 'startup',
    elapsed_ms: 10,
    app_version: '1.2.3',
    is_packaged: false,
    step: 'privacy',
    step_index: 10,
    step_elapsed_ms: 10,
    action: 'content_blocking_selected',
    enabled: true,
  })
  assert.equal(events.at(-1)?.event, 'radius_nux_completed')
  assert.equal(events.at(-1)?.properties.step, 'stamp')
  assert.equal(events[0]?.includeAuthentication, false)
  assert.equal(events.at(-1)?.includeAuthentication, true)
})

test('ignores activity outside an active startup NUX run', () => {
  const events: ProductAnalyticsNuxEvent[] = []
  const analytics = createNativeNuxAnalytics({
    capture: (event) => events.push(event),
    appVersion: '1.2.3',
    isPackaged: true,
  })

  analytics.stepViewed('splash')
  analytics.interaction('auth_started')
  analytics.stepFailed('auth_submitted', 'invalid_credentials')
  analytics.finish(false)

  assert.deepEqual(events, [])
})

test('terminates a failed native-window open before the first step is viewed', () => {
  let timestamp = 100
  const events: Array<{
    event: ProductAnalyticsNuxEvent
    properties: ProductAnalyticsNuxProperties
  }> = []
  const analytics = createNativeNuxAnalytics({
    capture: (event, properties) => events.push({ event, properties }),
    appVersion: '1.2.3',
    isPackaged: true,
    now: () => timestamp,
    createRunId: () => 'failed-open-run',
  })

  analytics.start()
  timestamp = 125
  analytics.stepFailed('nux_window_open', 'native_window_unavailable')
  analytics.finish(false)

  assert.deepEqual(events.map(({ event }) => event), [
    'radius_nux_started',
    'radius_nux_step_failed',
    'radius_nux_abandoned',
  ])
  assert.equal(events[1]?.properties.step, 'splash')
  assert.equal(events[1]?.properties.action, 'nux_window_open')
  assert.equal(events[2]?.properties.step, 'splash')
  assert.equal(events[2]?.properties.elapsed_ms, 25)
  assert.equal(analytics.isActive(), false)
})


test('records the current onboarding order and leaves a skipped step incomplete', () => {
  const events: Array<{ event: ProductAnalyticsNuxEvent; properties: ProductAnalyticsNuxProperties }> = []
  const analytics = createNativeNuxAnalytics({
    capture: (event, properties) => events.push({ event, properties }),
    appVersion: '1.2.3',
    isPackaged: true,
  })

  analytics.start()
  for (const step of ['auth', 'subscription', 'import', 'import-result', 'appearance', 'password-setup'] as const) {
    analytics.stepViewed(step)
  }
  analytics.interaction('skip_onboarding_selected')
  analytics.markSkipped()
  analytics.finish(true)
  analytics.finish(false)

  assert.deepEqual(events.filter(({ event }) => event === 'radius_nux_step_completed').map(({ properties }) => properties.step), [
    'auth', 'subscription', 'import', 'import-result', 'appearance',
  ])
  assert.equal(events.at(-1)?.event, 'radius_nux_completed')
  assert.equal(events.at(-1)?.properties.reason, 'onboarding_skipped')
  assert.equal(events.at(-1)?.properties.step, 'password-setup')
})

test('marks a returning sign-in separately from first-run onboarding', () => {
  const events: Array<{ event: ProductAnalyticsNuxEvent; properties: ProductAnalyticsNuxProperties }> = []
  const analytics = createNativeNuxAnalytics({
    capture: (event, properties) => events.push({ event, properties }),
    appVersion: '1.2.3',
    isPackaged: true,
  })
  analytics.start('reauth')
  analytics.finish(false)

  assert.deepEqual(events.map(({ event, properties }) => [event, properties.entrypoint, properties.step]), [
    ['radius_nux_started', 'reauth', undefined],
    ['radius_nux_abandoned', 'reauth', 'auth'],
  ])
})
