import { isBrowserTelemetryEvent, normalizeBrowserTelemetryProperties, type BrowserTelemetryEvent, type BrowserTelemetryProperties } from '@inspector/contracts'

export const PRODUCT_ANALYTICS_CAPTURE_CHANNEL = 'browser-shell:product-analytics:capture'

export const PRODUCT_ANALYTICS_NUX_EVENTS = [
  'radius_nux_started',
  'radius_nux_step_viewed',
  'radius_nux_step_completed',
  'radius_nux_interaction',
  'radius_nux_step_failed',
  'radius_nux_completed',
  'radius_nux_abandoned',
] as const

const LEGACY_NUX_STEPS = [
  'splash',
  'intro',
  'auth',
  'welcome',
  'postcard',
  'import',
  'subscription',
  'privacy',
  'default-browser',
  'stamp',
] as const

export const PRODUCT_ANALYTICS_NUX_VERSION = 2

export const PRODUCT_ANALYTICS_NUX_STEPS = [
  'splash',
  'intro',
  'auth',
  'welcome',
  'postcard',
  'subscription',
  'import',
  'import-result',
  'appearance',
  'password-setup',
  'privacy',
  'default-browser',
  'stamp',
] as const

export const PRODUCT_ANALYTICS_NUX_ACTIONS = [
  'startup_animation_completed',
  'navigation_back_selected',
  'navigation_forward_selected',
  'auth_started',
  'auth_mode_toggled',
  'auth_password_visibility_toggled',
  'auth_submit_selected',
  'auth_submitted',
  'auth_verification_submit_selected',
  'auth_verification_submitted',
  'auth_verification_back',
  'auth_oauth_selected',
  'auth_succeeded',
  'auth_verification_required',
  'auth_pending_external',
  'postcard_opened',
  'import_started',
  'import_source_selected',
  'import_profile_picker_opened',
  'import_profile_picker_closed',
  'import_profile_toggled',
  'import_next_selected',
  'import_chrome_access_requested',
  'import_rediscovery_requested',
  'import_result_continued',
  'import_result_choose_source',
  'appearance_applied',
  'appearance_skipped',
  'password_setup_skipped',
  'password_setup_import_requested',
  'password_setup_import_confirm_selected',
  'password_setup_import_cancelled',
  'password_setup_continue_selected',
  'password_setup_choices_selected',
  'password_setup_back_selected',
  'skip_onboarding_selected',
  'import_cancelled',
  'import_passwords_skipped',
  'import_passwords_confirmed',
  'import_safari_file_picker_opened',
  'import_safari_archive_selected',
  'import_safari_cancelled',
  'import_arc_space_toggled',
  'import_arc_spaces_confirmed',
  'import_arc_spaces_back',
  'import_arc_spaces_skipped',
  'import_overwrite_add_new_selected',
  'import_overwrite_confirmed',
  'import_completed',
  'import_skipped',
  'subscription_provider_selected',
  'subscription_continued',
  'subscription_skip_selected',
  'subscription_skip_cancelled',
  'subscription_skipped',
  'harness_help_opened',
  'harness_docs_opened',
  'harness_api_key_visibility_toggled',
  'harness_connect_submit_selected',
  'harness_connect_started',
  'harness_connect_cancelled',
  'harness_connect_modal_cancelled',
  'harness_connected',
  'device_code_copied',
  'device_code_modal_dismissed',
  'device_code_url_opened',
  'privacy_option_selected',
  'privacy_continue_selected',
  'content_blocking_selected',
  'default_browser_option_selected',
  'default_browser_continue_selected',
  'default_browser_selected_yes',
  'default_browser_selected_no',
  'stamp_share_selected',
  'stamp_download_selected',
  'stamp_download_succeeded',
  'stamp_download_failed',
  'stamp_rerolled',
  'finish_selected',
  'nux_window_open',
] as const

export type ProductAnalyticsNuxEvent = (typeof PRODUCT_ANALYTICS_NUX_EVENTS)[number]
export type ProductAnalyticsNuxStep = (typeof PRODUCT_ANALYTICS_NUX_STEPS)[number]
export type ProductAnalyticsNuxAction = (typeof PRODUCT_ANALYTICS_NUX_ACTIONS)[number]

export type ProductAnalyticsEvent =
  | 'radius_active_interval'
  | 'radius_message_sent'
  | 'radius_omnibox_search'
  | ProductAnalyticsNuxEvent
  | BrowserTelemetryEvent

export const PRODUCT_ANALYTICS_DIMENSION_MAX_LENGTH = 200

export type ProductAnalyticsProperties = {
  model?: string
  harness?: string
}

export type ProductAnalyticsNuxProperties = {
  nux_run_id: string
  nux_version: number
  entrypoint: 'startup' | 'reauth'
  event_id?: string
  occurred_at?: string
  step?: ProductAnalyticsNuxStep
  step_index?: number
  previous_step?: ProductAnalyticsNuxStep
  next_step?: ProductAnalyticsNuxStep
  action?: ProductAnalyticsNuxAction
  auth_mode?: 'signup' | 'signin'
  auth_method?: 'password' | 'email_verification' | 'oauth'
  provider?: string
  harness?: string
  setup_lane?: string
  source?: string
  enabled?: boolean
  reason?: string
  elapsed_ms?: number
  step_elapsed_ms?: number
  app_version?: string
  is_packaged?: boolean
}

export interface ProductAnalyticsCapture {
  (event: 'radius_active_interval'): void
  (event: 'radius_message_sent', properties: Required<ProductAnalyticsProperties>): void
  (event: 'radius_omnibox_search'): void
  (event: ProductAnalyticsNuxEvent, properties: ProductAnalyticsNuxProperties): void
}

export function isProductAnalyticsNuxEvent(event: ProductAnalyticsEvent): event is ProductAnalyticsNuxEvent {
  return (PRODUCT_ANALYTICS_NUX_EVENTS as readonly string[]).includes(event)
}

export function shouldLoadProductAnalyticsAuthentication(
  event: ProductAnalyticsEvent,
  includeNuxAuthentication = false,
): boolean {
  return !isProductAnalyticsNuxEvent(event) || includeNuxAuthentication
}

function normalizeDimension(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().slice(0, PRODUCT_ANALYTICS_DIMENSION_MAX_LENGTH)
  return normalized || undefined
}

function normalizeNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined
}

function normalizeNuxStep(value: unknown, steps: readonly string[]): ProductAnalyticsNuxStep | undefined {
  return typeof value === 'string' && steps.includes(value)
    ? value as ProductAnalyticsNuxStep
    : undefined
}

function normalizeNuxAction(value: unknown): ProductAnalyticsNuxAction | undefined {
  return typeof value === 'string' && (PRODUCT_ANALYTICS_NUX_ACTIONS as readonly string[]).includes(value)
    ? value as ProductAnalyticsNuxAction
    : undefined
}

export function normalizeProductAnalyticsProperties(
  event: ProductAnalyticsEvent,
  value: unknown,
): ProductAnalyticsProperties | ProductAnalyticsNuxProperties | BrowserTelemetryProperties | undefined {
  if (isBrowserTelemetryEvent(event)) return normalizeBrowserTelemetryProperties(event, value)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }

  const properties = value as Record<string, unknown>
  if (isProductAnalyticsNuxEvent(event)) {
    const nuxRunId = normalizeDimension(properties.nux_run_id)
    const nuxVersion = normalizeNonNegativeNumber(properties.nux_version)
    const entrypoint = properties.entrypoint === 'startup'
      || (nuxVersion !== undefined && nuxVersion >= PRODUCT_ANALYTICS_NUX_VERSION && properties.entrypoint === 'reauth')
      ? properties.entrypoint : undefined
    if (!nuxRunId || !entrypoint || nuxVersion === undefined) return undefined

    const steps: readonly string[] = nuxVersion < PRODUCT_ANALYTICS_NUX_VERSION
      ? LEGACY_NUX_STEPS : PRODUCT_ANALYTICS_NUX_STEPS
    const step = normalizeNuxStep(properties.step, steps)
    const stepIndex = step ? steps.indexOf(step) : undefined
    const previousStep = normalizeNuxStep(properties.previous_step, steps)
    const nextStep = normalizeNuxStep(properties.next_step, steps)
    const action = normalizeNuxAction(properties.action)
    if ((event === 'radius_nux_interaction' || event === 'radius_nux_step_failed') && (!step || !action)) {
      return undefined
    }
    const authMode = properties.auth_mode === 'signin' || properties.auth_mode === 'signup'
      ? properties.auth_mode
      : undefined
    const authMethod = (
      properties.auth_method === 'password'
      || properties.auth_method === 'email_verification'
      || properties.auth_method === 'oauth'
    ) ? properties.auth_method : undefined

    return {
      nux_run_id: nuxRunId,
      nux_version: nuxVersion,
      entrypoint,
      ...(step ? { step } : {}),
      ...(stepIndex !== undefined ? { step_index: stepIndex } : {}),
      ...(previousStep ? { previous_step: previousStep } : {}),
      ...(nextStep ? { next_step: nextStep } : {}),
      ...(action ? { action } : {}),
      ...(authMode ? { auth_mode: authMode } : {}),
      ...(authMethod ? { auth_method: authMethod } : {}),
      ...(normalizeDimension(properties.provider) ? { provider: normalizeDimension(properties.provider) } : {}),
      ...(normalizeDimension(properties.harness) ? { harness: normalizeDimension(properties.harness) } : {}),
      ...(normalizeDimension(properties.setup_lane) ? { setup_lane: normalizeDimension(properties.setup_lane) } : {}),
      ...(normalizeDimension(properties.source) ? { source: normalizeDimension(properties.source) } : {}),
      ...(typeof properties.enabled === 'boolean' ? { enabled: properties.enabled } : {}),
      ...(normalizeDimension(properties.reason) ? { reason: normalizeDimension(properties.reason) } : {}),
      ...(normalizeNonNegativeNumber(properties.elapsed_ms) !== undefined
        ? { elapsed_ms: normalizeNonNegativeNumber(properties.elapsed_ms) }
        : {}),
      ...(normalizeNonNegativeNumber(properties.step_elapsed_ms) !== undefined
        ? { step_elapsed_ms: normalizeNonNegativeNumber(properties.step_elapsed_ms) }
        : {}),
      ...(normalizeDimension(properties.app_version) ? { app_version: normalizeDimension(properties.app_version) } : {}),
      ...(typeof properties.is_packaged === 'boolean' ? { is_packaged: properties.is_packaged } : {}),
    }
  }

  if (event !== 'radius_message_sent') return undefined
  const model = normalizeDimension(properties.model)
  const harness = normalizeDimension(properties.harness)
  if (!model && !harness) return undefined
  return {
    ...(model ? { model } : {}),
    ...(harness ? { harness } : {}),
  }
}
